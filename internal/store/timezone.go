package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/zJay26/codex-usage/internal/timezone"
)

func (s *Store) Location() *time.Location {
	if s.location != nil {
		return s.location
	}
	return time.Local
}

func hourStart(t time.Time) time.Time {
	return t.Add(-time.Duration(t.Minute())*time.Minute - time.Duration(t.Second())*time.Second - time.Duration(t.Nanosecond()))
}

// On a half-hour clock change, the first partial hour after the change
// has a stored hour_start that falls in the previous offset. The two
// offsets produce distinct grouping keys, so only that point needs to move.
func displayHourStart(key time.Time) time.Time {
	_, change := key.ZoneBounds()
	if !change.After(key) || !change.Before(key.Add(time.Hour)) {
		return key
	}
	_, before := key.Zone()
	_, after := change.Zone()
	if (after-before == 1800 || before-after == 1800) && hourStart(change).Equal(key) {
		return change
	}
	return key
}

func (s *Store) initTimezone(ctx context.Context) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var name string
	err = tx.QueryRowContext(ctx, `SELECT value FROM meta WHERE key='accounting_timezone'`).Scan(&name)
	if errors.Is(err, sql.ErrNoRows) {
		name = os.Getenv("CODEX_USAGE_TIMEZONE")
		if name == "" {
			name = timezone.Detect()
		}
		if _, err = time.LoadLocation(name); err != nil {
			return fmt.Errorf("invalid accounting timezone: %w", err)
		}
		if _, err = tx.ExecContext(ctx, `INSERT INTO meta VALUES('accounting_timezone',?)`, name); err != nil {
			return err
		}
	} else if err != nil {
		return err
	}
	s.location, err = time.LoadLocation(name)
	if err != nil {
		return err
	}
	// Add UTC hour identities without rewriting historical token amounts or the
	// original recorded date labels. Runs only for rows predating this column.
	const missing = "usage_at>0 AND hour_start=0"
	if _, err := tx.ExecContext(ctx, `CREATE INDEX IF NOT EXISTS idx_events_missing_hour ON usage_events(usage_at) WHERE `+missing); err != nil {
		return err
	}
	// Every instant between two zone transitions has the same UTC offset.
	// Update those rows together, jumping over empty intervals using the index.
	// A lower bound also advances past a valid Unix hour start of zero.
	lower := int64(1)
	for {
		var first sql.NullInt64
		if err := tx.QueryRowContext(ctx, `SELECT MIN(usage_at) FROM usage_events WHERE `+missing+` AND usage_at>=?`, lower).Scan(&first); err != nil {
			return err
		}
		if !first.Valid {
			break
		}
		at := time.Unix(first.Int64, 0).In(s.location)
		_, offset := at.Zone()
		_, end := at.ZoneBounds()
		stmt := `UPDATE usage_events SET hour_start=usage_at-((usage_at+?)%3600) WHERE ` + missing + ` AND usage_at>=?`
		args := []any{(offset%3600 + 3600) % 3600, first.Int64}
		if !end.IsZero() {
			lower = max(end.Unix(), first.Int64+1)
			stmt += " AND usage_at<?"
			args = append(args, lower)
		}
		if _, err := tx.ExecContext(ctx, stmt, args...); err != nil {
			return err
		}
		if end.IsZero() {
			break
		}
	}
	return tx.Commit()
}
