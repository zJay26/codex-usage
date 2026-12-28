package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"github.com/zJay26/codex-usage/internal/model"
)

var ErrResponseConflict = errors.New("同一 response_id 对应的用量不一致")

// Response records persist identity independently of the ledger: an overlapping
// record may confirm already-ingested legacy usage without inserting an event.
func (s *Store) RecordResponse(ctx context.Context, session, turn, response string, usage, cumulative model.TokenUsage) (bool, error) {
	u, _ := json.Marshal(usage)
	c, _ := json.Marshal(cumulative)
	var oldTurn, oldUsage, oldCumulative string
	err := s.writer().QueryRowContext(ctx, `SELECT turn_id,usage_json,cumulative_json FROM response_records WHERE session_id=? AND response_id=?`, session, response).Scan(&oldTurn, &oldUsage, &oldCumulative)
	if err == nil {
		if oldTurn != turn || oldUsage != string(u) || oldCumulative != string(c) {
			return false, ErrResponseConflict
		}
		return false, nil
	}
	if err != sql.ErrNoRows {
		return false, err
	}
	_, err = s.writer().ExecContext(ctx, `INSERT INTO response_records(session_id,turn_id,response_id,usage_json,cumulative_json) VALUES(?,?,?,?,?)`, session, turn, response, string(u), string(c))
	return err == nil, err
}

func (s *Store) ResponseTurn(ctx context.Context, session, turn string) (bool, error) {
	var found bool
	err := s.reader().QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM response_records WHERE session_id=? AND turn_id=?)`, session, turn).Scan(&found)
	return found, err
}

func (s *Store) ResponseUsageKnown(ctx context.Context, session, turn string, usage model.TokenUsage) (bool, error) {
	raw, _ := json.Marshal(usage)
	var found bool
	err := s.reader().QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM response_records WHERE session_id=? AND turn_id=? AND usage_json=?)`, session, turn, string(raw)).Scan(&found)
	return found, err
}

func migrateResponses(ctx context.Context, tx *sql.Tx, version int) error {
	for _, stmt := range []string{
		`CREATE TABLE IF NOT EXISTS response_records (session_id TEXT NOT NULL, turn_id TEXT NOT NULL, response_id TEXT NOT NULL, usage_json TEXT NOT NULL, cumulative_json TEXT NOT NULL, PRIMARY KEY(session_id,response_id))`,
		`CREATE INDEX IF NOT EXISTS idx_response_turn ON response_records(session_id,turn_id)`,
	} {
		if _, err := tx.ExecContext(ctx, stmt); err != nil {
			return err
		}
	}
	if version > 0 && version < 11 {
		var history bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM usage_events WHERE provenance='session_jsonl')`).Scan(&history); err != nil {
			return err
		}
		if history {
			reason := "v2.6.4 开始读取独立请求用量，修复压缩请求漏计。现有统计已保留；请先备份并核对源 JSONL，再确认重建。已删除源文件的历史无法通过重建恢复。"
			if _, err := tx.ExecContext(ctx, `INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=meta.value || ' ' || excluded.value`, historicalRebuildReasonKey, reason); err != nil {
				return err
			}
			if err := (&Store{tx: tx}).AddWarning(ctx, "schema_upgrade_rebuild", "", reason); err != nil {
				return err
			}
		}
	}
	return nil
}

// FillTurnModel 只补充上下文晚于请求时留下的空模型，不覆盖请求自己的模型。
func (s *Store) FillTurnModel(ctx context.Context, home, session, turn, name string) error {
	if session == "" || turn == "" || name == "" {
		return nil
	}
	_, err := s.writer().ExecContext(ctx, `UPDATE usage_events SET model=?
		WHERE codex_home=? AND session_id=? AND turn_id=? AND model='' AND provenance='session_jsonl'`, name, home, session, turn)
	return err
}

// FillResponseModel permits an explicit replay to fill a missing model, but
// never reprices an already identified request. Historical parser upgrades
// use BackfillEvent at the first recorded position instead.
func (s *Store) FillResponseModel(ctx context.Context, id, home, session, turn, name string) error {
	if name == "" {
		return nil
	}
	_, err := s.writer().ExecContext(ctx, `UPDATE usage_events SET model=?
        WHERE id=? AND codex_home=? AND session_id=? AND turn_id=? AND model='' AND provenance='session_jsonl'`,
		name, id, home, session, turn)
	return err
}

// BackfillEvent 通过稳定事件标识补录元数据，保留用量向量、时间和请求归属。
func (s *Store) BackfillEvent(ctx context.Context, id, path, home, session, turn, name string, mode model.ServiceMode) error {
	applied := mode.ModeSource == "jsonl_thread_settings"
	if !applied && name == "" {
		return nil
	}
	_, err := s.writer().ExecContext(ctx, `UPDATE usage_events SET
		model=COALESCE(NULLIF(?,''),model),
		service_mode=CASE WHEN ? AND mode_source NOT GLOB 'jsonl_*' THEN ? ELSE service_mode END,
		service_tier=CASE WHEN ? AND mode_source NOT GLOB 'jsonl_*' THEN ? ELSE service_tier END,
		mode_source=CASE WHEN ? AND mode_source NOT GLOB 'jsonl_*' THEN ? ELSE mode_source END
		WHERE id=? AND origin_path=? AND codex_home=? AND session_id=? AND turn_id=? AND provenance='session_jsonl'
		AND ((?<>'' AND model<>?) OR (? AND mode_source NOT GLOB 'jsonl_*'))`,
		name, applied, mode.ServiceMode, applied, mode.ServiceTier, applied, mode.ModeSource,
		id, path, home, session, turn, name, name, applied)
	return err
}

// MarkForkReplay 保留可核验的旧事件，仅将由父线程带入的完整快照排除在统计之外。
func (s *Store) MarkForkReplay(ctx context.Context, id, home, session, turn string, u model.TokenUsage) error {
	_, err := s.writer().ExecContext(ctx, `UPDATE usage_events SET provenance='fork_replay'
		WHERE id=? AND codex_home=? AND session_id=? AND turn_id=? AND provenance='session_jsonl'
		AND input_tokens=? AND cached_input_tokens=? AND cache_write_input_tokens=? AND output_tokens=?
		AND reasoning_output_tokens=? AND total_tokens=?`,
		id, home, session, turn, u.Input, u.CachedInput, u.CacheWriteInput, u.Output, u.ReasoningOutput, u.Total)
	return err
}
