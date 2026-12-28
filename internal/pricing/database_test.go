package pricing

import (
	"math"
	"strings"
	"testing"

	"github.com/zJay26/codex-usage/internal/model"
)

func TestCatalogValidation(t *testing.T) {
	for _, tc := range []struct{ name, old, new string }{
		{"schema", `"schema_version": 1`, `"schema_version": 2`},
		{"unknown field", `"schema_version"`, `"schema": 1, "schema_version"`},
		{"invalid date", `"effective_from": "2026-10-07"`, `"effective_from": "2026-02-29"`},
		{"future rate", `"effective_from": "2026-10-07"`, `"effective_from": "2099-01-01"`},
		{"aliased local policy", `"model": "codex-auto-review"`, `"aliases": ["review"],"model": "codex-auto-review"`},
		{"duplicate name", `"aliases": [`, `"aliases": ["gpt-6.3-astra",`},
		{"unrelated snapshot", `"gpt-6.3-astra-YYYY-MM-DD"`, `"gpt-6.2-sol-YYYY-MM-DD"`},
		{"factor precision", `"fast_multiplier": 2,`, `"fast_multiplier": 2.05,`},
		{"negative", `"input_usd_per_million": "8.00"`, `"input_usd_per_million": "-1"`},
		{"long threshold", `"above_input_tokens": 272000`, `"above_input_tokens": 0`},
		{"long rate", `"input_usd_per_million": "16.00"`, `"input_usd_per_million": "0.0001"`},
		{"source", `https://developers.openai.com/api/docs/models/gpt-6.3-astra`, `invalid`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw := strings.Replace(catalogJSON, tc.old, tc.new, 1)
			if raw == catalogJSON {
				t.Fatal("fixture pattern missing")
			}
			if _, err := loadCatalog(raw); err == nil {
				t.Fatal("invalid catalog accepted")
			}
		})
	}
	if _, err := loadCatalog(catalogJSON + "{}"); err == nil {
		t.Fatal("accepted trailing data")
	}
}

func TestCatalogCopiesAreIndependent(t *testing.T) {
	for _, e := range Catalog() {
		if len(e.Aliases) > 0 {
			e.Aliases[0] = "mutated"
		}
		if len(e.SnapshotPatterns) > 0 {
			e.SnapshotPatterns[0] = "mutated"
		}
		if e.LongContext != nil {
			e.LongContext.AboveInputTokens = 1
		}
	}
	one, _, _ := Resolve("gpt-6.1-terra", nil)
	if one.CacheWriteNanoPerToken == nil {
		t.Fatal("missing write rate")
	}
	*one.CacheWriteNanoPerToken = 1
	two, _, _ := Resolve("gpt-6.1-terra", nil)
	if *two.CacheWriteNanoPerToken != 1250 {
		t.Fatal("caller changed compiled rate")
	}
	for _, e := range Catalog() {
		if len(e.Aliases) > 0 && e.Aliases[0] == "mutated" || len(e.SnapshotPatterns) > 0 && e.SnapshotPatterns[0] == "mutated" || e.LongContext != nil && e.LongContext.AboveInputTokens == 1 {
			t.Fatalf("mutable catalog %+v", e)
		}
	}
}

func TestTerraSpeedAndSnapshot(t *testing.T) {
	for _, name := range []string{"gpt-6.1-terra", " GPT-6.1-TERRA-2026-12-29 ", "private"} {
		overrides := map[string]Override{"private": {AliasOf: "gpt-6.1-terra"}}
		b, err := NewBuilderForBasis(overrides, FastWeightedBasis)
		if err != nil {
			t.Fatal(err)
		}
		e := model.UsageEvent{Model: name, Usage: model.TokenUsage{Input: 1000, CachedInput: 200, CacheWriteInput: 100, Output: 100, Total: 1100}, ServiceMode: model.ModeFromTier("fast", "test")}
		if err := b.Add(e); err != nil {
			t.Fatal(err)
		}
		got := b.Summary()
		if got.StandardBaseUSD != "0.001335000" || got.USD != "0.003337500" || got.CoverageRatio != 1 {
			t.Fatalf("%s: %+v", name, got)
		}
		e.ServiceMode = model.ModeFromTier("ultrafast", "test")
		if err := b.Add(e); err != nil {
			t.Fatal(err)
		}
		got = b.Summary()
		if got.UnpricedTokens != 1100 || got.PricedTokens != 1100 || got.CoverageRatio != .5 || len(got.Reasons) != 1 || got.Reasons[0].Kind != "ultrafast_multiplier_missing" {
			t.Fatalf("%s: %+v", name, got)
		}
	}
	for _, name := range []string{"gpt-6.1-terra-preview", "gpt-6.1-terra-2026-02-29", "gpt-6.1-terra-26-12-10"} {
		if _, ok, _ := Resolve(name, nil); ok {
			t.Fatalf("guessed price for %q", name)
		}
	}
}

