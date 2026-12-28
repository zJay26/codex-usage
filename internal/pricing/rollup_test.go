package pricing

import (
	"math"
	"reflect"
	"testing"

	"github.com/zJay26/codex-usage/internal/model"
)

func TestRollupMatchesDirectPricing(t *testing.T) {
	base, err := NewBuilderForBasis(map[string]Override{"alias": {AliasOf: "gpt-6-luna"}}, FastWeightedBasis)
	if err != nil {
		t.Fatal(err)
	}
	direct := base.EmptySummary()
	parent, child, leaf := base.EmptySummary(), base.EmptySummary(), base.EmptySummary()
	even, odd := base.EmptySummary(), base.EmptySummary()
	for i, tc := range []struct {
		model, tier string
		dst         *Builder
	}{
		{"alias", "fast", parent},
		{"gpt-6.2-sol", "ultrafast", child},
		{"gpt-6.3-astra", "ultrafast", leaf}, // missing multiplier
		{"alias", "fast", leaf},
		{"unrecognized", "other", leaf},
		{"unrecognized", "other", parent},
		{"gpt-5.4", "default", child}, // missing cache write
		{"codex-auto-review", "fast", leaf},
	} {
		e := model.UsageEvent{Model: tc.model, ServiceMode: model.ModeFromTier(tc.tier, "test"), Usage: model.TokenUsage{Input: 3, CacheWriteInput: 1, CachedInput: 1, Output: 2, Total: 5}}
		if err := direct.Add(e); err != nil {
			t.Fatal(err)
		}
		if err := base.Distribute(e, base, tc.dst, []*Builder{even, odd}[i%2]); err != nil {
			t.Fatal(err)
		}
	}
	leafSnapshot := leaf.Summary()
	for _, pair := range [][2]*Builder{{child, leaf}, {parent, child}, {even, odd}} {
		if err := pair[0].MergeSummary(pair[1]); err != nil {
			t.Fatal(err)
		}
	}
	if !reflect.DeepEqual(leaf.Summary(), leafSnapshot) {
		t.Fatal("merged subtree mutated its source")
	}
	expected := direct.Report()
	if len(expected.Models) == 0 || expected.Modes.Ultrafast.Total != 10 || expected.Modes.Unknown.Total != 10 {
		t.Fatal("missing fixture coverage")
	}
	for _, candidate := range []*Builder{parent, base, even} {
		got := candidate.Report()
		if !reflect.DeepEqual(got.Summary, expected.Summary) || got.Modes != expected.Modes || candidate.summary.usage != direct.summary.usage {
			t.Fatalf("mixed subtree disagrees with direct estimate\ngot=%+v\nwant=%+v", got, expected)
		}
	}
}

func TestRollupRejectsConflictAndOverflow(t *testing.T) {
	base, _ := NewBuilder(nil)
	fast, _ := NewBuilderForBasis(nil, FastWeightedBasis)
	custom, _ := NewBuilder(map[string]Override{"alias": {AliasOf: "gpt-6.1-terra"}})
	independent, _ := NewBuilder(nil)
	if err := base.MergeSummary(independent); err != nil {
		t.Fatal(err)
	}
	for _, invalid := range []*Builder{nil, base, fast, custom} {
		if err := base.MergeSummary(invalid); err == nil {
			t.Fatal("accepted an invalid merge")
		}
		if err := base.Distribute(exactRequest(), base, invalid); err == nil || base.Summary().PricedTokens != 0 {
			t.Fatal("invalid destination changed the summary")
		}
	}
	if err := base.AddToSummary(exactRequest()); err != nil {
		t.Fatal(err)
	}
	old := base.Report()
	for _, child := range []aggregate{
		{usage: model.TokenUsage{Input: math.MaxInt64}},
		{totalNano: math.MaxInt64},
		{totalTokens: math.MaxInt64},
	} {
		other := base.EmptySummary()
		other.summary = child
		if err := base.MergeSummary(other); err == nil || !reflect.DeepEqual(base.Report(), old) {
			t.Fatal("overflow modified the parent")
		}
	}
}
