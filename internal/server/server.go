package server

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/zJay26/codex-usage/internal/model"
	"github.com/zJay26/codex-usage/internal/pricing"
	"github.com/zJay26/codex-usage/internal/store"
	"github.com/zJay26/codex-usage/internal/updater"
	"github.com/zJay26/codex-usage/internal/usage"
	usageweb "github.com/zJay26/codex-usage/internal/web"
)

type Server struct {
	Store                *store.Store
	Scanner              *usage.Scanner
	Homes                func() ([]string, error)
	Address              string
	Port                 int
	Version              string
	Updates              *updater.Manager
	LoadPricingOverrides func() (map[string]pricing.Override, error)
	SavePricingOverrides func(map[string]pricing.Override) error

	dashboardCache       boundedCache[dashboardKey, []byte]
	scanMu               sync.Mutex
	pricingMu            sync.Mutex
	dimensionMu          sync.Mutex
	dimensionRevision    uint64
	dimensionCache       store.DimensionValues
	sessionRowsCache     boundedCache[sessionQueryKey, []store.SessionRow]
	sessionEstimateCache boundedCache[sessionEstimateCacheKey, []sessionEstimateResponseItem]
	scanning             atomic.Bool
}

func (s *Server) URL() string {
	host := s.Address
	if host == "" || host == "localhost" {
		host = "127.0.0.1"
	}
	return "http://" + net.JoinHostPort(host, strconv.Itoa(s.Port))
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "version": s.Version, "app": "codex-usage", "pid": os.Getpid()})
	})
	mux.HandleFunc("/api/v1/status", s.handleStatus)
	mux.HandleFunc("/api/v1/updates", s.handleUpdates)
	mux.HandleFunc("/api/v1/updates/", s.handleUpdates)
	mux.HandleFunc("/api/v1/summary", s.dashboard(false, (*Server).handleSummary))
	mux.HandleFunc("/api/v1/analytics", s.dashboard(true, (*Server).handleAnalytics))
	mux.HandleFunc("/api/v1/timeseries", s.dashboard(false, (*Server).handleTimeseries))
	mux.HandleFunc("/api/v1/breakdown", s.dashboard(false, (*Server).handleBreakdown))
	mux.HandleFunc("/api/v1/dimensions", s.handleDimensions)
	mux.HandleFunc("/api/v1/session-tree", s.dashboard(true, (*Server).handleSessionTree))
	mux.HandleFunc("/api/v1/sessions", s.handleSessions)
	mux.HandleFunc("/api/v1/session-estimates", s.handleSessionEstimates)
	mux.HandleFunc("/api/v1/warnings", s.handleWarnings)
	mux.HandleFunc("/api/v1/cost-estimate", s.dashboard(true, (*Server).handleCostEstimate))
	mux.HandleFunc("/api/v1/pricing", s.handlePricing)
	mux.HandleFunc("/api/v1/pricing/overrides", s.handlePricingOverrides)
	mux.HandleFunc("/api/v1/rescan", s.handleRescan)
	mux.HandleFunc("/api/v1/export", s.handleExport)
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) { http.NotFound(w, r) })
	mux.HandleFunc("/v1/", func(w http.ResponseWriter, r *http.Request) { http.NotFound(w, r) })
	mux.Handle("/", usageweb.Handler())

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		w.Header().Set("Content-Security-Policy",
			"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'")
		isLocalMutation := strings.HasPrefix(r.URL.Path, "/api/") && r.Method != http.MethodGet
		if isLocalMutation && !safeOrigin(r) {
			http.Error(w, "拒绝非本机来源", http.StatusForbidden)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func (s *Server) Listen() (net.Listener, error) {
	host := s.Address
	if host == "" || host == "localhost" {
		host = "127.0.0.1"
	}
	if host != "127.0.0.1" {
		return nil, fmt.Errorf("拒绝绑定非 loopback 地址 %q", host)
	}
	return net.Listen("tcp4", net.JoinHostPort(host, strconv.Itoa(s.Port)))
}

func (s *Server) Serve(ctx context.Context, listener net.Listener) error {
	httpServer := &http.Server{
		Handler:           s.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      2 * time.Minute,
		IdleTimeout:       2 * time.Minute,
		MaxHeaderBytes:    32 << 10,
	}
	errCh := make(chan error, 1)
	go func() {
		errCh <- httpServer.Serve(listener)
	}()
	select {
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = httpServer.Shutdown(shutdownCtx)
		return nil
	case err := <-errCh:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w, http.MethodGet)
		return
	}
	status, err := s.Store.Status(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	overrides, err := s.pricingOverrides()
	if err != nil {
		writeError(w, err)
		return
	}
	encoded, _ := json.Marshal(overrides)
	homes, _ := s.Homes()
	writeJSON(w, http.StatusOK, map[string]any{
		"version":          s.Version,
		"pricing_revision": fmt.Sprintf("%x", sha256.Sum256(encoded)),
		"url":              s.URL(),
		"scanning":         s.scanning.Load() || s.Scanner.Busy(),
		"last_attempt":     s.Scanner.LastAttempt(),
		"scan_progress":    s.Scanner.Progress(),
		"status":           status,
		"configured_homes": homes,
		"privacy": map[string]any{
			"loopback_only": true,
			"uploads":       false,
			"credentials":   false,
			"content":       false,
		},
	})
}

func (s *Server) handleSummary(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w, http.MethodGet)
		return
	}
	filter, err := parseFilterIn(r.URL.Query(), s.Store.Location())
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	value, err := s.Store.Summary(r.Context(), filter)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, value)
}

