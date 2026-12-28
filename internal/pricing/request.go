package pricing

import (
	"regexp"

	"github.com/zJay26/codex-usage/internal/model"
)

var exactResponseID = regexp.MustCompile(`^jsonl-response:[0-9a-f]{64}$`)

// RequestEstimate returns a Standard API text estimate with request-level
// context pricing and a 30-minute cache-write assumption. The second return
// value is false when a bracket cannot be established. Never infer one from
// a daily sum, a legacy cumulative delta, or an event containing a gap.
func RequestEstimate(event model.UsageEvent, overrides map[string]Override) (Estimate, bool, error) {
	if event.Provenance != model.ProvenanceSessionJSONL || event.Confidence != model.ConfidenceExact ||
		!exactResponseID.MatchString(event.ID) || event.SessionID == "" || event.TurnID == "" || event.Usage.IsZero() {
		return Estimate{}, false, nil
	}
	rate, found, err := resolve(event.Model, overrides)
	if err != nil || !found || rate.Source == "local_override" {
		return Estimate{}, false, err
	}
	item := book.byName[rate.CanonicalModel]
	if item == nil || item.entry.LongContext == nil {
		return Estimate{}, false, nil
	}
	if event.Usage.Input > item.entry.LongContext.AboveInputTokens {
		rate = item.long
	}
	evaluated, err := evaluateResolved(event, rate, true, Basis)
	if err != nil || evaluated.unpricedTokens > 0 || evaluated.pricedTokens == 0 {
		return Estimate{}, false, err
	}
	var result aggregate
	if err := result.add(evaluated); err != nil {
		return Estimate{}, false, err
	}
	return result.estimate(), true, nil
}
