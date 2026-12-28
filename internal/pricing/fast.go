package pricing

import (
	"fmt"
	"strings"
	"time"

	"github.com/zJay26/codex-usage/internal/model"
)

const FastWeightedBasis = "codex_fast_weighted"

func ValidBasis(basis string) bool {
	return basis == "" || basis == Basis || basis == FastWeightedBasis
}

func NewBuilderForBasis(overrides map[string]Override, basis string, locations ...*time.Location) (*Builder, error) {
	if !ValidBasis(basis) {
		return nil, fmt.Errorf("不支持的计价口径 %q", basis)
	}
	b, err := NewBuilder(overrides)
	if err != nil {
		return nil, err
	}
	if len(locations) > 0 {
		b.location = locations[0]
	}
	if basis != "" {
		b.basis = basis
	}
	return b, nil
}

// Factors are stored as exact half steps in the catalog. Monetary arithmetic
// only uses the reduced integer fraction, including for 2.5x.
func FastMultiplier(modelID string) (int64, int64, bool) {
	return speedMultiplier(strings.ToLower(strings.TrimSpace(modelID)), model.ModeFast)
}

func speedMultiplier(name, mode string) (int64, int64, bool) {
	item := book.lookup(name)
	if item == nil {
		return 0, 0, false
	}
	factor := item.entry.FastMultiplier
	if mode == model.ModeUltrafast {
		factor = item.entry.UltrafastMultiplier
	}
	if factor == 0 {
		return 0, 0, false
	}
	twice := int64(2 * factor)
	if twice%2 == 0 {
		return twice / 2, 1, true
	}
	return twice, 2, true
}

func (rate ResolvedRate) zero() bool {
	return rate.InputNanoPerToken == 0 && rate.CachedNanoPerToken == 0 &&
		rate.CacheWriteNanoPerToken != nil && *rate.CacheWriteNanoPerToken == 0 && rate.OutputNanoPerToken == 0
}

func evaluateWithBasis(event model.UsageEvent, overrides map[string]Override, basis string) (evaluatedEvent, error) {
	rate, found, err := resolve(event.Model, overrides)
	if err != nil {
		return evaluatedEvent{}, err
	}
	return evaluateResolved(event, rate, found, basis)
}

func evaluateResolved(event model.UsageEvent, rate ResolvedRate, found bool, basis string) (evaluatedEvent, error) {
	out, err := evaluateAtRate(event, rate, found)
	if err != nil {
		return out, err
	}
	out.mode = event.ServiceMode.Normalized().ServiceMode
	for _, n := range []int64{out.regularNano, out.cachedNano, out.cacheWriteNano, out.outputNano} {
		out.baseNano, err = checkedAdd(out.baseNano, n)
		if err != nil {
			return out, err
		}
	}
	if basis != FastWeightedBasis || (out.mode != model.ModeFast && out.mode != model.ModeUltrafast) || out.pricedTokens == 0 {
		return out, nil
	}
	// A resolved zero rate stays priced at zero even when no Fast multiplier
	// exists (including explicit zero-cost local overrides).
	if found && rate.zero() {
		return out, nil
	}
	n, d, ok := speedMultiplier(rate.CanonicalModel, out.mode)
	if !found || !ok {
		out.reasons = append(out.reasons, UnpricedReason{Kind: out.mode + "_multiplier_missing", Model: event.Model, Tokens: out.pricedTokens, Detail: "没有已确认的 ChatGPT Codex 加速额度倍率"})
		out.unpricedTokens += out.pricedTokens
		out.pricedTokens = 0
		out.regularNano, out.cachedNano, out.cacheWriteNano, out.outputNano = 0, 0, 0, 0
		return out, nil
	}
	for _, cost := range []*int64{&out.regularNano, &out.cachedNano, &out.cacheWriteNano, &out.outputNano} {
		before := *cost
		*cost, err = tokenCost(before, 1, n, d)
		if err != nil {
			return out, err
		}
		out.surchargeNano, err = checkedAdd(out.surchargeNano, *cost-before)
		if err != nil {
			return out, err
		}
	}
	return out, nil
}
