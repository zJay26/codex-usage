package server

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zJay26/codex-usage/internal/model"
	"github.com/zJay26/codex-usage/internal/pricing"
	"github.com/zJay26/codex-usage/internal/store"
)

func analysisFixture(t *testing.T) (*store.Store, http.Handler) {
	t.Helper()
	t.Setenv("CODEX_USAGE_TIMEZONE", "UTC")
	st, err := store.Open(filepath.Join(t.TempDir(), "analysis.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	return st, (&Server{Store: st}).Handler()
}
func addMetric(t *testing.T, st *store.Store, id, sid, name, mode string, day int, total, cached int64) {
	t.Helper()
	at := time.Date(2026, 7, day, 13, 0, 0, 0, time.UTC)
	ev := model.UsageEvent{ID: fmt.Sprintf("jsonl-response:%x", sha256.Sum256([]byte(id))), SessionID: sid, TurnID: "t" + id, Timestamp: at, ObservedAt: at, Model: name, ServiceMode: model.ServiceMode{ServiceMode: mode}, Usage: model.TokenUsage{Total: total, Input: total, CachedInput: cached}, Provenance: model.ProvenanceSessionJSONL, Confidence: model.ConfidenceExact}
	if ok, err := st.InsertEvent(context.Background(), ev, "example.jsonl"); !ok || err != nil {
		t.Fatalf("insert event %q: %v", id, err)
	}
}
func addRelation(t *testing.T, st *store.Store, id, parent, fork string) {
	t.Helper()
	ctx := context.Background()
	if err := st.UpsertSession(ctx, model.SessionInfo{SessionID: id, Title: "Activity " + id}); err != nil {
		t.Fatal(err)
	}
	if err := st.PutRelationship(ctx, id, parent, fork); err != nil {
		t.Fatal(err)
	}
}
func getData(t *testing.T, h http.Handler, path string, out any) http.Header {
	t.Helper()
	r := httptest.NewRequest(http.MethodGet, "/api/v1/"+path, nil)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 200 {
		t.Fatalf("GET %s: %d %s", path, w.Code, w.Body.String())
	}
	if err := json.Unmarshal(w.Body.Bytes(), out); err != nil {
		t.Fatal(err)
	}
	return w.Header()
}
func TestAnalyticsSubtreeDatesSpeedAndContext(t *testing.T) {
	st, h := analysisFixture(t)
	const astra = "gpt-6.3-astra"
	addRelation(t, st, "root", "", "")
	addRelation(t, st, "sub", "root", "")
	addRelation(t, st, "leaf", "sub", "")
	addRelation(t, st, "fork", "", "root")
	addMetric(t, st, "a", "root", astra, "standard", 1, 1000000, 0)
	addMetric(t, st, "b", "sub", astra, "fast", 2, 300000, 0)
	addMetric(t, st, "c", "leaf", "unpriced", "unknown", 3, 20000, 0)
	addMetric(t, st, "d", "fork", astra, "standard", 4, 40000, 0)
	var a analysisReport
	getData(t, h, "analytics?task=leaf", &a)
	if a.Selected != "root" || a.Summary.Usage.Total != 1320000 || a.Summary.Children != 320000 || a.Summary.Unknown != 20000 || a.Summary.Events != 3 || len(a.Members) != 3 {
		t.Fatalf("incorrect tree: %+v", a.Summary)
	}
	want := a.Summary.Estimate
	if want.USD != "12.800000000" || want.StandardBaseUSD != "10.400000000" || want.FastSurchargeUSD != "2.400000000" || want.UnpricedTokens != 20000 || !reflect.DeepEqual(a.Members[0].SubtreeEstimate, want) {
		t.Fatalf("wrong cost %v %v", want, a.Members[0])
	}
	if a.Members[1].SubtreeModes.Fast.Input != 300000 || a.Members[0].SubtreeModes.Unknown.Input != 20000 || len(a.Timeline) != 3 || a.Timeline[1].Request == nil || a.Timeline[1].Request.USD != "4.800000000" {
		t.Fatalf("timeline evidence %+v", a.Timeline)
	}
	var f analysisReport
	getData(t, h, "analytics?since=2026-07-02&until=2026-07-03&task=sub", &f)
	if len(f.Members) != 2 || !f.Members[0].ContextOnly || f.Members[0].Usage.Total != 0 || f.Members[0].SubtreeEstimate.USD != "4.800000000" || f.Summary.Usage.Total != 300000 {
		t.Fatal("context leaked into costs")
	}
	var tree struct {
		Items []taskNode `json:"items"`
		Count int        `json:"root_count"`
	}
	getData(t, h, "session-tree?limit=1&offset=1&cost_basis=codex_fast_weighted", &tree)
	if tree.Count != 2 || len(tree.Items) != 3 || tree.Items[0].SessionID != "root" || !reflect.DeepEqual(tree.Items[0].SubtreeEstimate, want) {
		t.Fatal("paged tree and full analysis differ")
	}
	var no analysisReport
	getData(t, h, "analytics?task=not-found", &no)
	if no.Summary.Usage.Total != 0 {
		t.Fatal("missing task leaked all data")
	}
}
func TestAnomaliesExplainIndependentWindows(t *testing.T) {
	st, h := analysisFixture(t)
	addRelation(t, st, "parent", "", "")
	addRelation(t, st, "child", "parent", "")
	for day := 1; day < 8; day++ {
		addMetric(t, st, fmt.Sprint(day), "parent", "gpt-6.2-sol", "standard", day, 20000, 18000)
	}
	addMetric(t, st, "peak", "child", "gpt-6.3-astra", "fast", 8, 80000, 4000)
	var a analysisReport
	getData(t, h, "analytics?date=2026-07-08", &a)
	if a.Summary.Usage.Total != 80000 || len(a.Findings) != 4 || a.BaselineDays != 7 {
		t.Fatalf("baseline %+v / %+v", a.Summary, a.Findings)
	}
	f := a.Findings[0]
	if f.Value != 80000 || f.Baseline != 20000 || f.Drivers[0].Key != "parent" || f.Drivers[0].Delta != 60000 || f.Drivers[1].Key != "gpt-6.3-astra" {
		t.Fatalf("drivers %+v", f)
	}
	for _, url := range []string{"analytics?date=2026-07-02", "analytics?date=2026-07-08&mode=fast", "analytics?date=2026-07-08&model=gpt-6.3-astra", "analytics?since=2026-07-08T12:00&until=2026-07-08T14:00"} {
		var out analysisReport
		getData(t, h, url, &out)
		if len(out.Findings) > 0 {
			t.Fatalf("overclaim %s: %+v", url, out.Findings)
		}
	}
}
func TestRevisionAndPriceInvalidateDashboard(t *testing.T) {
	st, _ := analysisFixture(t)
	addMetric(t, st, "a", "root", "test-model", "unknown", 2, 1000000, 0)
	rates := map[string]pricing.Override{}
	srv := &Server{Store: st, LoadPricingOverrides: func() (map[string]pricing.Override, error) { return rates, nil }}
	h := srv.Handler()
	var a analysisReport
	for _, state := range []string{"miss", "hit"} {
		hdr := getData(t, h, "analytics", &a)
		if !strings.Contains(hdr.Get("Server-Timing"), state) || a.Summary.Estimate.UnpricedTokens != 1000000 {
			t.Fatalf("cache: %v %v", hdr, a.Summary)
		}
	}
	if err := json.Unmarshal([]byte(`{"test-model":{"input_usd_per_million":"1","cached_input_usd_per_million":"0","cache_write_input_usd_per_million":"0","output_usd_per_million":"1"}}`), &rates); err != nil {
		t.Fatal(err)
	}
	getData(t, h, "analytics", &a)
	if a.Summary.Estimate.USD != "1.000000000" {
		t.Fatalf("stale price %v", a.Summary.Estimate)
	}
	rev := a.Revision
	addMetric(t, st, "b", "root", "test-model", "unknown", 2, 2000000, 0)
	getData(t, h, "analytics", &a)
	if rev >= a.Revision || a.Summary.Estimate.USD != "3.000000000" {
		t.Fatal("stale revision")
	}
	for _, path := range []string{"summary?since=24h", "timeseries?complete_hours=1&bucket=hour&date=2026-07-02"} {
		if getData(t, h, path, new(any)).Get("Server-Timing") != "" {
			t.Fatalf("moving windows cached %s", path)
		}
	}
}
func TestRankPageEqualsFullTree(t *testing.T) {
	rng := rand.New(rand.NewPCG(12, 123))
	for trial := 0; trial < 125; trial++ {
		ranks := map[string]int64{}
		meta := map[string]model.SessionInfo{}
		var rows []store.SessionRow
		for i := 0; i < 43; i++ {
			id := fmt.Sprintf("%02d", i)
			p := ""
			if rng.IntN(4) > 0 {
				p = fmt.Sprintf("%02d", rng.IntN(48))
			}
			if rng.IntN(8) != 0 {
				meta[id] = model.SessionInfo{SessionID: id, ParentSessionID: p}
			}
			if rng.IntN(3) == 0 {
				continue
			}
			at := int64(1 + rng.IntN(10))
			ranks[id] = at
			rows = append(rows, store.SessionRow{SessionInfo: model.SessionInfo{SessionID: id}, LastUsage: time.Unix(at, 0)})
		}
		_, _, roots := buildTaskTree(rows, meta)
		for i := 0; i < len(roots); i += 4 {
			ids, n := rankPage(ranks, meta, 4, i)
			if n != len(roots) {
				t.Fatalf("%d != %d", n, len(roots))
			}
			var page []store.SessionRow
			for _, r := range rows {
				if slices.Contains(ids, r.SessionID) {
					page = append(page, r)
				}
			}
			_, _, got := buildTaskTree(page, meta)
			if !slices.Equal(got, roots[i:min(i+4, len(roots))]) {
				t.Fatalf("trial %d page %d got %q whole %q", trial, i, got, roots)
			}
		}
	}
}

func TestAuditScopedLookback(t *testing.T) {
	st, h := analysisFixture(t)
	addRelation(t, st, "p", "", "")
	addRelation(t, st, "prior", "p", "")
	addRelation(t, st, "now", "p", "")
	for i := 1; i < 8; i++ {
		addMetric(t, st, fmt.Sprint(i), "prior", "gpt-6.2-sol", "standard", i, 20000, 18000)
	}
	addMetric(t, st, "peak", "now", "gpt-6.2-sol", "fast", 8, 80000, 4000)
	for _, q := range []string{"", "&task=p", "&task=now"} {
		var a analysisReport
		getData(t, h, "analytics?date=2026-07-08"+q, &a)
		if a.Summary.Usage.Total != 80000 || a.BaselineDays != 7 || len(a.Findings) != 3 {
			t.Errorf("q=%s total=%d baseline=%d findings=%+v", q, a.Summary.Usage.Total, a.BaselineDays, a.Findings)
		}
	}
}
func TestAuditScopedLookbackExaggeration(t *testing.T) {
	st, h := analysisFixture(t)
	addRelation(t, st, "p", "", "")
	addRelation(t, st, "prior", "p", "")
	for i := 1; i < 8; i++ {
		addMetric(t, st, fmt.Sprint(i), "prior", "gpt-6.2-sol", "standard", i, 20000, 18000)
		addMetric(t, st, fmt.Sprintf("p%d", i), "p", "gpt-6.2-sol", "standard", i, 20000, 18000)
	}
	addMetric(t, st, "peak", "p", "gpt-6.2-sol", "standard", 8, 40000, 36000)
	for _, q := range []string{"", "&task=p"} {
		var a analysisReport
		getData(t, h, "analytics?date=2026-07-08"+q, &a)
		if a.Summary.Usage.Total != 40000 || a.BaselineDays != 7 || len(a.Findings) != 0 {
			t.Errorf("q=%s total=%d baseline=%d findings=%+v", q, a.Summary.Usage.Total, a.BaselineDays, a.Findings)
		}
	}
}
func TestAuditReservedSession(t *testing.T) {
	st, h := analysisFixture(t)
	addMetric(t, st, "a", "jsonl-unknown", "gpt-6.2-sol", "standard", 8, 40000, 36000)
	for _, q := range []string{"analytics", "analytics?task=jsonl-unknown", "session-tree", "sessions"} {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("GET", "/api/v1/"+q, nil)
		h.ServeHTTP(w, r)
		if w.Code != 200 || !strings.Contains(w.Body.String(), `"total":40000`) {
			t.Errorf("q=%s response=%d %s", q, w.Code, w.Body.String()[:min(160, w.Body.Len())])
		}
	}
}
func TestAuditWideDeepTask(t *testing.T) {
	st, h := analysisFixture(t)
	addRelation(t, st, "p", "", "")
	for i := 0; i < 1005; i++ {
		id := fmt.Sprintf("n%05d", i)
		parent := "p"
		if i > 0 {
			parent = fmt.Sprintf("n%05d", (i-1)/2)
		}
		addRelation(t, st, id, parent, "")
		usage := []int64{12349, 12345, 98765, 43210}[i%4]
		addMetric(t, st, id, id, []string{"gpt-6.3-astra", "gpt-6.1-terra", "none"}[i%3], []string{"standard", "fast", "unknown", "ultrafast"}[i%4], i%8+1, usage, usage/3)
	}
	for _, q := range []string{"", "&mode=fast", "&model=gpt-6.1-terra", "&date=2026-07-08", "&mode=ultrafast&q=n000", "&since=2026-07-07T12:00&until=2026-07-09T00:00&mode=fast_only"} {
		var a analysisReport
		var tree struct {
			Items []taskNode `json:"items"`
		}
		var estimate struct {
			Estimate struct {
				USD string `json:"usd"`
			} `json:"summary"`
		}
		getData(t, h, "analytics?task=p"+q, &a)
		getData(t, h, "session-tree?limit=1&cost_basis=codex_fast_weighted"+q, &tree)
		getData(t, h, "cost-estimate?fill_days=0&cost_basis=codex_fast_weighted"+q, &estimate)
		if a.Summary.Events == 0 {
			continue
		}
		if len(tree.Items) != len(a.Members) || tree.Items[0].SubtreeUsage != a.Summary.Usage || tree.Items[0].SubtreeEstimate.USD != a.Summary.Estimate.USD || tree.Items[0].SubtreeEstimate.UnpricedTokens != a.Summary.Estimate.UnpricedTokens || a.Summary.Estimate.USD != estimate.Estimate.USD {
			t.Errorf("wide issue q=%s tree=%s/%d analytics=%s/%d summary=%s", q, tree.Items[0].SubtreeEstimate.USD, len(tree.Items), a.Summary.Estimate.USD, len(a.Members), estimate.Estimate.USD)
		}
	}
}

func TestAuditNegativeRelative(t *testing.T) {
	_, h := analysisFixture(t)
	for _, since := range []string{"-1s", "-500ms", "-1h"} {
		route := "summary?since=" + since
		getData(t, h, route, new(any))
		if got := getData(t, h, route, new(any)).Get("Server-Timing"); got != "" {
			t.Errorf("cached relative %s: %s", route, got)
		}
	}
}

func TestTaskExportAndEmptyBreakdown(t *testing.T) {
	st, h := analysisFixture(t)
	addRelation(t, st, "root", "", "")
	addRelation(t, st, "agent", "root", "")
	addMetric(t, st, "1", "root", "gpt-6.1-terra", "fast", 1, 25000, 2000)
	addMetric(t, st, "2", "agent", "gpt-6.1-terra", "fast", 1, 12345, 2003)
	addMetric(t, st, "3", "outside", "gpt-6.1-terra", "fast", 1, 20745, 3001)
	var exported []model.UsageEvent
	getData(t, h, "export?task=agent", &exported)
	if len(exported) != 2 {
		t.Fatalf("root scope leaked %v", exported)
	}
	for _, e := range exported {
		if e.SessionID == "outside" {
			t.Fatal("unrelated root leaked")
		}
	}
	var groups struct {
		Total int64                 `json:"total_tokens"`
		Items []model.BreakdownItem `json:"items"`
	}
	getData(t, h, "breakdown?empty=project&dimension=project", &groups)
	if groups.Total != 58090 || len(groups.Items) != 1 || groups.Items[0].Key != "" {
		t.Fatalf("empty group %+v", groups)
	}
	var a analysisReport
	getData(t, h, "analytics", &a)
	var cost pricing.Report
	getData(t, h, "cost-estimate?cost_basis=codex_fast_weighted&fill_days=0", &cost)
	if !reflect.DeepEqual(a.Summary.Estimate, cost.Summary) {
		t.Fatalf("fast aggregate %#v raw %#v", cost.Summary, a.Summary.Estimate)
	}
}

func TestWholeTurnAcrossTimelinePages(t *testing.T) {
	st, h := analysisFixture(t)
	addRelation(t, st, "p", "", "")
	addRelation(t, st, "a", "p", "")
	at := time.Date(2026, 7, 1, 12, 0, 0, 0, time.UTC)
	for i := 0; i < 34; i++ {
		sid := "p"
		if i == 0 {
			sid = "a"
		}
		if _, err := st.InsertEvent(context.Background(), model.UsageEvent{
			ID: fmt.Sprint(i), SessionID: sid, TurnID: "shared", Timestamp: at.Add(time.Second * time.Duration(i)), ObservedAt: at,
			Usage: model.TokenUsage{Input: 1000, Total: 1000}, Model: "gpt-6.3-astra", Provenance: model.ProvenanceSessionJSONL, Confidence: model.ConfidenceExact}, "file"); err != nil {
			t.Fatal(err)
		}
	}
	var a analysisReport
	getData(t, h, "analytics?task=p&events_offset=30", &a)
	if len(a.Timeline) != 4 || a.Timeline[0].Turn == nil || a.Timeline[0].Turn.Usage.Total != 33000 || a.Timeline[3].Turn.Usage.Total != 1000 || a.Timeline[0].Turn.Estimate.USD != "0.264000000" {
		t.Fatalf("cross-session or partial turn %+v", a.Timeline)
	}
}
