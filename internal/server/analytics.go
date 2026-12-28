package server

import (
	"context"
	"fmt"
	"net/http"
	"sort"
	"time"

	"github.com/zJay26/codex-usage/internal/model"
	"github.com/zJay26/codex-usage/internal/pricing"
	"github.com/zJay26/codex-usage/internal/store"
)

type analysisMetric struct {
	Key         string           `json:"key"`
	Title       string           `json:"title,omitempty"`
	Usage       model.TokenUsage `json:"usage"`
	Estimate    pricing.Estimate `json:"estimate"`
	Events      int64            `json:"events"`
	Gaps        int64            `json:"gap_tokens"`
	Unknown     int64            `json:"unknown_tokens"`
	Accelerated int64            `json:"accelerated_tokens"`
	Children    int64            `json:"child_tokens"`
	Start       int64            `json:"first,omitempty"`
	End         int64            `json:"last,omitempty"`
	modes       model.ModeUsage
	builder     *pricing.Builder
}

func (m *analysisMetric) observe(e model.UsageEvent, child bool) *pricing.Builder {
	m.Usage = m.Usage.Add(e.Usage)
	m.Events++
	m.modes.Add(e.Usage, e.ServiceMode.ServiceMode)
	if !e.Timestamp.IsZero() {
		at := e.Timestamp.Unix()
		if m.Start == 0 || at < m.Start {
			m.Start = at
		}
		m.End = max(m.End, at)
	}
	if child {
		m.Children += e.Usage.Total
	}
	if e.Confidence != model.ConfidenceExact {
		m.Gaps += e.Usage.Total
	}
	switch e.ServiceMode.Normalized().ServiceMode {
	case model.ModeUnknown:
		m.Unknown += e.Usage.Total
	case model.ModeFast, model.ModeUltrafast:
		m.Accelerated += e.Usage.Total
	}
	return m.builder
}

type metricGroups map[string]*analysisMetric

func (g metricGroups) get(key string, base *pricing.Builder) *analysisMetric {
	if g[key] == nil {
		g[key] = &analysisMetric{Key: key, builder: base.EmptySummary()}
	}
	return g[key]
}
func (g metricGroups) sorted() []*analysisMetric {
	list := make([]*analysisMetric, 0, len(g))
	for _, metric := range g {
		list = append(list, metric)
	}
	sort.Slice(list, func(i, j int) bool {
		a, b := list[i], list[j]
		if a.Usage.Total == b.Usage.Total {
			return a.Key < b.Key
		}
		return a.Usage.Total > b.Usage.Total
	})
	return list
}
func finishGroup(rows []*analysisMetric) []*analysisMetric {
	for _, v := range rows {
		v.Estimate = v.builder.Summary()
	}
	return rows
}

type eventInsight struct {
	Turn       *analysisMetric   `json:"turn,omitempty"`
	SessionID  string            `json:"session_id"`
	ID         string            `json:"id"`
	TurnID     string            `json:"turn_id"`
	At         time.Time         `json:"timestamp"`
	Model      string            `json:"model"`
	Mode       string            `json:"mode"`
	ModeSource string            `json:"mode_source"`
	Confidence string            `json:"confidence"`
	Usage      model.TokenUsage  `json:"usage"`
	Estimate   pricing.Estimate  `json:"estimate"`
	Request    *pricing.Estimate `json:"standard_request_estimate,omitempty"`
}
type analysisReport struct {
	Revision     uint64            `json:"data_revision"`
	Basis        string            `json:"basis"`
	Summary      *analysisMetric   `json:"summary"`
	Models       []*analysisMetric `json:"models"`
	Modes        []*analysisMetric `json:"modes"`
	Roles        []*analysisMetric `json:"roles"`
	Strategies   []*analysisMetric `json:"strategies"`
	Tasks        []*analysisMetric `json:"tasks"`
	TaskCount    int               `json:"task_count"`
	Offset       int               `json:"offset"`
	Selected     string            `json:"selected,omitempty"`
	Members      []taskNode        `json:"members,omitempty"`
	Timeline     []eventInsight    `json:"timeline,omitempty"`
	EventsOffset int               `json:"events_offset"`
	Findings     []finding         `json:"findings"`
	BaselineDays int               `json:"baseline_days"`
}

