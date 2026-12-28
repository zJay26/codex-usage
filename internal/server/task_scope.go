package server

import (
	"slices"
	"sort"

	"github.com/zJay26/codex-usage/internal/model"
)

// resolveRoots follows explicit spawn edges only. A missing parent terminates
// the path. Break cycles deterministically, in the same order as buildTaskTree.
func resolveRoots(ranks map[string]int64, meta map[string]model.SessionInfo) map[string]string {
	ids := map[string]bool{}
	for id := range ranks {
		for id != "" && !ids[id] {
			ids[id] = true
			id = meta[id].ParentSessionID
			if _, exists := meta[id]; !exists {
				if _, active := ranks[id]; !active {
					break
				}
			}
		}
	}
	sorted := make([]string, 0, len(ids))
	for id := range ids {
		sorted = append(sorted, id)
	}
	slices.Sort(sorted)
	roots := make(map[string]string, len(ids))
	var path []string
	for _, start := range sorted {
		if _, ok := roots[start]; ok {
			continue
		}
		path = path[:0]
		root := start
		for {
			if found, ok := roots[root]; ok {
				if found != "" {
					root = found
				}
				break
			}
			roots[root] = ""
			path = append(path, root)
			parent := meta[root].ParentSessionID
			if parent == "" || !ids[parent] {
				break
			}
			root = parent
		}
		for _, id := range path {
			roots[id] = root
		}
	}
	return roots
}
func rankPage(ranks map[string]int64, meta map[string]model.SessionInfo, limit, offset int) ([]string, int) {
	roots := resolveRoots(ranks, meta)
	latest := make(map[string]int64)
	for id, at := range ranks {
		root := roots[id]
		prev, ok := latest[root]
		if !ok || prev < at {
			latest[root] = at
		}
	}
	if offset >= len(latest) {
		return nil, len(latest)
	}
	sorted := make([]string, 0, len(latest))
	for id := range latest {
		sorted = append(sorted, id)
	}
	sort.Slice(sorted, func(i, j int) bool {
		a, b := sorted[i], sorted[j]
		if latest[a] == latest[b] {
			return a < b
		}
		return latest[a] > latest[b]
	})
	selected := map[string]bool{}
	for _, id := range sorted[offset : offset+min(limit, len(sorted)-offset)] {
		selected[id] = true
	}
	var ids []string
	for id := range ranks {
		if selected[roots[id]] {
			ids = append(ids, id)
		}
	}
	return ids, len(latest)
}
