package pricing

import (
	"fmt"
	"strconv"
	"strings"
)

const (
	Currency = "USD"
	Basis    = "current_standard_api_text_token_prices"
)

type Override struct {
	AliasOf                      string `json:"alias_of,omitempty"`
	InputUSDPerMillion           string `json:"input_usd_per_million,omitempty"`
	CachedInputUSDPerMillion     string `json:"cached_input_usd_per_million,omitempty"`
	CacheWriteInputUSDPerMillion string `json:"cache_write_input_usd_per_million,omitempty"`
	OutputUSDPerMillion          string `json:"output_usd_per_million,omitempty"`
}

type LongContextRate struct {
	AboveInputTokens             int64  `json:"above_input_tokens"`
	InputUSDPerMillion           string `json:"input_usd_per_million"`
	CachedInputUSDPerMillion     string `json:"cached_input_usd_per_million"`
	CacheWriteInputUSDPerMillion string `json:"cache_write_input_usd_per_million"`
	OutputUSDPerMillion          string `json:"output_usd_per_million"`
}

type CatalogEntry struct {
	EffectiveFrom                string           `json:"effective_from"`
	FastMultiplier               float64          `json:"fast_multiplier,omitempty"`
	UltrafastMultiplier          float64          `json:"ultrafast_multiplier,omitempty"`
	LongContext                  *LongContextRate `json:"long_context,omitempty"`
	Model                        string           `json:"model"`
	DisplayName                  string           `json:"display_name"`
	Aliases                      []string         `json:"aliases,omitempty"`
	SnapshotPatterns             []string         `json:"snapshot_patterns,omitempty"`
	InputUSDPerMillion           string           `json:"input_usd_per_million"`
	CachedInputUSDPerMillion     string           `json:"cached_input_usd_per_million"`
	CacheWriteInputUSDPerMillion string           `json:"cache_write_input_usd_per_million,omitempty"`
	OutputUSDPerMillion          string           `json:"output_usd_per_million"`
	Source                       string           `json:"source"`
}

type ResolvedRate struct {
	RequestedModel         string
	CanonicalModel         string
	Source                 string
	Custom                 bool
	InputNanoPerToken      int64
	CachedNanoPerToken     int64
	CacheWriteNanoPerToken *int64
	OutputNanoPerToken     int64
}

func Catalog() []CatalogEntry {
	out := make([]CatalogEntry, len(book.Catalog))
	copy(out, book.Catalog)
	for i := range out {
		if out[i].LongContext != nil {
			long := *out[i].LongContext
			out[i].LongContext = &long
		}
		out[i].Aliases = append([]string(nil), out[i].Aliases...)
		out[i].SnapshotPatterns = append([]string(nil), out[i].SnapshotPatterns...)
	}
	return out
}

func NormalizeOverrides(input map[string]Override) (map[string]Override, error) {
	if len(input) == 0 {
		return nil, nil
	}
	out := make(map[string]Override, len(input))
	for rawModel, raw := range input {
		model := strings.ToLower(strings.TrimSpace(rawModel))
		if model == "" || len(model) > 200 || strings.ContainsAny(model, "\x00\r\n") {
			return nil, fmt.Errorf("无效定价覆写模型 %q", rawModel)
		}
		if _, exists := out[model]; exists {
			return nil, fmt.Errorf("重复定价覆写模型 %q", model)
		}
		raw.AliasOf = strings.ToLower(strings.TrimSpace(raw.AliasOf))
		raw.InputUSDPerMillion = strings.TrimSpace(raw.InputUSDPerMillion)
		raw.CachedInputUSDPerMillion = strings.TrimSpace(raw.CachedInputUSDPerMillion)
		raw.CacheWriteInputUSDPerMillion = strings.TrimSpace(raw.CacheWriteInputUSDPerMillion)
		raw.OutputUSDPerMillion = strings.TrimSpace(raw.OutputUSDPerMillion)
		if _, ok := resolveBuiltIn(model); ok && model != "codex-auto-review" {
			return nil, fmt.Errorf("内置官方模型 %q 不能被本机覆写", model)
		}
		if raw.AliasOf != "" {
			if raw.InputUSDPerMillion != "" || raw.CachedInputUSDPerMillion != "" ||
				raw.CacheWriteInputUSDPerMillion != "" || raw.OutputUSDPerMillion != "" {
				return nil, fmt.Errorf("模型 %q 的 alias_of 与自定义单价不能同时设置", model)
			}
			entry, ok := resolveBuiltIn(raw.AliasOf)
			if !ok {
				return nil, fmt.Errorf("模型 %q 的 alias_of 必须指向内置公开模型", model)
			}
			raw.AliasOf = entry.Model
		} else {
			if raw.InputUSDPerMillion == "" || raw.CachedInputUSDPerMillion == "" ||
				raw.CacheWriteInputUSDPerMillion == "" || raw.OutputUSDPerMillion == "" {
				return nil, fmt.Errorf("模型 %q 必须填写 input、cached input、cache write 和 output 单价", model)
			}
			for label, value := range map[string]string{
				"input": raw.InputUSDPerMillion, "cached input": raw.CachedInputUSDPerMillion,
				"cache write": raw.CacheWriteInputUSDPerMillion, "output": raw.OutputUSDPerMillion,
			} {
				if _, err := parseUSDPerMillion(value); err != nil {
					return nil, fmt.Errorf("模型 %q 的 %s 单价: %w", model, label, err)
				}
			}
		}
		out[model] = raw
	}
	return out, nil
}