const taskPageSize = 12
const eventPageSize = 30

func (s *Server) handleAnalytics(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w, http.MethodGet)
		return
	}
	q := r.URL.Query()
	f, err := parseFilterIn(q, s.Store.Location())
	if err != nil {
		http.Error(w, err.Error(), 400)
		return
	}
	if f.CostBasis == "" {
		f.CostBasis = pricing.FastWeightedBasis
	}
	rates, err := s.pricingOverrides()
	if err != nil {
		writeError(w, err)
		return
	}
	report := analysisReport{Basis: f.CostBasis, Offset: max(0, parseInt(q.Get("offset"), 0)), EventsOffset: max(0, parseInt(q.Get("events_offset"), 0))}
	err = s.Store.ReadSnapshot(r.Context(), func(data *store.Store) error {
		return report.build(r.Context(), data, f, q.Get("task"), rates)
	})
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, 200, report)
}

func (a *analysisReport) build(ctx context.Context, d *store.Store, f model.Filter, requested string, rates map[string]pricing.Override) error {
	version, err := d.DataRevision(ctx)
	if err != nil {
		return err
	}
	a.Revision = version
	base, err := pricing.NewBuilderForBasis(rates, f.CostBasis, d.Location())
	if err != nil {
		return err
	}
	a.Summary = &analysisMetric{Key: "total", builder: base}
	ranks, err := d.SessionRanks(ctx, f)
	if err != nil {
		return err
	}
	meta, err := d.SessionRelationships(ctx)
	if err != nil {
		return err
	}
	roots := resolveRoots(ranks, meta)
	if requested != "" {
		root, ok := roots[requested]
		if !ok {
			root, ok = roots[store.SessionKey(requested)]
		}
		if !ok {
			a.Summary.Estimate = base.Summary()
			return nil
		}
		a.Selected = root
		ids := make([]string, 0)
		for id := range ranks {
			if roots[id] == root {
				ids = append(ids, id)
			}
		}
		f = store.SessionScope(f, ids)
	}
	// Accumulate complete filtered turns for the current page only. Reusing a
	// turn ID in another session never combines the two conversations.
	type turnKey struct{ session, turn string }
	turns := map[turnKey]*analysisMetric{}
	var entries []model.UsageEvent
	if a.Selected != "" {
		entries, err = d.Events(ctx, store.EventQuery{Filter: f, Limit: eventPageSize, Offset: a.EventsOffset})
		if err != nil {
			return err
		}
		if len(entries) == 0 && a.EventsOffset > 0 {
			a.EventsOffset = 0
			entries, err = d.Events(ctx, store.EventQuery{Filter: f, Limit: eventPageSize})
			if err != nil {
				return err
			}
		}
		for _, event := range entries {
			if event.TurnID != "" {
				turns[turnKey{store.SessionKey(event.SessionID), event.TurnID}] = &analysisMetric{Key: event.TurnID, builder: base.EmptySummary()}
			}
		}
	}
	models, modes, roles, pairs, tasks, members := metricGroups{}, metricGroups{}, metricGroups{}, metricGroups{}, metricGroups{}, metricGroups{}
	days := daySeries{}
	err = d.AnalysisRows(ctx, f, func(e model.UsageEvent) error {
		root := roots[e.SessionID]
		if root == "" {
			return fmt.Errorf("missing session rank for %q", e.SessionID)
		}
		role := "main"
		if root != e.SessionID {
			role = "subagent"
		} else if meta[root].ParentSessionID != "" || e.AgentType == "subagent" {
			role = "unlinked"
		}
		mode := e.ServiceMode.Normalized().ServiceMode
		task := tasks.get(root, base)
		if task.Title == "" {
			task.Title = compactText(meta[root].Title, 160)
			if task.Title == "" && root == e.SessionID {
				task.Title = compactText(e.ThreadTitle, 160)
			}
		}
		child := role == "subagent"
		destinations := []*pricing.Builder{
			a.Summary.observe(e, child), models.get(e.Model, base).observe(e, child),
			modes.get(mode, base).observe(e, child), roles.get(role, base).observe(e, child),
			pairs.get(e.Model+" · "+mode, base).observe(e, child), task.observe(e, child),
		}
		if a.Selected != "" {
			item := members.get(e.SessionID, base)
			if item.Title == "" {
				item.Title = compactText(meta[e.SessionID].Title, 160)
				if item.Title == "" {
					item.Title = compactText(e.ThreadTitle, 160)
				}
			}
			destinations = append(destinations, item.observe(e, child))
			if turn := turns[turnKey{e.SessionID, e.TurnID}]; turn != nil {
				destinations = append(destinations, turn.observe(e, child))
			}
		}
		days.observe(e, root, child)
		return base.Distribute(e, destinations...)
	})
	if err != nil {
		return err
	}
	a.Summary.Estimate = base.Summary()
	a.Models = finishGroup(models.sorted())
	a.Modes = finishGroup(modes.sorted())
	a.Roles = finishGroup(roles.sorted())
	a.Strategies = finishGroup(pairs.sorted())
	ordered := tasks.sorted()
	a.TaskCount = len(ordered)
	if a.Offset >= len(ordered) {
		a.Offset = 0
	}
	a.Tasks = finishGroup(ordered[a.Offset : a.Offset+min(taskPageSize, len(ordered)-a.Offset)])
	if err := days.lookback(ctx, d, f, a.Selected, meta); err != nil {
		return err
	}
	a.Findings, a.BaselineDays = days.detect(tasks)
	if a.Selected == "" {
		return nil
	}
	if err := a.buildMembers(members, meta, base); err != nil {
		return err
	}
	for _, e := range entries {
		single := base.EmptySummary()
		if err := single.AddToSummary(e); err != nil {
			return err
		}
		line := eventInsight{SessionID: e.SessionID, ID: e.ID, TurnID: e.TurnID, At: e.Timestamp, Model: e.Model, Mode: e.ServiceMode.Normalized().ServiceMode, ModeSource: e.ModeSource, Confidence: e.Confidence, Usage: e.Usage, Estimate: single.Summary()}
		line.SessionID = store.SessionKey(line.SessionID)
		if turn := turns[turnKey{line.SessionID, line.TurnID}]; turn != nil {
			turn.Estimate = turn.builder.Summary()
			line.Turn = turn
		}
		if request, ok, err := pricing.RequestEstimate(e, rates); err != nil {
			return err
		} else if ok {
			line.Request = &request
		}
		a.Timeline = append(a.Timeline, line)
	}
	return nil
}

