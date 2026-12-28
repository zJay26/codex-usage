package server

import (
	"context"
	"sort"
	"time"

	"github.com/zJay26/codex-usage/internal/model"
	"github.com/zJay26/codex-usage/internal/store"
)

type dayStats struct {
	usage                   model.TokenUsage
	accelerated, children   int64
	models, projects, tasks map[string]int64
	reference               bool
}
type daySeries map[string]*dayStats
type finding struct {
	Day      string   `json:"day"`
	Kind     string   `json:"kind"`
	Value    float64  `json:"value"`
	Baseline float64  `json:"baseline"`
	Samples  int      `json:"samples"`
	Drivers  []driver `json:"drivers"`
}
type driver struct {
	Kind  string  `json:"kind"`
	Key   string  `json:"key"`
	Title string  `json:"title,omitempty"`
	Delta float64 `json:"delta"`
}

func (s daySeries) observe(e model.UsageEvent, task string, child bool) {
	if e.LocalDate == "" || e.Timestamp.IsZero() {
		return
	}
	d := s[e.LocalDate]
	if d == nil {
		d = &dayStats{models: map[string]int64{}, projects: map[string]int64{}, tasks: map[string]int64{}}
		s[e.LocalDate] = d
	}
	d.usage = d.usage.Add(e.Usage)
	d.models[e.Model] += e.Usage.Total
	d.projects[e.ProjectPath] += e.Usage.Total
	d.tasks[task] += e.Usage.Total
	if child {
		d.children += e.Usage.Total
	}
	if m := e.ServiceMode.ServiceMode; m == model.ModeFast || m == model.ModeUltrafast {
		d.accelerated += e.Usage.Total
	}
}

// Only complete calendar-day queries may pull prior history. It is comparison
// evidence only: it must never contribute to visible or exported totals.
func (s daySeries) lookback(ctx context.Context, d *store.Store, f model.Filter, selected string, meta map[string]model.SessionInfo) error {
	if len(s) == 0 || f.SinceDate == "" {
		return nil
	}
	until, err := time.ParseInLocation("2006-01-02", f.SinceDate, d.Location())
	if err != nil {
		return err
	}
	f.Until = until
	f.UntilDate = f.SinceDate
	f.Since = until.AddDate(0, 0, -7)
	f.SinceDate = f.Since.Format("2006-01-02")
	// Active descendants can differ between windows. Resolve historical
	// membership independently before filtering to the selected root.
	f.SessionScope = ""
	ranks, err := d.SessionRanks(ctx, f)
	if err != nil || len(ranks) == 0 {
		return err
	}
	roots := resolveRoots(ranks, meta)
	if selected != "" {
		var ids []string
		for id := range ranks {
			if roots[id] == selected {
				ids = append(ids, id)
			}
		}
		if len(ids) == 0 {
			return nil
		}
		f = store.SessionScope(f, ids)
	}
	return d.AnalysisRows(ctx, f, func(e model.UsageEvent) error {
		root := roots[e.SessionID]
		s.observe(e, root, root != e.SessionID)
		if day := s[e.LocalDate]; day != nil {
			day.reference = true
		}
		return nil
	})
}

func sumKeys(dst, src map[string]int64) {
	for k, v := range src {
		dst[k] += v
	}
}
func positiveChange(kind string, current, prior map[string]int64, n float64, tasks metricGroups) (driver, bool) {
	best := driver{Kind: kind}
	for name, v := range current {
		delta := float64(v) - float64(prior[name])/n
		if delta > best.Delta || delta == best.Delta && name < best.Key {
			best.Key = name
			best.Delta = delta
		}
	}
	if kind == "task" && tasks[best.Key] != nil {
		best.Title = tasks[best.Key].Title
	}
	return best, best.Delta > 0
}

// Compare to up to seven prior active local dates. Silence and missing logs
// are indistinguishable, so never manufacture zero baselines for missing days.
func (s daySeries) detect(tasks metricGroups) ([]finding, int) {
	keys := make([]string, 0, len(s))
	for k, v := range s {
		if !v.reference {
			keys = append(keys, k)
		}
	}
	sort.Sort(sort.Reverse(sort.StringSlice(keys)))
	result := []finding{}
	available := 0
	for _, k := range keys {
		at, err := time.Parse("2006-01-02", k)
		if err != nil {
			continue
		}
		current := s[k]
		if current.usage.Total <= 0 {
			continue
		}
		prior := dayStats{models: map[string]int64{}, projects: map[string]int64{}, tasks: map[string]int64{}}
		n := 0
		for i := 1; i <= 7; i++ {
			d := s[at.AddDate(0, 0, -i).Format("2006-01-02")]
			if d == nil || d.usage.Total <= 0 {
				continue
			}
			n++
			prior.usage = prior.usage.Add(d.usage)
			prior.accelerated += d.accelerated
			prior.children += d.children
			sumKeys(prior.models, d.models)
			sumKeys(prior.projects, d.projects)
			sumKeys(prior.tasks, d.tasks)
		}
		available = max(n, available)
		if n < 3 {
			continue
		}
		samples := float64(n)
		item := finding{Day: k, Samples: n}
		total, mean := float64(current.usage.Total), float64(prior.usage.Total)/samples
		if total >= mean*2 && total-mean >= 10000 {
			item.Kind, item.Value, item.Baseline = "volume", total, mean
			for _, fields := range []struct {
				kind        string
				today, past map[string]int64
			}{{"task", current.tasks, prior.tasks}, {"model", current.models, prior.models}, {"project", current.projects, prior.projects}} {
				if best, ok := positiveChange(fields.kind, fields.today, fields.past, samples, tasks); ok {
					item.Drivers = append(item.Drivers, best)
				}
			}
			result = append(result, item)
		}
		if current.usage.Input >= 10000 && prior.usage.Input >= 10000 {
			now, prev := float64(current.usage.CachedInput)/float64(current.usage.Input), float64(prior.usage.CachedInput)/float64(prior.usage.Input)
			if prev-now >= 0.20-1e-12 {
				result = append(result, finding{Day: k, Kind: "cache", Value: now, Baseline: prev, Samples: n})
			}
		}
		for _, x := range []struct {
			kind string
			v, p int64
		}{{"speed", current.accelerated, prior.accelerated}, {"delegation", current.children, prior.children}} {
			now, prev := float64(x.v)/total, float64(x.p)/float64(prior.usage.Total)
			if total >= 10000 && now >= 0.50 && now-prev >= 0.25-1e-12 {
				result = append(result, finding{Day: k, Kind: x.kind, Value: now, Baseline: prev, Samples: n})
			}
		}
	}
	return result, available
}
