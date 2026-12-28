package store

import (
	"context"
	"fmt"
	"time"
)

// RebuildHistorical verifies coverage inside the same write transaction as the
// reset. A successful directory walk alone does not prove that a volume is
// mounted, or that a differently named archive contains the complete history.
func (s *Store) RebuildHistorical(ctx context.Context, replay func(*Store) error) error {
	return s.Ingest(ctx, func(tx *Store) error {
		// Keep identifiers in a transaction-local TEMP table, not a second live
		// ledger or a Go slice proportional to the entire history.
		if _, err := tx.writer().ExecContext(ctx, `CREATE TEMP TABLE rebuild_sources AS
            SELECT e.id,e.session_id,e.origin_path,e.local_date,e.turn_id,e.usage_at,e.model,
                e.input_tokens,e.output_tokens,e.cached_input_tokens,e.cache_write_input_tokens,
                e.reasoning_output_tokens,e.total_tokens,c.path IS NULL AS legacy,
                e.id NOT LIKE 'jsonl-response:%' AND EXISTS(SELECT 1 FROM meta
                    WHERE key='historical_rebuild_required') AS parser_migration,
                EXISTS(SELECT 1 FROM warnings w WHERE w.path=c.path
                    AND w.kind IN ('rollout_truncated','rollout_rewritten','fork_replay_detected','counter_scope_replay')) AS warned_rewrite
            FROM usage_events e LEFT JOIN file_cursors c ON c.path=e.origin_path
            WHERE e.provenance='session_jsonl'`); err != nil {
			return err
		}
		if err := tx.ResetHistorical(ctx); err != nil {
			return err
		}
		if err := replay(tx); err != nil {
			return err
		}
		// A user-approved rewrite/truncation at the original path is allowed
		// only after an explicit warning for that path, with the same owner
		// and a readable replacement. A surviving event or a fork boundary
		// alone says nothing about a missing sibling request. A pending parser
		// migration can replace obsolete snapshot IDs, but never response IDs.
		// Pre-cursor migrations may also have relative source paths.
		var missing int
		var sample, first string
		if err := tx.reader().QueryRowContext(ctx, `SELECT COUNT(*),COALESCE(MIN(o.origin_path),''),COALESCE(MIN(NULLIF(o.local_date,'')),'')
            FROM rebuild_sources o
            WHERE NOT EXISTS(SELECT 1 FROM usage_events e
                WHERE e.id=o.id AND e.session_id=o.session_id AND e.provenance='session_jsonl'
                AND e.turn_id=o.turn_id AND e.usage_at=o.usage_at AND (o.model='' OR e.model=o.model)
                AND e.input_tokens=o.input_tokens AND e.output_tokens=o.output_tokens
                AND e.cached_input_tokens=o.cached_input_tokens AND e.cache_write_input_tokens=o.cache_write_input_tokens
                AND e.reasoning_output_tokens=o.reasoning_output_tokens AND e.total_tokens=o.total_tokens)
            AND NOT EXISTS(SELECT 1 FROM file_cursors c
                WHERE c.path=o.origin_path AND c.session_id=o.session_id AND c.offset>0
                AND (c.offset=c.size OR lower(c.path) LIKE '%.jsonl.zst')
                AND (o.warned_rewrite OR (o.parser_migration AND EXISTS(SELECT 1 FROM usage_events n
                    WHERE n.provenance='session_jsonl' AND n.session_id=c.session_id AND n.origin_path=c.path)))
                AND NOT EXISTS(SELECT 1 FROM warnings w WHERE w.path=c.path AND w.kind IN ('jsonl_record','record_too_large')))
            AND NOT (o.parser_migration AND o.legacy AND EXISTS(SELECT 1 FROM usage_events e
                WHERE e.session_id=o.session_id AND e.provenance='session_jsonl'))`).Scan(&missing, &sample, &first); err != nil {
			return err
		}
		if missing > 0 {
			return fmt.Errorf("无法核实 %d 条历史事件（最早 %s，示例文件 %s）。已保留原账本，请检查 Codex Home、挂载目录和源日志后重试", missing, first, sample)
		}
		_, err := tx.writer().ExecContext(ctx, "DROP TABLE temp.rebuild_sources")
		return err
	})
}

// MarkCompleteScan is distinct from per-home progress. In particular a later
// successful home cannot conceal a failure in an earlier one.
func (s *Store) MarkCompleteScan(ctx context.Context, at time.Time) error {
	_, err := s.writer().ExecContext(ctx, `INSERT INTO meta(key,value) VALUES('last_complete_scan',?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`, at.Unix())
	return err
}