func exactRequest() model.UsageEvent {
	return model.UsageEvent{ID: "jsonl-response:" + strings.Repeat("a", 64), SessionID: "s", TurnID: "t", Model: "gpt-6.3-astra",
		Confidence: model.ConfidenceExact, Provenance: model.ProvenanceSessionJSONL, ServiceMode: model.ModeFromTier("fast", "test"),
		Usage: model.TokenUsage{Input: 300000, Output: 10000, Total: 310000}}
}

func TestRequestEstimateBoundaries(t *testing.T) {
	overrides := map[string]Override{"local": {AliasOf: "gpt-6.3-astra"}}
	for _, tc := range []struct {
		model                string
		input, cached, write int64
		want                 string
	}{
		{"gpt-6.3-astra", 272000, 0, 0, "2.576000000"},
		{"gpt-6.3-astra", 272001, 0, 0, "4.952016000"},
		{"local", 300000, 0, 0, "5.400000000"},
		{"gpt-6.3-astra-2026-12-10", 300000, 200000, 50000, "2.560000000"},
		{"gpt-6.1-terra", 300000, 0, 0, "0.675000000"},
		{"gpt-6-luna", 300000, 0, 0, "0.067500000"},
	} {
		e := exactRequest()
		e.Model = tc.model
		e.Usage.Input = tc.input
		e.Usage.CachedInput = tc.cached
		e.Usage.CacheWriteInput = tc.write
		e.Usage.Total = e.Usage.Input + e.Usage.Output
		got, ok, err := RequestEstimate(e, overrides)
		if err != nil || !ok || got.USD != tc.want || got.USD != got.StandardBaseUSD || got.PricedTokens != e.Usage.Total || got.CoverageRatio != 1 {
			t.Fatalf("%+v: %+v ok=%t err=%v", tc, got, ok, err)
		}
	}
	// Dashboards and exports stay comparable with older data and never start
	// charging daily or per-model totals as though they were one request.
	b, _ := NewBuilder(nil)
	if err := b.Add(exactRequest()); err != nil {
		t.Fatal(err)
	}
	if got := b.Summary().USD; got != "2.800000000" {
		t.Fatalf("baseline changed: %s", got)
	}
}

func TestRequestEstimateRejectsMissingEvidence(t *testing.T) {
	for name, change := range map[string]func(*model.UsageEvent){
		"legacy":        func(e *model.UsageEvent) { e.ID = "jsonl-token:1234" },
		"truncated id":  func(e *model.UsageEvent) { e.ID = "jsonl-response:" },
		"no session":    func(e *model.UsageEvent) { e.SessionID = "" },
		"no turn":       func(e *model.UsageEvent) { e.TurnID = "" },
		"gap":           func(e *model.UsageEvent) { e.Confidence = model.ConfidenceGapFallback },
		"no provenance": func(e *model.UsageEvent) { e.Provenance = "" },
		"unknown":       func(e *model.UsageEvent) { e.Model = "internal" },
		"no tier":       func(e *model.UsageEvent) { e.Model = "gpt-5.4-mini" },
		"zero":          func(e *model.UsageEvent) { e.Usage = model.TokenUsage{} },
		"total only":    func(e *model.UsageEvent) { e.Usage = model.TokenUsage{Total: 310000} },
		"bad split":     func(e *model.UsageEvent) { e.Usage.CachedInput = 300001 },
		"custom rate":   func(e *model.UsageEvent) { e.Model = "custom" },
	} {
		e := exactRequest()
		change(&e)
		overrides := map[string]Override{"custom": {InputUSDPerMillion: "1", CachedInputUSDPerMillion: "0.1", CacheWriteInputUSDPerMillion: "1.25", OutputUSDPerMillion: "4"}}
		if got, ok, err := RequestEstimate(e, overrides); ok || err != nil || got.USD != "" {
			t.Fatalf("%s: %+v %t %v", name, got, ok, err)
		}
	}
	e := exactRequest()
	e.Usage = model.TokenUsage{Input: math.MaxInt64, Total: math.MaxInt64}
	if _, ok, err := RequestEstimate(e, nil); ok || err == nil {
		t.Fatal("overflow not reported")
	}
}