// Resolve returns an independent copy, including the optional cache-write rate.
func Resolve(model string, overrides map[string]Override) (ResolvedRate, bool, error) {
	rate, found, err := resolve(model, overrides)
	if rate.CacheWriteNanoPerToken != nil {
		write := *rate.CacheWriteNanoPerToken
		rate.CacheWriteNanoPerToken = &write
	}
	return rate, found, err
}

// resolve uses immutable, precompiled prices on the ingestion and query hot paths.
func resolve(model string, overrides map[string]Override) (ResolvedRate, bool, error) {
	requested := strings.ToLower(strings.TrimSpace(model))
	name := requested
	override, custom := overrides[requested]
	if custom {
		if override.AliasOf == "" {
			rate, err := resolvedFromOverride(requested, override)
			return rate, true, err
		}
		name = strings.ToLower(strings.TrimSpace(override.AliasOf))
	}
	item := book.lookup(name)
	if item == nil {
		if custom {
			return ResolvedRate{}, false, fmt.Errorf("alias_of %q 不再存在", override.AliasOf)
		}
		return ResolvedRate{}, false, nil
	}
	rate := item.base
	rate.RequestedModel = requested
	rate.Custom = custom
	return rate, true, nil
}

func resolveBuiltIn(model string) (CatalogEntry, bool) {
	item := book.lookup(strings.ToLower(strings.TrimSpace(model)))
	if item == nil {
		return CatalogEntry{}, false
	}
	return *item.entry, true
}

func resolvedFromEntry(requested string, entry CatalogEntry) (ResolvedRate, error) {
	input, err := parseUSDPerMillion(entry.InputUSDPerMillion)
	if err != nil {
		return ResolvedRate{}, err
	}
	cached, err := parseUSDPerMillion(entry.CachedInputUSDPerMillion)
	if err != nil {
		return ResolvedRate{}, err
	}
	output, err := parseUSDPerMillion(entry.OutputUSDPerMillion)
	if err != nil {
		return ResolvedRate{}, err
	}
	var cacheWrite *int64
	if entry.CacheWriteInputUSDPerMillion != "" {
		value, parseErr := parseUSDPerMillion(entry.CacheWriteInputUSDPerMillion)
		if parseErr != nil {
			return ResolvedRate{}, parseErr
		}
		cacheWrite = &value
	}
	rate := ResolvedRate{
		RequestedModel: requested, CanonicalModel: entry.Model, Source: entry.Source,
		InputNanoPerToken: input, CachedNanoPerToken: cached,
		CacheWriteNanoPerToken: cacheWrite, OutputNanoPerToken: output,
	}
	return rate, nil
}

func resolvedFromOverride(model string, override Override) (ResolvedRate, error) {
	rate, err := resolvedFromEntry(model, CatalogEntry{
		Model: model, Source: "local_override", InputUSDPerMillion: override.InputUSDPerMillion,
		CachedInputUSDPerMillion: override.CachedInputUSDPerMillion, CacheWriteInputUSDPerMillion: override.CacheWriteInputUSDPerMillion,
		OutputUSDPerMillion: override.OutputUSDPerMillion,
	})
	rate.Custom = true
	return rate, err
}

// parseUSDPerMillion converts a USD/1M-token decimal with at most three
// fractional digits to nano-USD/token. For example, 0.075 becomes 75.
func parseUSDPerMillion(value string) (int64, error) {
	value = strings.TrimSpace(value)
	if value == "" || strings.HasPrefix(value, "+") || strings.HasPrefix(value, "-") || strings.ContainsAny(value, "eE") {
		return 0, fmt.Errorf("必须是非负十进制字符串")
	}
	parts := strings.Split(value, ".")
	if len(parts) > 2 || parts[0] == "" {
		return 0, fmt.Errorf("必须是非负十进制字符串")
	}
	whole, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil || whole > 1_000_000 {
		return 0, fmt.Errorf("数值超出范围")
	}
	fraction := ""
	if len(parts) == 2 {
		fraction = parts[1]
		if fraction == "" || len(fraction) > 3 {
			return 0, fmt.Errorf("最多保留三位小数")
		}
		for _, char := range fraction {
			if char < '0' || char > '9' {
				return 0, fmt.Errorf("必须是非负十进制字符串")
			}
		}
	}
	fraction += strings.Repeat("0", 3-len(fraction))
	frac := int64(0)
	if fraction != "" {
		frac, _ = strconv.ParseInt(fraction, 10, 64)
	}
	return whole*1000 + frac, nil
}
