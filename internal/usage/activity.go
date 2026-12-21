package usage

import (
	"context"
	"maps"
	"os"
	"sync"
)

// ActivityProbe tracks paths and sizes without opening rollouts. Periodic
// scans still verify prefixes even when this snapshot has not changed.
type ActivityProbe struct {
	mu          sync.Mutex
	initialized bool
	files       map[string]int64
}

func (p *ActivityProbe) Changed(ctx context.Context, homes []string) (bool, error) {
	current := map[string]int64{}
	for _, home := range homes {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		for _, path := range walkRollouts(home) {
			if err := ctx.Err(); err != nil {
				return false, err
			}
			info, err := os.Stat(path)
			if err != nil || info.IsDir() {
				continue
			}
			current[pathKey(path)] = info.Size()
		}
	}

	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.initialized {
		p.initialized = true
		p.files = current
		return false, nil
	}
	changed := !maps.Equal(current, p.files)
	p.files = current
	return changed, nil
}
