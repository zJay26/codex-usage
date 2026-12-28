package store

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/zJay26/codex-usage/internal/model"
)

// Keep the Fast aggregate inclusive for existing consumers. Ultrafast is
// also returned separately so exact Fast and Ultrafast can be compared.
var modeBuckets = []struct{ name, predicate string }{
	{"fast", "e.service_mode IN ('fast','ultrafast')"},
	{"ultrafast", "e.service_mode='ultrafast'"},
	{"unknown", "e.service_mode='unknown'"},
}

// FILTER avoids accumulating zero for every token category in unrelated
// modes. Preserve zero rather than NULL when a bucket has no events.
func modeSum(column, predicate string) string {
	return "COALESCE(SUM(e." + column + ") FILTER (WHERE " + predicate + "),0)"
}

var modeUsageSQL = func() string {
	var columns []string
	for _, bucket := range modeBuckets {
		for _, column := range []string{"input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens"} {
			columns = append(columns, modeSum(column, bucket.predicate))
		}
	}
	return strings.Join(columns, ",")
}()

func modeUsageDest(m *model.ModeUsage) []any {
	return []any{&m.Fast.Input, &m.Fast.CachedInput, &m.Fast.CacheWriteInput, &m.Fast.Output, &m.Fast.ReasoningOutput, &m.Fast.Total,
		&m.Ultrafast.Input, &m.Ultrafast.CachedInput, &m.Ultrafast.CacheWriteInput, &m.Ultrafast.Output, &m.Ultrafast.ReasoningOutput, &m.Ultrafast.Total,
		&m.Unknown.Input, &m.Unknown.CachedInput, &m.Unknown.CacheWriteInput, &m.Unknown.Output, &m.Unknown.ReasoningOutput, &m.Unknown.Total}
}

func migrateServiceModes(ctx context.Context, tx *sql.Tx, version int) error {
	for _, stmt := range []string{
		`CREATE TABLE IF NOT EXISTS mode_file_backfills (path TEXT PRIMARY KEY)`,
		`ALTER TABLE usage_events ADD COLUMN service_mode TEXT NOT NULL DEFAULT 'unknown'`,
		`ALTER TABLE usage_events ADD COLUMN service_tier TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE usage_events ADD COLUMN mode_source TEXT NOT NULL DEFAULT 'unavailable'`,
	} {
		if _, err := tx.ExecContext(ctx, stmt); err != nil && !strings.Contains(strings.ToLower(err.Error()), "duplicate column") {
			return err
		}
	}
	for _, stmt := range []string{
		`CREATE INDEX IF NOT EXISTS idx_events_turn_mode ON usage_events(session_id,turn_id,codex_home)`,
		`CREATE TABLE IF NOT EXISTS turn_service_modes (
			codex_home TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
			service_mode TEXT NOT NULL, service_tier TEXT NOT NULL, mode_source TEXT NOT NULL,
			PRIMARY KEY(codex_home,session_id,turn_id))`,
		`CREATE TABLE IF NOT EXISTS diagnostic_cursors (
			path TEXT PRIMARY KEY, last_id INTEGER NOT NULL DEFAULT 0, last_ts INTEGER NOT NULL DEFAULT 0,
			target_id INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'pending')`,
	} {
		if _, err := tx.ExecContext(ctx, stmt); err != nil {
			return err
		}
	}
	if version > 0 && version < 12 {
		// Older ledgers retained the literal tier even when the mode was unknown.
		for _, table := range []string{"turn_service_modes", "usage_events"} {
			if _, err := tx.ExecContext(ctx, `UPDATE `+table+` SET service_mode='ultrafast'
				WHERE service_mode='unknown' AND lower(trim(service_tier))='ultrafast'
				AND mode_source IN ('jsonl_turn_context','diagnostic_turn_input')`); err != nil {
				return err
			}
		}
	}
	// 表结构未变，用独立的元数据版本触发一次回填，不占用上游的下一版 schema。
	result, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO meta(key,value) VALUES('thread_settings_backfill_v1','1')`)
	if err != nil {
		return err
	}
	inserted, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if inserted != 0 && version > 0 {
		// 旧诊断日志可能已轮转，保留已有证据和原始记账游标。
		for _, table := range []string{"mode_file_backfills", "diagnostic_cursors"} {
			if _, err := tx.ExecContext(ctx, "DELETE FROM "+table); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *Store) ModeFileChecked(ctx context.Context, path string) bool {
	var count int
	return s.reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM mode_file_backfills WHERE path=?`, path).Scan(&count) == nil && count > 0
}
func (s *Store) MarkModeFileChecked(ctx context.Context, path string) error {
	_, err := s.writer().ExecContext(ctx, `INSERT OR IGNORE INTO mode_file_backfills VALUES(?)`, path)
	return err
}

