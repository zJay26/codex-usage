package usage

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"

	"github.com/zJay26/codex-usage/internal/model"
	"github.com/zJay26/codex-usage/internal/store"
)

func (s *Scanner) backfillRelationship(ctx context.Context, path string, cursor store.FileCursor) error {
	checked, err := s.Store.RelationshipChecked(ctx, path)
	if err != nil || checked || cursor.SessionID == "" || cursor.Offset <= 0 {
		return err
	}
	f, err := openRollout(ctx, path, cursor.Size, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	reader := bufio.NewReaderSize(io.LimitReader(f, cursor.Offset), 64<<10)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		record, n, complete, large, err := readSelectiveRecord(reader, s.MaxRelevantRecord)
		if err != nil && !errors.Is(err, io.EOF) {
			return err
		}
		if n == 0 || !complete {
			return s.Store.MarkRelationshipChecked(ctx, path)
		}
		if large {
			continue
		}
		var env envelope
		var meta sessionMetaPayload
		if json.Unmarshal(record, &env) != nil || env.Type != "session_meta" {
			continue
		}
		if json.Unmarshal(env.Payload, &meta) != nil {
			return s.Store.MarkRelationshipChecked(ctx, path)
		}
		// The first metadata owns the physical file, including copied fork prefixes.
		if firstNonEmpty(meta.ID, meta.SessionID) != cursor.SessionID {
			return s.Store.MarkRelationshipChecked(ctx, path)
		}
		if err := s.Store.PutRelationship(ctx, cursor.SessionID, model.SpawnParent(meta.Source), meta.ForkedFromID); err != nil {
			return err
		}
		return s.Store.MarkRelationshipChecked(ctx, path)
	}
}
