package pricing

import (
	"fmt"
	"maps"

	"github.com/zJay26/codex-usage/internal/model"
)

// EmptySummary shares only immutable pricing configuration. Like AddToSummary,
// Distribute and MergeSummary affect totals and modes, never the daily/model
// breakdowns. A caller may still start collecting breakdowns with Add.
func (b *Builder) EmptySummary() *Builder {
	return &Builder{location: b.location, pricePolicy: b.pricePolicy}
}

func (b *Builder) compatible(other *Builder) bool {
	return other != nil && other.pricePolicy != nil && (b.pricePolicy == other.pricePolicy ||
		b.basis == other.basis && maps.Equal(b.overrides, other.overrides))
}

// Distribute prices each event once. Fractional premiums are rounded before
// distribution, so the same event contributes exactly the same amount in each
// dimension. As with Add, discard the report on numeric overflow.
func (b *Builder) Distribute(event model.UsageEvent, destinations ...*Builder) error {
	for i, dst := range destinations {
		if !b.compatible(dst) {
			return fmt.Errorf("incompatible destination pricing")
		}
		for _, prev := range destinations[:i] {
			if dst == prev {
				return fmt.Errorf("duplicate pricing destination")
			}
		}
	}
	value, err := evaluateWithBasis(event, b.overrides, b.basis)
	if err != nil {
		return err
	}
	for _, dst := range destinations {
		if err := dst.summary.add(value); err != nil {
			return err
		}
	}
	return nil
}

// MergeSummary combines disjoint subtrees without parsing display strings,
// rounding or applying speed multipliers to already weighted amounts.
func (b *Builder) MergeSummary(other *Builder) error {
	if b == other || !b.compatible(other) {
		return fmt.Errorf("expected disjoint summaries with matching pricing")
	}
	next, child := b.summary, &other.summary
	for _, pair := range []struct {
		dst *model.TokenUsage
		src model.TokenUsage
	}{
		{&next.usage, child.usage},
		{&next.modes.Regular, child.modes.Regular},
		{&next.modes.Fast, child.modes.Fast},
		{&next.modes.Ultrafast, child.modes.Ultrafast},
		{&next.modes.Unknown, child.modes.Unknown},
	} {
		sum, err := addUsage(*pair.dst, pair.src)
		if err != nil {
			return err
		}
		*pair.dst = sum
	}
	for _, pair := range []struct {
		dst *int64
		src int64
	}{
		{&next.regularModeNano, child.regularModeNano}, {&next.fastModeNano, child.fastModeNano},
		{&next.ultrafastModeNano, child.ultrafastModeNano}, {&next.baseNano, child.baseNano},
		{&next.surchargeNano, child.surchargeNano}, {&next.regularNano, child.regularNano},
		{&next.cachedNano, child.cachedNano}, {&next.cacheWriteNano, child.cacheWriteNano},
		{&next.outputNano, child.outputNano}, {&next.totalNano, child.totalNano},
		{&next.pricedTokens, child.pricedTokens}, {&next.unpricedTokens, child.unpricedTokens},
		{&next.totalTokens, child.totalTokens},
	} {
		sum, err := checkedAdd(*pair.dst, pair.src)
		if err != nil {
			return err
		}
		*pair.dst = sum
	}
	// Both builders contain non-negative reason counts bounded by the
	// unpriced token totals, whose sum has just been checked for overflow.
	if len(child.reasons) > 0 && next.reasons == nil {
		next.reasons = make(map[string]UnpricedReason, len(child.reasons))
	}
	for key, r := range child.reasons {
		r.Tokens += next.reasons[key].Tokens
		next.reasons[key] = r
	}
	b.summary = next
	return nil
}