// Walk each node exactly once, preserving filtered ancestors as zero-own-cost
// context and fork origins as links. The reverse pass sums disjoint children.
func (a *analysisReport) buildMembers(members metricGroups, meta map[string]model.SessionInfo, base *pricing.Builder) error {
	rows := make([]store.SessionRow, 0, len(members))
	for id, m := range members {
		info := meta[id]
		info.SessionID = id
		info.Title = m.Title
		row := store.SessionRow{SessionInfo: info, Usage: m.Usage, EventCount: m.Events}
		if m.End != 0 {
			row.LastUsage = time.Unix(m.End, 0)
		}
		row.Modes = m.modes
		rows = append(rows, row)
	}
	nodes, children, roots := buildTaskTree(rows, meta)
	if len(roots) != 1 || roots[0] != a.Selected {
		return fmt.Errorf("inconsistent task membership")
	}
	stack := []string{a.Selected}
	for len(stack) > 0 {
		id := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		n := nodes[id]
		n.Title = compactText(n.Title, 160)
		if n.ParentID != "" {
			n.Depth = nodes[n.ParentID].Depth + 1
		}
		n.Estimate = members.get(id, base).builder.Summary()
		a.Members = append(a.Members, *n)
		for i := len(children[id]) - 1; i >= 0; i-- {
			stack = append(stack, children[id][i])
		}
	}
	for i := len(a.Members) - 1; i >= 0; i-- {
		n := &a.Members[i]
		builder := members[n.SessionID].builder
		n.SubtreeEstimate = builder.Summary()
		if n.ParentID != "" {
			if err := members[n.ParentID].builder.MergeSummary(builder); err != nil {
				return err
			}
		}
	}
	return nil
}
