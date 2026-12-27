package usage

import (
	"context"
	"errors"
	"os"

	"github.com/zJay26/codex-usage/internal/model"
	"github.com/zJay26/codex-usage/internal/store"
)

// 仅尝试核对已消失、且同一 Home 下只有一个候选的新路径。
func (s *Scanner) movedWarnings(ctx context.Context, home string, paths []string) (map[string]string, error) {
	pending, err := s.Store.PendingFileWarnings(ctx, home)
	if err != nil || len(pending) == 0 {
		return nil, err
	}
	unique := make(map[string]string, len(paths))
	for _, p := range paths {
		key := rolloutName(p)
		if _, ok := unique[key]; ok {
			unique[key] = ""
		} else {
			unique[key] = p
		}
	}
	out := map[string]string{}
	for _, prior := range pending {
		current := unique[rolloutName(prior)]
		if current == "" || samePath(current, prior) {
			continue
		}
		if _, err := os.Stat(prior); errors.Is(err, os.ErrNotExist) {
			out[current] = prior
		}
	}
	return out, nil
}

func alternateRollout(path string) string {
	if compressedRollout(path) {
		return path[:len(path)-len(".zst")]
	}
	return path + ".zst"
}

// 原始压缩字节会因重新打包或非计量元数据变化而改变。只有独立重放能证明
// 旧事件全部存在时，才允许忽略旧的物理偏移量，正常扫描仍负责去重与写入。
func (s *Scanner) verifyReplacement(ctx context.Context, home, path string, old store.FileCursor, info os.FileInfo) (bool, error) {
	if old.SessionID == "" || old.Offset == 0 || old.Accounting.LegacyHistory || old.CodexHome != home || rolloutOwner(ctx, path) != old.SessionID {
		return false, nil
	}
	replay, err := s.Store.NewReplay(ctx)
	if err != nil {
		return false, err
	}
	defer replay.Close()
	worker := Scanner{Store: replay, MaxRelevantRecord: s.MaxRelevantRecord, Now: s.Now, rollouts: s.rollouts}
	scan, err := worker.scanFile(ctx, home, path, model.SessionInfo{}, "")
	if err != nil {
		return false, err
	}
	if scan.Warnings != 0 {
		return false, nil
	}
	cursor, ok, err := replay.GetCursor(ctx, path)
	if err != nil || !ok || cursor.SessionID != old.SessionID || cursor.ForkedFromID != old.ForkedFromID || cursor.Size != info.Size() {
		return false, err
	}
	prefix, err := hashFilePrefix(path, info.Size())
	if err != nil || prefix != cursor.PrefixHash {
		return false, err
	}
	return s.Store.MatchesHistory(ctx, replay, old.SessionID, [4]string{old.Path, alternateRollout(old.Path), path, alternateRollout(path)})
}