func (s *Server) handleTimeseries(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w, http.MethodGet)
		return
	}
	filter, err := parseFilterIn(r.URL.Query(), s.Store.Location())
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	bucket := r.URL.Query().Get("bucket")
	if bucket == "" {
		bucket = "day"
	}
	if bucket != "day" && bucket != "hour" {
		http.Error(w, "bucket 只能是 day 或 hour", http.StatusBadRequest)
		return
	}
	var window *hourWindow
	if bucket == "hour" && r.URL.Query().Get("date") != "" {
		value := makeHourWindow(r.URL.Query().Get("date"), s.Store.Location(), time.Now(), r.URL.Query().Get("complete_hours") == "1")
		window = &value
		filter.SinceDate, filter.UntilDate = "", ""
		if filter.Until.After(value.End) {
			filter.Until = value.End
		}
	}
	points, err := s.Store.Timeseries(r.Context(), filter, bucket)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"bucket": bucket, "points": points, "window": window, "time_zone": s.Store.Location().String()})
}

func (s *Server) handleBreakdown(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w, http.MethodGet)
		return
	}
	filter, err := parseFilterIn(r.URL.Query(), s.Store.Location())
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	dimension := r.URL.Query().Get("dimension")
	if dimension == "" {
		dimension = "model"
	}
	items, err := s.Store.Breakdown(r.Context(), filter, dimension, parseInt(r.URL.Query().Get("limit"), 25))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	var total, groups int64
	if len(items) > 0 {
		total, groups = items[0].TotalTokens, items[0].TotalGroups
	}
	writeJSON(w, http.StatusOK, map[string]any{"dimension": dimension, "items": items, "total_tokens": total, "total_groups": groups})
}

func (s *Server) handleDimensions(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w, http.MethodGet)
		return
	}
	revision, err := s.Store.DataRevision(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	s.dimensionMu.Lock()
	if s.dimensionRevision != revision {
		values, err := s.Store.Dimensions(r.Context())
		if err != nil {
			s.dimensionMu.Unlock()
			writeError(w, err)
			return
		}
		s.dimensionCache = values
		s.dimensionRevision = revision
	}
	values := s.dimensionCache
	s.dimensionMu.Unlock()
	writeJSON(w, http.StatusOK, values)
}

