package pricing

import (
	"testing"

	"github.com/zJay26/codex-usage/internal/model"
)

// Mix canonical names, an actual snapshot ID and a local alias. Vary mode
// and model so the benchmark measures lookups rather than a single repeated row.
func BenchmarkPriceMix(b *testing.B) {
	builder, err := NewBuilderForBasis(map[string]Override{"private": {AliasOf: "gpt-6.1-sol"}}, FastWeightedBasis)
	if err != nil {
		b.Fatal(err)
	}
	events := []model.UsageEvent{
		{Model: "gpt-6.3-astra", ServiceMode: model.ModeFromTier("fast", "test")},
		{Model: "gpt-6.2-sol-2026-11-17", ServiceMode: model.ModeFromTier("ultrafast", "test")},
		{Model: "private", ServiceMode: model.ModeFromTier("fast", "test")},
		{Model: "gpt-5.6", ServiceMode: model.ModeFromTier("default", "test")},
	}
	for i := range events {
		events[i].Usage = model.TokenUsage{Input: 1000, CachedInput: 200, CacheWriteInput: 100, Output: 100, Total: 1100}
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := builder.AddToSummary(events[i%len(events)]); err != nil {
			b.Fatal(err)
		}
	}
	b.StopTimer()
	if s := builder.Summary(); s.PricedTokens != int64(b.N)*1100 || s.UnpricedTokens != 0 {
		b.Fatal(s)
	}
}
