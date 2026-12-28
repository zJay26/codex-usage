package usage

import (
	"context"
	"os"
	"runtime"
	"sync"
)

// Verify unchanged files outside the writer transaction. Reads may be
// parallel; all actual ingestion stays in the original deterministic order.
func (s *Scanner) unchangedFiles(ctx context.Context, home string, paths []string, moved map[string]string) ([]bool, error) {
	candidates, err := s.Store.FileCheckpoints(ctx, home)
	if err != nil || len(candidates) == 0 {
		return nil, err
	}
	unchanged := make([]bool, len(paths))
	var workers sync.WaitGroup
	n := min(runtime.GOMAXPROCS(0), 4, len(paths))
	for start := range n {
		workers.Go(func() {
			var buf [prefixBytes]byte
			for i := start; i < len(paths) && ctx.Err() == nil; i += n {
				path := paths[i]
				saved, ok := candidates[path]
				if !ok || moved[path] != "" || (!compressedRollout(path) && saved.Size != saved.Offset) {
					continue
				}
				stat, err := os.Stat(path)
				if err != nil || !stat.Mode().IsRegular() || saved.Size != stat.Size() {
					continue
				}
				// Timestamps cannot prove anything about content. Always read
				// the same prefix as the transactional scanner, even on hits.
				prefix, err := hashPrefix(path, buf[:min(saved.Size, prefixBytes)])
				unchanged[i] = err == nil && prefix == saved.PrefixHash
			}
		})
	}
	workers.Wait()
	return unchanged, ctx.Err()
}
