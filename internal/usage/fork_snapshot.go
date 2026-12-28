package usage

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"math"
	"strings"

	"github.com/zJay26/codex-usage/internal/store"
)

type historyBoundary struct {
	ThreadID   string `json:"thread_id"`
	EndOrdinal int64  `json:"end_ordinal_exclusive"`
	EndOffset  int64  `json:"end_byte_offset"`
}

// 引用父日志的分叉可能先收到父线程的旧快照，哪怕新一轮没有发出请求就已中止。
// 只对第一条用量做核对。父文件、归属、边界和两组用量必须同时匹配。
func (s *Scanner) checkForkSnapshot(ctx context.Context, path string, cursor *store.FileCursor, turn string, info tokenInfo) (bool, error) {
	if cursor.ForkedFromID == "" || cursor.ReplayOffset <= 0 || cursor.Accounting.ForkBaseChecked {
		return false, nil
	}
	cursor.Accounting.ForkBaseChecked = true
	current, last := info.Total.usage(), info.Last.usage()
	if turn == "" || !validTokenUsage(current) || !validTokenUsage(last) || last.IsZero() || current.Total <= last.Total || !current.MonotonicFrom(last) {
		return false, nil
	}
	child := rolloutHeader(ctx, path)
	base := child.HistoryBase
	if base == nil || base.ThreadID == "" || base.EndOffset <= 0 || base.EndOrdinal <= 0 ||
		firstNonEmpty(child.ID, child.SessionID) != cursor.SessionID || child.ForkedFromID != cursor.ForkedFromID {
		return false, nil
	}
	cursor.Accounting.PendingFork = &store.PendingForkSnapshot{
		ThreadID: base.ThreadID, EndOffset: base.EndOffset, EndOrdinal: base.EndOrdinal,
		TurnID: turn, Current: current, Last: last,
	}
	return s.retryForkSnapshot(ctx, path, cursor)
}

// A child can be indexed before any of the files proving its inherited
// boundary are available. Never re-interpret a later child event as the first.
func (s *Scanner) retryForkSnapshot(ctx context.Context, path string, cursor *store.FileCursor) (bool, error) {
	pending := cursor.Accounting.PendingFork
	if pending == nil {
		return false, nil
	}
	base := historyBoundary{ThreadID: pending.ThreadID, EndOrdinal: pending.EndOrdinal, EndOffset: pending.EndOffset}
	parent := s.referencedRollout(base.ThreadID)
	if parent == "" || parent == path || !s.parentSnapshotMatches(ctx, parent, cursor.ForkedFromID, base, *pending) {
		return false, ctx.Err()
	}
	id := scopedEventID(cursor.SessionID, &store.FileCursor{TurnID: pending.TurnID}, pending.Current)
	if err := s.Store.MarkForkReplay(ctx, id, cursor.CodexHome, cursor.SessionID, pending.TurnID, pending.Current); err != nil {
		return false, err
	}
	cursor.Accounting.PendingFork = nil
	return true, nil
}

func (s *Scanner) referencedRollout(id string) string {
	suffix := strings.ToLower(id) + ".jsonl"
	var path string
	for _, p := range s.rollouts {
		prefix, ok := strings.CutSuffix(rolloutName(p), suffix)
		if !ok || prefix != "" && !strings.HasSuffix(prefix, "-") && !strings.HasSuffix(prefix, "_") {
			continue
		}
		if path != "" {
			return ""
		}
		path = p
	}
	return path
}

// 嵌套分叉可以直接引用祖先的物理日志。沿引用链逐级核实，不跨越不同的历史边界。
func (s *Scanner) inheritsBoundary(ctx context.Context, parent, owner string, base historyBoundary) bool {
	seen := map[string]bool{}
	for parent != "" && parent != owner && !seen[parent] && ctx.Err() == nil {
		seen[parent] = true
		path := s.referencedRollout(parent)
		if path == "" {
			return false
		}
		header := rolloutHeader(ctx, path)
		if firstNonEmpty(header.ID, header.SessionID) != parent || header.HistoryBase == nil || *header.HistoryBase != base {
			return false
		}
		parent = header.ForkedFromID
	}
	return owner != "" && parent == owner
}

func (s *Scanner) parentSnapshotMatches(ctx context.Context, path, parent string, base historyBoundary, want store.PendingForkSnapshot) bool {
	f, err := openRollout(ctx, path, math.MaxInt64, 0)
	if err != nil {
		return false
	}
	defer f.Close()
	r := bufio.NewReaderSize(io.LimitReader(f, base.EndOffset), 64<<10)
	var offset, ordinal int64
	var snapshot tokenInfo
	for offset < base.EndOffset {
		data, n, complete, large, err := readSelectiveRecord(r, s.MaxRelevantRecord)
		if ctx.Err() != nil || n == 0 || !complete || large || err != nil {
			return false
		}
		offset += n
		ordinal++
		if len(data) == 0 {
			if ordinal == 1 {
				return false
			}
			continue
		}
		var env envelope
		if json.Unmarshal(data, &env) != nil {
			return false
		}
		if ordinal == 1 {
			var meta sessionMetaPayload
			if env.Type != "session_meta" || json.Unmarshal(env.Payload, &meta) != nil || !s.inheritsBoundary(ctx, parent, firstNonEmpty(meta.ID, meta.SessionID), base) {
				return false
			}
			if meta.HistoryBase != nil {
				ordinal += meta.HistoryBase.EndOrdinal
			}
		} else if env.Type == "event_msg" {
			var event eventPayload
			if json.Unmarshal(env.Payload, &event) != nil {
				return false
			}
			if event.Type == "token_count" {
				snapshot = tokenInfo{}
				if json.Unmarshal(event.Info, &snapshot) != nil {
					return false
				}
			}
		}
	}
	return offset == base.EndOffset && ordinal == base.EndOrdinal && snapshot.Total.usage() == want.Current && snapshot.Last.usage() == want.Last
}
