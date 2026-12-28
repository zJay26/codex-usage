package store

import "context"

// FileCheckpoint is only a candidate for read-only prefix verification. Any
// write still reloads the complete cursor in its usual file transaction.
type FileCheckpoint struct {
	Size, Offset int64
	PrefixHash   string
}

// FileCheckpoints reads ready cursors in one snapshot. Never fast-path a
// pending backfill, a fork waiting for evidence, or an unresolved warning.
func (s *Store) FileCheckpoints(ctx context.Context, home string) (map[string]FileCheckpoint, error) {
	rows, err := s.reader().QueryContext(ctx, `SELECT c.path,c.size,c.offset,c.prefix_hash
        FROM file_cursors c
        JOIN relationship_backfills r ON c.path=r.path
        JOIN mode_file_backfills m ON c.path=m.path
        WHERE c.codex_home=? AND c.offset>0 AND c.prefix_hash<>''
        AND (c.forked_from_id='' OR (c.replay_offset<>0 AND instr(c.accounting_json,'"pending_fork"')=0))
        AND c.path NOT IN (SELECT path FROM warnings)`, home)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[string]FileCheckpoint)
	for rows.Next() {
		var path string
		var item FileCheckpoint
		if err := rows.Scan(&path, &item.Size, &item.Offset, &item.PrefixHash); err != nil {
			return nil, err
		}
		out[path] = item
	}
	return out, rows.Err()
}

// HasRolloutHistory distinguishes an empty, newly configured home from a
// previously populated mount that now resolves to an empty directory.
func (s *Store) HasRolloutHistory(ctx context.Context, home string) (bool, error) {
	var known bool
	err := s.reader().QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM file_cursors
        WHERE codex_home=? AND offset>0)`, home).Scan(&known)
	return known, err
}