func (s *Server) handleWarnings(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w, http.MethodGet)
		return
	}
	items, err := s.Store.Warnings(r.Context(), parseInt(r.URL.Query().Get("limit"), 100))
	if err != nil {
		writeError(w, err)
		return
	}
	attempt := s.Scanner.LastAttempt()
	for i := range items {
		switch items[i].Kind {
		case "rollout_rewritten", "rollout_truncated", "rollout_zstd", "rollout_scan", "rollout_stat", "counter_scope_replay", "fork_replay_detected":
			if attempt.Blocked(items[i].Path) {
				items[i].FileState = "blocked"
			} else if attempt != nil && (!attempt.Failed || attempt.BlockedFiles > 0) {
				items[i].FileState = "history"
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleCostEstimate(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w, http.MethodGet)
		return
	}
	filter, err := parseFilterIn(r.URL.Query(), s.Store.Location())
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	bucket := r.URL.Query().Get("bucket")
	if bucket == "" {
		bucket = "day"
	}
	if bucket != "day" {
		http.Error(w, "bucket 只能是 day", http.StatusBadRequest)
		return
	}
	overrides, err := s.pricingOverrides()
	if err != nil {
		writeError(w, err)
		return
	}
	builder, err := pricing.NewBuilderForBasis(overrides, filter.CostBasis, s.Store.Location())
	if err != nil {
		writeError(w, err)
		return
	}
	if err := s.Store.WalkPricingAggregates(r.Context(), filter, builder.Add); err != nil {
		writeError(w, err)
		return
	}
	report := builder.Report()
	// Custom ranges may span arbitrary dates. Keep their event totals intact
	// without allocating a zero-filled calendar for the entire interval.
	if r.URL.Query().Get("fill_days") != "0" {
		report, err = pricing.FillDaily(report, filter.Since, filter.Until, time.Now(), s.Store.Location())
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
	}
	writeJSON(w, http.StatusOK, report)
}

type pricingCatalogResponse struct {
	FastRulesAsOf   string                      `json:"fast_rules_as_of"`
	FastRulesSource string                      `json:"fast_rules_source"`
	Basis           string                      `json:"basis"`
	Currency        string                      `json:"currency"`
	CatalogAsOf     string                      `json:"catalog_as_of"`
	Catalog         []pricing.CatalogEntry      `json:"catalog"`
	Overrides       map[string]pricing.Override `json:"overrides"`
	UnpricedModels  []model.BreakdownItem       `json:"unpriced_models"`
}

func (s *Server) handlePricing(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w, http.MethodGet)
		return
	}
	overrides, err := s.pricingOverrides()
	if err != nil {
		writeError(w, err)
		return
	}
	response, err := s.pricingResponse(r.Context(), overrides)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, response)
}

func (s *Server) handlePricingOverrides(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPut {
		methodNotAllowed(w, http.MethodPut)
		return
	}
	if s.SavePricingOverrides == nil {
		http.Error(w, "当前运行模式不支持保存定价覆写", http.StatusNotImplemented)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	var payload struct {
		Overrides *map[string]pricing.Override `json:"overrides"`
	}
	if err := decoder.Decode(&payload); err != nil {
		http.Error(w, "无效请求体: "+err.Error(), http.StatusBadRequest)
		return
	}
	if err := ensureJSONEOF(decoder); err != nil {
		http.Error(w, "无效请求体: "+err.Error(), http.StatusBadRequest)
		return
	}
	if payload.Overrides == nil {
		http.Error(w, "请求体必须包含 overrides", http.StatusBadRequest)
		return
	}
	normalized, err := pricing.NormalizeOverrides(*payload.Overrides)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	s.pricingMu.Lock()
	err = s.SavePricingOverrides(normalized)
	s.pricingMu.Unlock()
	if err != nil {
		writeError(w, err)
		return
	}
	s.sessionEstimateCache.clear()
	response, err := s.pricingResponse(r.Context(), normalized)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, response)
}

func (s *Server) pricingOverrides() (map[string]pricing.Override, error) {
	if s.LoadPricingOverrides == nil {
		return nil, nil
	}
	s.pricingMu.Lock()
	defer s.pricingMu.Unlock()
	overrides, err := s.LoadPricingOverrides()
	if err != nil {
		return nil, err
	}
	return pricing.NormalizeOverrides(overrides)
}

func (s *Server) pricingResponse(ctx context.Context, overrides map[string]pricing.Override) (pricingCatalogResponse, error) {
	items, err := s.Store.Breakdown(ctx, model.Filter{}, "model", 500)
	if err != nil {
		return pricingCatalogResponse{}, err
	}
	unpriced := make([]model.BreakdownItem, 0)
	for _, item := range items {
		_, found, resolveErr := pricing.Resolve(item.Key, overrides)
		if resolveErr != nil {
			return pricingCatalogResponse{}, resolveErr
		}
		if !found {
			unpriced = append(unpriced, item)
		}
	}
	if overrides == nil {
		overrides = map[string]pricing.Override{}
	}
	return pricingCatalogResponse{
		FastRulesAsOf: pricing.FastRulesAsOf, FastRulesSource: pricing.FastRulesSource, Basis: pricing.Basis, Currency: pricing.Currency, CatalogAsOf: pricing.CatalogAsOf,
		Catalog: pricing.Catalog(), Overrides: overrides, UnpricedModels: unpriced,
	}, nil
}

