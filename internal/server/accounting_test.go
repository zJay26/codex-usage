package server

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/zJay26/codex-usage/internal/model"
	"github.com/zJay26/codex-usage/internal/pricing"
	"github.com/zJay26/codex-usage/internal/store"
)

func TestSessionCacheSeesAnotherWriterAndPricingChanges(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "usage.sqlite")
	a, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	b, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	overrides := map[string]pricing.Override{"custom": {AliasOf: "gpt-5.4"}}
	s := &Server{Store: a, LoadPricingOverrides: func() (map[string]pricing.Override, error) { return overrides, nil }}
	insert := func(id, modelName string, n int64) {
		t.Helper()
		_, err := b.InsertEvent(ctx, model.UsageEvent{ID: id, SessionID: "mixed", Model: modelName, Timestamp: time.Now(), Usage: model.TokenUsage{Input: n, Total: n}, Provenance: model.ProvenanceSessionJSONL, Confidence: model.ConfidenceExact}, "fixture")
		if err != nil {
			t.Fatal(err)
		}
	}
	get := func() sessionResponseItem {
		t.Helper()
		r := httptest.NewRequest("GET", "/api/v1/sessions?q=gpt-5.4", nil)
		w := httptest.NewRecorder()
		s.handleSessions(w, r)
		if w.Code != 200 {
			t.Fatal(w.Body.String())
		}
		var payload struct {
			Items []sessionResponseItem `json:"items"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &payload); err != nil {
			t.Fatal(err)
		}
		if len(payload.Items) != 1 {
			t.Fatalf("rows=%+v", payload.Items)
		}
		return payload.Items[0]
	}
	insert("one", "gpt-5.4", 100)
	first := get()
	if first.Usage.Total != 100 {
		t.Fatal(first)
	}
	insert("two", "custom", 200)
	second := get()
	if second.Usage.Total != 300 || second.Estimate.PricedTokens != 300 {
		t.Fatalf("search/cache scope mismatch: %+v", second)
	}
	overrides["custom"] = pricing.Override{AliasOf: "gpt-5.5"}
	third := get()
	if third.Estimate.USD == second.Estimate.USD {
		t.Fatal("external pricing update reused old estimate")
	}
}

func TestTaskTreeTotalsFiltersCyclesAndMissingParents(t *testing.T) {
	rows := []store.SessionRow{}
	for id, total := range map[string]int64{"root": 100, "child": 30, "grandchild": 20, "orphan": 7, "cycle-a": 3, "cycle-b": 4} {
		rows = append(rows, store.SessionRow{SessionInfo: model.SessionInfo{SessionID: id}, Usage: model.TokenUsage{Input: total, Total: total}})
	}
	meta := map[string]model.SessionInfo{
		"root": {SessionID: "root"}, "child": {SessionID: "child", ParentSessionID: "root", ForkedFromID: "unrelated"}, "grandchild": {SessionID: "grandchild", ParentSessionID: "child"},
		"orphan": {SessionID: "orphan", ParentSessionID: "missing"}, "cycle-a": {SessionID: "cycle-a", ParentSessionID: "cycle-b"}, "cycle-b": {SessionID: "cycle-b", ParentSessionID: "cycle-a"},
	}
	nodes, _, roots := buildTaskTree(rows, meta)
	if nodes["root"].SubtreeUsage.Total != 150 || len(roots) != 3 {
		t.Fatalf("tree: %+v roots=%v", nodes["root"], roots)
	}
	var total int64
	for _, id := range roots {
		total += nodes[id].SubtreeUsage.Total
	}
	if total != 164 {
		t.Fatalf("duplicated tree accounting: %d", total)
	}
	if nodes["orphan"].RelationshipStatus != "missing_parent" {
		t.Fatal("orphan was hidden")
	}
	filtered := []store.SessionRow{{SessionInfo: model.SessionInfo{SessionID: "grandchild"}, Usage: model.TokenUsage{Total: 20}}}
	nodes, _, _ = buildTaskTree(filtered, meta)
	if !nodes["root"].ContextOnly || nodes["root"].Usage.Total != 0 || nodes["root"].SubtreeUsage.Total != 20 {
		t.Fatal("ancestor leaked unfiltered usage")
	}
}

func TestMeasurementDayUsesDSTAndFractionalOffsets(t *testing.T) {
	for _, tc := range []struct {
		zone, date, start string
		hours             int
	}{
		{"America/New_York", "2026-03-08", "2026-03-08T05:00:00Z", 23},
		{"America/New_York", "2026-11-01", "2026-11-01T04:00:00Z", 25},
		{"Asia/Kathmandu", "2026-09-08", "2026-09-07T18:15:00Z", 24},
	} {
		loc, err := time.LoadLocation(tc.zone)
		if err != nil {
			t.Fatal(err)
		}
		w := makeHourWindow(tc.date, loc, time.Now(), false)
		if w.Start.Format(time.RFC3339) != tc.start || w.Hours != tc.hours {
			t.Fatalf("%s: %+v", tc.zone, w)
		}
	}
}

func TestHalfHourTransitionsKeepEventsAndDrillDownAligned(t *testing.T) {
	t.Setenv("CODEX_USAGE_TIMEZONE", "Australia/Lord_Howe")
	st, err := store.Open(filepath.Join(t.TempDir(), "ledger.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	srv := &Server{Store: st}
	for _, tc := range []struct {
		date, short string
		count       int
	}{
		{"2026-10-04", "2026-10-03T15:30:00Z", 24},
		{"2026-04-05", "2026-04-04T15:00:00Z", 25},
	} {
		t.Run(tc.date, func(t *testing.T) {
			short, _ := time.Parse(time.RFC3339, tc.short)
			complete := makeHourWindow(tc.date, st.Location(), short.Add(15*time.Minute), true)
			if !complete.End.Equal(short) {
				t.Fatal("included unfinished interval", complete)
			}
			times := []time.Time{short.Add(-time.Second), short, short.Add(30*time.Minute - time.Second), short.Add(30 * time.Minute)}
			for i, at := range times {
				n := int64(1 << i)
				_, err := st.InsertEvent(context.Background(), model.UsageEvent{ID: at.String(), Timestamp: at, Model: "gpt-5.4", Usage: model.TokenUsage{Input: n, Total: n}, Provenance: model.ProvenanceSessionJSONL}, "fixture")
				if err != nil {
					t.Fatal(err)
				}
			}
			w := httptest.NewRecorder()
			srv.handleTimeseries(w, httptest.NewRequest("GET", "/api/v1/timeseries?date="+tc.date+"&bucket=hour", nil))
			var result struct {
				Window hourWindow
				Points []model.Point
			}
			if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil || w.Code != 200 {
				t.Fatal(w.Code, w.Body.String(), err)
			}
			if result.Window.Hours != tc.count || len(result.Window.Boundaries) != tc.count+1 || len(result.Points) != 3 {
				t.Fatal(result)
			}
			shortCount := 0
			for i, at := range result.Window.Boundaries[:tc.count] {
				end := result.Window.Boundaries[i+1]
				if at.Equal(short) {
					shortCount++
					if end.Sub(at) != 30*time.Minute {
						t.Fatal(at, end)
					}
				} else if end.Sub(at) != time.Hour {
					t.Fatal(at, end)
				}
			}
			if shortCount != 1 {
				t.Fatal("short interval missing")
			}
			for i, n := range []int64{1, 6, 8} {
				if result.Points[i].Usage.Total != n {
					t.Fatal(result.Points)
				}
			}
			if !result.Points[1].Time.Equal(short) {
				t.Fatal(result.Points[1])
			}
			cost := httptest.NewRecorder()
			srv.handleCostEstimate(cost, httptest.NewRequest("GET", "/api/v1/cost-estimate?since="+tc.short+"&until="+short.Add(30*time.Minute).Format(time.RFC3339), nil))
			var report pricing.Report
			if err := json.Unmarshal(cost.Body.Bytes(), &report); err != nil || cost.Code != 200 || report.Summary.PricedTokens != 6 {
				t.Fatal(cost.Body.String(), err)
			}
		})
	}
	for _, date := range []string{"2026-04-04", "2026-04-06", "2026-10-03", "2026-10-05"} {
		w := makeHourWindow(date, st.Location(), time.Time{}, false)
		if w.Hours != 24 || w.Boundaries != nil {
			t.Fatal(w)
		}
	}
}
