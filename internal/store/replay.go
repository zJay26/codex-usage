package store

import (
	"context"
	"database/sql"
	"strings"

	"github.com/zJay26/codex-usage/internal/model"
)

// NewReplay 使用独立的内存账本核验单个变更文件，复用正常扫描的计量及去重规则。
func (s *Store) NewReplay(ctx context.Context) (*Store, error) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	replay := &Store{db: db, location: s.Location(), machine: s.machine}
	if err := replay.migrate(ctx); err != nil {
		db.Close()
		return nil, err
	}
	return replay, nil
}

// PendingFileWarnings 只返回所属 Home 里有已提交游标的文件，避免按同名文件跨线程清除提示。
func (s *Store) PendingFileWarnings(ctx context.Context, home string) ([]string, error) {
	rows, err := s.reader().QueryContext(ctx, `SELECT DISTINCT w.path FROM warnings w
		JOIN file_cursors c ON c.path=w.path WHERE c.codex_home=?
		AND w.kind IN ('rollout_rewritten','rollout_truncated','rollout_zstd')`, home)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var path string
		if err := rows.Scan(&path); err != nil {
			return nil, err
		}
		out = append(out, path)
	}
	return out, rows.Err()
}

type replayEvent struct {
	id, turn, mode, source, modelID string
	at                              int64
	usage                           model.TokenUsage
}

// MatchesHistory 要求曾由这个文件及其另一种存储格式入账的每一条记录都能复现。
// 仅允许在已核实的前缀后追加带独立身份的新请求。时间、归属和每一项用量均须一致。
func (s *Store) MatchesHistory(ctx context.Context, replay *Store, session string, paths [4]string) (bool, error) {
	const columns = `SELECT id,turn_id,usage_at,input_tokens,cached_input_tokens,cache_write_input_tokens,
		output_tokens,reasoning_output_tokens,total_tokens,service_mode,mode_source,model
		FROM usage_events WHERE provenance='session_jsonl' `
	read := func(rows *sql.Rows) (replayEvent, error) {
		var e replayEvent
		err := rows.Scan(&e.id, &e.turn, &e.at, &e.usage.Input, &e.usage.CachedInput, &e.usage.CacheWriteInput, &e.usage.Output, &e.usage.ReasoningOutput, &e.usage.Total, &e.mode, &e.source, &e.modelID)
		return e, err
	}
	old, err := s.reader().QueryContext(ctx, columns+`AND session_id=? AND origin_path IN (?,?,?,?) ORDER BY rowid`,
		session, paths[0], paths[1], paths[2], paths[3])
	if err != nil {
		return false, err
	}
	defer old.Close()
	fresh, err := replay.reader().QueryContext(ctx, columns+`AND session_id=? ORDER BY rowid`, session)
	if err != nil {
		return false, err
	}
	defer fresh.Close()
	verified := false
	for old.Next() {
		if !fresh.Next() {
			return false, fresh.Err()
		}
		previous, err := read(old)
		if err != nil {
			return false, err
		}
		candidate, err := read(fresh)
		if err != nil {
			return false, err
		}
		if previous.id != candidate.id || previous.turn != candidate.turn || previous.at != candidate.at || previous.usage != candidate.usage {
			return false, nil
		}
		if previous.modelID != "" && candidate.modelID != "" && previous.modelID != candidate.modelID {
			return false, nil
		}
		if strings.HasPrefix(previous.source, "jsonl_") && previous.mode != candidate.mode {
			return false, nil
		}
		verified = true
	}
	if err := old.Err(); err != nil {
		return false, err
	}
	for fresh.Next() {
		e, err := read(fresh)
		if err != nil {
			return false, err
		}
		if !strings.HasPrefix(e.id, "jsonl-response:") {
			return false, nil
		}
	}
	return verified, fresh.Err()
}