func (s *Server) handleRescan(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w, http.MethodPost)
		return
	}
	if !s.scanMu.TryLock() {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "扫描正在进行"})
		return
	}
	defer s.scanMu.Unlock()
	if s.Scanner.Busy() {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "后台扫描正在进行"})
		return
	}
	s.scanning.Store(true)
	defer s.scanning.Store(false)
	var payload struct {
		Rebuild bool `json:"rebuild"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4<<10)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&payload); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "无效扫描请求: " + err.Error()})
		return
	}
	if err := ensureJSONEOF(decoder); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "无效扫描请求: " + err.Error()})
		return
	}
	homes, err := s.Homes()
	if err != nil {
		writeError(w, err)
		return
	}
	result, err := s.Scanner.Scan(r.Context(), homes, payload.Rebuild)
	if err != nil {
		var rebuildErr *usage.RebuildRequiredError
		if errors.As(err, &rebuildErr) {
			writeJSON(w, http.StatusConflict, map[string]any{
				"error": err.Error(), "rebuild_required": true,
				"result": result,
				"kind":   rebuildErr.Kind, "path": rebuildErr.Path, "detail": rebuildErr.Detail,
			})
			return
		}
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) handleExport(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w, http.MethodGet)
		return
	}
	filter, err := parseFilterIn(r.URL.Query(), s.Store.Location())
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if task := r.URL.Query().Get("task"); task != "" {
		err = s.Store.ReadSnapshot(r.Context(), func(data *store.Store) error {
			ranks, err := data.SessionRanks(r.Context(), filter)
			if err != nil {
				return err
			}
			meta, err := data.SessionRelationships(r.Context())
			if err != nil {
				return err
			}
			roots := resolveRoots(ranks, meta)
			root, ok := roots[task]
			if !ok {
				root, ok = roots[store.SessionKey(task)]
			}
			if !ok {
				http.Error(w, "No matching task", http.StatusNotFound)
				return nil
			}
			var ids []string
			for id := range ranks {
				if roots[id] == root {
					ids = append(ids, id)
				}
			}
			(&Server{Store: data}).streamExport(w, r, store.SessionScope(filter, ids))
			return nil
		})
		if err != nil {
			writeError(w, err)
		}
		return
	}
	s.streamExport(w, r, filter)
}
func (s *Server) streamExport(w http.ResponseWriter, r *http.Request, filter model.Filter) {
	var err error
	format := strings.ToLower(r.URL.Query().Get("format"))
	if format == "" {
		format = "json"
	}
	stamp := time.Now().Format("20060102-150405")
	// Hold the prefix until the query succeeds, including for an empty result.
	stream := bufio.NewWriter(w)
	wroteEvent := false
	switch format {
	case "csv":
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="codex-usage-`+stamp+`.csv"`)
		stream.Write([]byte{0xEF, 0xBB, 0xBF})
		writer := csv.NewWriter(stream)
		_ = writer.Write([]string{
			"timestamp", "machine_id", "session_id", "turn_id", "model", "source", "agent_type",
			"project_path", "thread_title", "input", "cached_input", "cache_write_input",
			"output", "reasoning_output", "total", "provenance", "confidence", "codex_home", "service_mode", "service_tier", "mode_source", "mode_assumed",
		})
		err = s.Store.WalkEvents(r.Context(), filter, func(event model.UsageEvent) error {
			wroteEvent = true
			return writer.Write([]string{
				formatTime(event.Timestamp), csvText(event.MachineID), csvText(event.SessionID),
				csvText(event.TurnID), csvText(event.Model),
				csvText(event.Source), csvText(event.AgentType), csvText(event.ProjectPath), csvText(event.ThreadTitle),
				strconv.FormatInt(event.Usage.Input, 10),
				strconv.FormatInt(event.Usage.CachedInput, 10),
				strconv.FormatInt(event.Usage.CacheWriteInput, 10),
				strconv.FormatInt(event.Usage.Output, 10),
				strconv.FormatInt(event.Usage.ReasoningOutput, 10),
				strconv.FormatInt(event.Usage.Total, 10),
				csvText(event.Provenance), csvText(event.Confidence), csvText(event.CodexHome),
				csvText(event.ServiceMode.ServiceMode), csvText(event.ServiceTier), csvText(event.ModeSource), strconv.FormatBool(event.ModeAssumed),
			})
		})
		if err == nil {
			writer.Flush()
			err = writer.Error()
		}
	case "json":
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="codex-usage-`+stamp+`.json"`)
		stream.WriteString("[\n")
		encoder := json.NewEncoder(stream)
		encoder.SetEscapeHTML(false)
		err = s.Store.WalkEvents(r.Context(), filter, func(event model.UsageEvent) error {
			if wroteEvent {
				if _, writeErr := stream.WriteString(",\n"); writeErr != nil {
					return writeErr
				}
			}
			wroteEvent = true
			return encoder.Encode(event)
		})
		if err == nil {
			_, err = stream.WriteString("]\n")
		}
	default:
		http.Error(w, "format 只能是 json 或 csv", http.StatusBadRequest)
		return
	}
	if err == nil {
		err = stream.Flush()
	}
	if err != nil {
		if wroteEvent {
			// A failed streamed download must be distinguishable from a complete export.
			panic(http.ErrAbortHandler)
		}
		w.Header().Del("Content-Disposition")
		writeError(w, err)
	}
}

func compactText(value string, limit int) string {
	if limit <= 0 {
		return ""
	}
	runes := []rune(value)
	if len(runes) <= limit {
		return value
	}
	return strings.TrimSpace(string(runes[:limit])) + "…"
}

func ensureJSONEOF(decoder *json.Decoder) error {
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		if err == nil {
			return fmt.Errorf("只能提交一个 JSON 对象")
		}
		return err
	}
	return nil
}

func parseFilter(query url.Values) (model.Filter, error) { return parseFilterIn(query, time.Local) }
func parseFilterIn(query url.Values, loc *time.Location) (model.Filter, error) {
	filter, err := SinceFilter(query.Get("since"), loc)
	if err != nil {
		return filter, fmt.Errorf("since: %w", err)
	}
	if value := query.Get("until"); value != "" {
		filter.Until, err = parseAbsoluteTimeIn(value, loc)
		if err != nil {
			return filter, fmt.Errorf("until: %w", err)
		}
		if isDateOnly(value) {
			filter.UntilDate = value
		}
	}
	if !filter.Since.IsZero() && !filter.Until.IsZero() && !filter.Since.Before(filter.Until) {
		return filter, fmt.Errorf("until: 结束时间必须晚于开始时间 / End time must be after start time")
	}
	if value := query.Get("date"); value != "" {
		if !isDateOnly(value) {
			return filter, fmt.Errorf("date: 无效日期 %q", value)
		}
		dayStart, _ := time.ParseInLocation("2006-01-02", value, loc)
		dayEnd := dayStart.AddDate(0, 0, 1)
		sinceValue, untilValue := query.Get("since"), query.Get("until")
		hasAbsoluteBounds := (sinceValue != "" && sinceValue != "all" && !isDateOnly(sinceValue)) ||
			(untilValue != "" && !isDateOnly(untilValue))
		if hasAbsoluteBounds {
			filter.SinceDate, filter.UntilDate = "", ""
			if filter.Since.IsZero() || dayStart.After(filter.Since) {
				filter.Since = dayStart
			}
			if filter.Until.IsZero() || dayEnd.Before(filter.Until) {
				filter.Until = dayEnd
			}
		} else {
			if filter.SinceDate == "" || value > filter.SinceDate {
				filter.SinceDate = value
				filter.Since = dayStart
			}
			dayEndValue := dayEnd.Format("2006-01-02")
			if filter.UntilDate == "" || dayEndValue < filter.UntilDate {
				filter.UntilDate = dayEndValue
				filter.Until = dayEnd
			}
		}
	}
	filter.Mode = query.Get("mode")
	switch filter.Mode {
	case "", "regular", "fast", "fast_only", "ultrafast", "unknown":
	default:
		return filter, fmt.Errorf("mode: 不支持的模式 %q", filter.Mode)
	}
	filter.CostBasis = query.Get("cost_basis")
	if !pricing.ValidBasis(filter.CostBasis) {
		return filter, fmt.Errorf("cost_basis: 不支持的计价口径 %q", filter.CostBasis)
	}
	filter.Empty = query.Get("empty")
	switch filter.Empty {
	case "", "model", "project", "source", "agent_type":
	default:
		return filter, fmt.Errorf("empty: invalid dimension %q", filter.Empty)
	}
	filter.Model = query.Get("model")
	filter.Source = query.Get("source")
	filter.AgentType = query.Get("agent_type")
	filter.Project = query.Get("project")
	filter.SessionID = query.Get("session_id")
	filter.Search = strings.TrimSpace(query.Get("q"))
	if len([]rune(filter.Search)) > 200 {
		return filter, fmt.Errorf("q: 搜索词最多 200 个字符")
	}
	filter.Confidence = query.Get("confidence")
	return filter, nil
}

func isDateOnly(value string) bool {
	if len(value) != len("2006-01-02") {
		return false
	}
	_, err := time.Parse("2006-01-02", value)
	return err == nil
}

// SinceFilter applies the same calendar-day or instant semantics to the CLI and API.
func SinceFilter(value string, loc *time.Location) (model.Filter, error) {
	var filter model.Filter
	if value == "" {
		return filter, nil
	}
	since, err := parseSinceIn(value, loc)
	if err != nil {
		return filter, err
	}
	filter.Since = since
	if isDateOnly(value) || strings.EqualFold(value, "today") {
		filter.SinceDate = since.Format("2006-01-02")
	}
	return filter, nil
}

func parseSinceIn(value string, loc *time.Location) (time.Time, error) {
	now := time.Now().In(loc)
	switch strings.ToLower(value) {
	case "today":
		y, m, d := now.Date()
		return time.Date(y, m, d, 0, 0, 0, 0, now.Location()), nil
	case "all":
		return time.Time{}, nil
	}
	if strings.HasSuffix(value, "d") {
		n, err := strconv.Atoi(strings.TrimSuffix(value, "d"))
		if err != nil || n < 0 {
			return time.Time{}, fmt.Errorf("无效天数 %q", value)
		}
		return now.AddDate(0, 0, -n), nil
	}
	if strings.HasSuffix(value, "w") {
		n, err := strconv.Atoi(strings.TrimSuffix(value, "w"))
		if err != nil || n < 0 {
			return time.Time{}, fmt.Errorf("无效周数 %q", value)
		}
		return now.AddDate(0, 0, -7*n), nil
	}
	if duration, err := time.ParseDuration(value); err == nil {
		return now.Add(-duration), nil
	}
	return parseAbsoluteTimeIn(value, loc)
}

func parseAbsoluteTimeIn(value string, loc *time.Location) (time.Time, error) {
	// datetime-local values have no offset: interpret them in the ledger's
	// accounting timezone, never in the remote browser's timezone.
	const minuteLayout = "2006-01-02T15:04"
	if len(value) == len(minuteLayout) {
		if parsed, err := time.ParseInLocation(minuteLayout, value, loc); err == nil {
			if parsed.Format(minuteLayout) != value {
				return time.Time{}, fmt.Errorf("计量时区 %s 中不存在该时间 / Time does not exist in accounting timezone: %q", loc, value)
			}
			// A repeated wall-clock minute resolves to its first occurrence.
			// Explicit RFC3339 offsets remain available for either occurrence.
			_, offset := parsed.Zone()
			for _, nearby := range []time.Time{parsed.Add(-24 * time.Hour), parsed.Add(24 * time.Hour)} {
				_, otherOffset := nearby.Zone()
				candidate := parsed.Add(time.Duration(offset-otherOffset) * time.Second)
				if candidate.Before(parsed) && candidate.In(loc).Format(minuteLayout) == value {
					parsed = candidate.In(loc)
				}
			}
			return parsed, nil
		}
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02"} {
		if parsed, err := time.ParseInLocation(layout, value, loc); err == nil {
			return parsed, nil
		}
	}
	return time.Time{}, fmt.Errorf("无法解析 %q", value)
}

func safeOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return !strings.EqualFold(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")), "cross-site")
	}
	parsed, err := url.Parse(origin)
	if err != nil {
		return false
	}
	if parsed.Scheme != "http" || parsed.Host == "" || parsed.User != nil ||
		(parsed.Path != "" && parsed.Path != "/") || parsed.RawQuery != "" || parsed.Fragment != "" {
		return false
	}
	host := strings.TrimSuffix(strings.ToLower(parsed.Hostname()), ".")
	if host != "127.0.0.1" && host != "localhost" && host != "::1" {
		return false
	}
	return strings.EqualFold(parsed.Host, r.Host)
}

func methodNotAllowed(w http.ResponseWriter, methods ...string) {
	w.Header().Set("Allow", strings.Join(methods, ", "))
	http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
}

func writeError(w http.ResponseWriter, err error) {
	writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	encoder := json.NewEncoder(w)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(value)
}

func parseInt(value string, fallback int) int {
	if value == "" {
		return fallback
	}
	n, err := strconv.Atoi(value)
	if err != nil {
		return fallback
	}
	return n
}

func formatTime(value time.Time) string {
	if value.IsZero() {
		return ""
	}
	return value.Format(time.RFC3339Nano)
}

func csvText(value string) string {
	if value == "" {
		return ""
	}
	switch value[0] {
	case '=', '+', '-', '@', '\t', '\r':
		return "'" + value
	default:
		return value
	}
}
