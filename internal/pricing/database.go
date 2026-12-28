package pricing

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"regexp"
	"strings"
	"time"
)

// Keep catalog.json as the sole editable source for the Go server, offline
// demo, and documentation. Dates identify local catalog revisions. Historical
// usage is valued consistently at today's rates, never as an invoice.
//
//go:embed catalog.json
var catalogJSON string

var modelID = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]*$`)

var (
	book            = mustLoadCatalog()
	CatalogAsOf     = book.AsOf
	FastRulesAsOf   = book.FastRulesAsOf
	FastRulesSource = book.FastRulesSource
)

type priceBook struct {
	SchemaVersion   int            `json:"schema_version"`
	AsOf            string         `json:"as_of"`
	FastRulesAsOf   string         `json:"fast_rules_as_of"`
	FastRulesSource string         `json:"fast_rules_source"`
	Catalog         []CatalogEntry `json:"catalog"`
	byName          map[string]*compiledRate
	snapshots       map[string]*compiledRate
}

type compiledRate struct {
	entry *CatalogEntry
	base  ResolvedRate
	long  ResolvedRate
}

func mustLoadCatalog() *priceBook {
	b, err := loadCatalog(catalogJSON)
	if err != nil {
		panic(fmt.Sprintf("invalid embedded pricing catalog: %v", err))
	}
	return b
}

func validDate(value string) bool {
	_, err := time.Parse(time.DateOnly, value)
	return err == nil
}

func loadCatalog(data string) (*priceBook, error) {
	var b priceBook
	decoder := json.NewDecoder(strings.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&b); err != nil {
		return nil, err
	}
	if decoder.Decode(new(any)) != io.EOF {
		return nil, fmt.Errorf("trailing data")
	}
	if b.SchemaVersion != 1 || !validDate(b.AsOf) || !validDate(b.FastRulesAsOf) ||
		!strings.HasPrefix(b.FastRulesSource, "https://learn.chatgpt.com/") || len(b.Catalog) == 0 {
		return nil, fmt.Errorf("invalid catalog metadata")
	}
	b.byName = make(map[string]*compiledRate, len(b.Catalog))
	b.snapshots = make(map[string]*compiledRate, len(b.Catalog))
	for i := range b.Catalog {
		e := &b.Catalog[i]
		if !validDate(e.EffectiveFrom) || e.EffectiveFrom > b.AsOf || strings.TrimSpace(e.DisplayName) == "" {
			return nil, fmt.Errorf("%s: invalid date or display name", e.Model)
		}
		for _, m := range []float64{e.FastMultiplier, e.UltrafastMultiplier} {
			if m != 0 && (m < 1 || m > 100 || math.Trunc(m*2) != m*2) {
				return nil, fmt.Errorf("%s: invalid speed multiplier", e.Model)
			}
		}
		base, err := resolvedFromEntry(e.Model, *e)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", e.Model, err)
		}
		if e.Model == "codex-auto-review" {
			if !base.zero() || e.Source != "" || len(e.Aliases)+len(e.SnapshotPatterns) > 0 || e.LongContext != nil {
				return nil, fmt.Errorf("local zero-rate policy must be exact")
			}
		} else if e.Source != "https://developers.openai.com/api/docs/models/"+e.Model || base.zero() {
			return nil, fmt.Errorf("%s: invalid published model price or source", e.Model)
		}
		item := &compiledRate{entry: e, base: base}
		if long := e.LongContext; long != nil {
			if long.AboveInputTokens <= 0 || long.CacheWriteInputUSDPerMillion == "" {
				return nil, fmt.Errorf("%s: incomplete long-context rule", e.Model)
			}
			item.long, err = resolvedFromEntry(e.Model, CatalogEntry{Model: e.Model, Source: e.Source,
				InputUSDPerMillion: long.InputUSDPerMillion, CachedInputUSDPerMillion: long.CachedInputUSDPerMillion,
				CacheWriteInputUSDPerMillion: long.CacheWriteInputUSDPerMillion, OutputUSDPerMillion: long.OutputUSDPerMillion})
			if err != nil || item.long.zero() {
				return nil, fmt.Errorf("%s: invalid long-context rate", e.Model)
			}
		}
		for _, name := range append([]string{e.Model}, e.Aliases...) {
			if !modelID.MatchString(name) || b.byName[name] != nil {
				return nil, fmt.Errorf("%s: invalid or duplicate model ID %q", e.Model, name)
			}
			b.byName[name] = item
		}
		for _, pattern := range e.SnapshotPatterns {
			name, ok := strings.CutSuffix(pattern, "-YYYY-MM-DD")
			if !ok || b.byName[name] != item || b.snapshots[name] != nil {
				return nil, fmt.Errorf("%s: invalid or duplicate snapshot pattern %q", e.Model, pattern)
			}
			b.snapshots[name] = item
		}
	}
	return &b, nil
}

func (b *priceBook) lookup(name string) *compiledRate {
	if item := b.byName[name]; item != nil {
		return item
	}
	n := len(name) - len("-2006-01-02")
	if n <= 0 || name[n] != '-' {
		return nil
	}
	item := b.snapshots[name[:n]]
	if item == nil || !validDate(name[n+1:]) {
		return nil
	}
	return item
}