func modeHomeKey(home string) string {
	home = filepath.Clean(home)
	if runtime.GOOS == "windows" {
		home = strings.ToLower(strings.TrimPrefix(home, `\\?\`))
	}
	return home
}

type TurnMode struct {
	Home, SessionID, TurnID string
	Mode                    model.ServiceMode
}

func (s *Store) ModeForTurn(ctx context.Context, home, session, turn string) (model.ServiceMode, error) {
	m := model.ServiceMode{}
	err := s.reader().QueryRowContext(ctx, `SELECT service_mode,service_tier,mode_source FROM turn_service_modes
		WHERE codex_home=? AND session_id=? AND turn_id=?`, modeHomeKey(home), session, turn).Scan(&m.ServiceMode, &m.ServiceTier, &m.ModeSource)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return m.Normalized(), err
}

func modeRank(source string) int {
	switch {
	case strings.HasPrefix(source, "jsonl_turn_context"):
		return 4
	case source == "jsonl_thread_settings":
		return 3
	case strings.HasPrefix(source, "diagnostic_turn_input"):
		return 2
	case strings.HasPrefix(source, "diagnostic_feedback_tags"):
		return 1
	}
	return 0
}

// Metadata-only transaction: no token, ownership, timestamp or dedupe fields change.
func (s *Store) PutTurnModes(ctx context.Context, items []TurnMode) error {
	if len(items) == 0 {
		return nil
	}
	tx, commit, rollback, err := s.beginWrite(ctx)
	if err != nil {
		return err
	}
	defer rollback()
	for _, item := range items {
		if item.SessionID == "" || item.TurnID == "" {
			continue
		}
		key := modeHomeKey(item.Home)
		m := item.Mode.Normalized()
		var old model.ServiceMode
		err := tx.QueryRowContext(ctx, `SELECT service_mode,service_tier,mode_source FROM turn_service_modes
			WHERE codex_home=? AND session_id=? AND turn_id=?`, key, item.SessionID, item.TurnID).Scan(&old.ServiceMode, &old.ServiceTier, &old.ModeSource)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err == nil {
			if modeRank(old.ModeSource) > modeRank(m.ModeSource) {
				continue
			}
			if modeRank(old.ModeSource) == modeRank(m.ModeSource) {
				if strings.HasSuffix(old.ModeSource, "_conflict") {
					continue
				}
				if old.ServiceMode != m.ServiceMode {
					m.ServiceMode, m.ServiceTier, m.ModeSource = model.ModeUnknown, "", strings.TrimSuffix(m.ModeSource, "_conflict")+"_conflict"
				} else if old.ServiceTier == m.ServiceTier && old.ModeSource == m.ModeSource {
					continue
				}
			}
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO turn_service_modes VALUES(?,?,?,?,?,?)
			ON CONFLICT(codex_home,session_id,turn_id) DO UPDATE SET service_mode=excluded.service_mode,
			service_tier=excluded.service_tier,mode_source=excluded.mode_source`, key, item.SessionID, item.TurnID, m.ServiceMode, m.ServiceTier, m.ModeSource); err != nil {
			return err
		}
		homeExpr := "codex_home"
		if runtime.GOOS == "windows" {
			homeExpr = "lower(codex_home)"
		}
		// 诊断只有轮次粒度，不能覆盖同一轮内先后生效的不同设置。
		_, err = tx.ExecContext(ctx, `UPDATE usage_events SET service_mode=?,service_tier=?,mode_source=?
			WHERE session_id=? AND turn_id=? AND `+homeExpr+`=?
			AND (? OR mode_source<>'jsonl_thread_settings')`, m.ServiceMode, m.ServiceTier, m.ModeSource, item.SessionID, item.TurnID, key, modeRank(m.ModeSource) > modeRank("jsonl_thread_settings"))
		if err != nil {
			return err
		}
	}
	if err := commit(); err != nil {
		return err
	}
	return nil
}

type DiagnosticProgress struct {
	Path     string `json:"path"`
	LastID   int64  `json:"last_id"`
	LastTS   int64  `json:"-"`
	TargetID int64  `json:"target_id"`
	State    string `json:"state"`
}

func (s *Store) DiagnosticCursor(ctx context.Context, path string) (DiagnosticProgress, error) {
	p := DiagnosticProgress{Path: path, State: "pending"}
	err := s.reader().QueryRowContext(ctx, `SELECT last_id,last_ts,target_id,state FROM diagnostic_cursors WHERE path=?`, path).Scan(&p.LastID, &p.LastTS, &p.TargetID, &p.State)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return p, err
}

func (s *Store) PutDiagnosticCursor(ctx context.Context, p DiagnosticProgress) error {
	_, err := s.writer().ExecContext(ctx, `INSERT INTO diagnostic_cursors VALUES(?,?,?,?,?) ON CONFLICT(path)
		DO UPDATE SET last_id=excluded.last_id,last_ts=excluded.last_ts,target_id=excluded.target_id,state=excluded.state`, p.Path, p.LastID, p.LastTS, p.TargetID, p.State)
	return err
}

func (s *Store) DiagnosticProgress(ctx context.Context) ([]DiagnosticProgress, error) {
	rows, err := s.reader().QueryContext(ctx, `SELECT path,last_id,last_ts,target_id,state FROM diagnostic_cursors ORDER BY path`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DiagnosticProgress{}
	for rows.Next() {
		var p DiagnosticProgress
		if err := rows.Scan(&p.Path, &p.LastID, &p.LastTS, &p.TargetID, &p.State); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func OpenDiagnostics(path string) (*sql.DB, error) {
	db, err := sql.Open("sqlite", sqliteURI(path, "mode=ro&_pragma=busy_timeout(500)&_pragma=query_only(1)"))
	if err == nil {
		db.SetMaxOpenConns(1)
	}
	return db, err
}
