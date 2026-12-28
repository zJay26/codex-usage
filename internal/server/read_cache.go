package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/zJay26/codex-usage/internal/pricing"
	"github.com/zJay26/codex-usage/internal/store"
)

type dashboardKey struct {
	URL, Rates [32]byte
	Revision   uint64
	Day        string
}

// Keep only complete small JSON bodies. Large responses and errors still stream
// to the client normally; no user data goes into browser or persistent caches.
type captureJSON struct {
	http.ResponseWriter
	body bytes.Buffer
	ok   bool
}

func (w *captureJSON) WriteHeader(code int) {
	w.ok = code == http.StatusOK
	w.ResponseWriter.WriteHeader(code)
}
func (w *captureJSON) Write(b []byte) (int, error) {
	n, err := w.ResponseWriter.Write(b)
	if err != nil || n != len(b) || w.body.Len()+n > 512<<10 {
		w.ok = false
	}
	if w.ok {
		w.body.Write(b)
	}
	return n, err
}

// Only the five historical GET handlers and analytics can use this path.
// Relative windows and open hourly buckets depend on the current instant.
// Read both the cache version and the source rows in the same WAL snapshot.
func (s *Server) dashboard(priced bool, next func(*Server, http.ResponseWriter, *http.Request)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		since := strings.ToLower(q.Get("since"))
		relative := false
		if since != "" && since != "today" && since != "all" {
			_, err := parseAbsoluteTimeIn(q.Get("since"), s.Store.Location())
			relative = err != nil
		}
		if r.Method != http.MethodGet || relative || q.Get("complete_hours") == "1" || len(r.URL.RawQuery) > 8192 {
			next(s, w, r)
			return
		}
		key := dashboardKey{URL: sha256.Sum256([]byte(r.URL.RequestURI())), Day: time.Now().In(s.Store.Location()).Format("2006-01-02")}
		var overrides map[string]pricing.Override
		if priced {
			var err error
			overrides, err = s.pricingOverrides()
			if err != nil {
				writeError(w, err)
				return
			}
			raw, err := json.Marshal(overrides)
			if err != nil {
				writeError(w, err)
				return
			}
			key.Rates = sha256.Sum256(raw)
		}
		err := s.Store.ReadSnapshot(r.Context(), func(data *store.Store) error {
			rev, err := data.DataRevision(r.Context())
			if err != nil {
				return err
			}
			key.Revision = rev
			w.Header().Set("X-Data-Revision", strconv.FormatUint(rev, 10))
			if b, ok := s.dashboardCache.get(key); ok {
				w.Header().Set("Server-Timing", "ledger;desc=\"hit\"")
				w.Header().Set("Content-Type", "application/json; charset=utf-8")
				w.Header().Set("Cache-Control", "no-store")
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(b)
				return nil
			}
			w.Header().Set("Server-Timing", "ledger;desc=\"miss\"")
			bound := &Server{Store: data, LoadPricingOverrides: func() (map[string]pricing.Override, error) { return overrides, nil }}
			out := &captureJSON{ResponseWriter: w}
			next(bound, out, r)
			if out.ok && r.Context().Err() == nil && out.body.Len() > 0 {
				s.dashboardCache.put(key, out.body.Bytes())
			}
			return nil
		})
		if err != nil {
			writeError(w, err)
		}
	}
}
