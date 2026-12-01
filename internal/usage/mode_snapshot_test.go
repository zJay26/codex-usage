package usage

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zJay26/codex-usage/internal/model"
	"github.com/zJay26/codex-usage/internal/store"
)

// Optional acceptance against an explicitly prepared disposable copy, never the
// installed ledger. Run after SQLite's online backup has captured the source.
func TestModeBackfillLocalSnapshot(t *testing.T) {
	path, home := os.Getenv("CODEX_USAGE_AUDIT_COPY"), os.Getenv("CODEX_USAGE_AUDIT_HOME")
	if path == "" || home == "" {
		t.Skip("set CODEX_USAGE_AUDIT_COPY and CODEX_USAGE_AUDIT_HOME for local acceptance")
	}
	abs, err := filepath.Abs(path)
	if err != nil || !strings.Contains(filepath.ToSlash(abs), "/dist/fast-acceptance/") {
		t.Fatal("audit requires disposable dist/fast-acceptance copy")
	}
	ctx := context.Background()
	st, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	fingerprint := func() string {
		t.Helper()
		hash := sha256.New()
		enc := json.NewEncoder(hash)
		if err := st.WalkEvents(ctx, model.Filter{}, func(e model.UsageEvent) error { e.ServiceMode = model.ServiceMode{}; return enc.Encode(e) }); err != nil {
			t.Fatal(err)
		}
		return hex.EncodeToString(hash.Sum(nil))
	}
	beforeHash := fingerprint()
	before, err := st.Summary(ctx, model.Filter{})
	if err != nil {
		t.Fatal(err)
	}
	s := Scanner{Store: st}
	s.scanDiagnosticModes(ctx, home)
	after, err := st.Summary(ctx, model.Filter{})
	if err != nil {
		t.Fatal(err)
	}
	afterHash := fingerprint()
	if beforeHash != afterHash || before.Usage != after.Usage || before.EventCount != after.EventCount {
		t.Fatal("backfill altered original ledger")
	}
	type sample struct {
		SessionID string `json:"session_id"`
		TurnID    string `json:"turn_id"`
	}
	var expected []sample
	if raw := os.Getenv("CODEX_USAGE_AUDIT_SAMPLES"); raw != "" {
		if err := json.Unmarshal([]byte(raw), &expected); err != nil {
			t.Fatalf("invalid CODEX_USAGE_AUDIT_SAMPLES: %v", err)
		}
	}
	samples := []map[string]any{}
	for _, pair := range expected {
		if pair.SessionID == "" || pair.TurnID == "" {
			t.Fatal("each audit sample needs session_id and turn_id")
		}
		var total int64
		if err := st.WalkEvents(ctx, model.Filter{SessionID: pair.SessionID}, func(e model.UsageEvent) error {
			if e.TurnID == pair.TurnID {
				if e.ServiceMode.ServiceMode != model.ModeFast {
					t.Fatalf("sample not fast: %+v", e.ServiceMode)
				}
				total += e.Usage.Total
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		if total == 0 {
			t.Fatal("missing expected sample")
		}
		samples = append(samples, map[string]any{"session_id": pair.SessionID, "turn_id": pair.TurnID, "fast_tokens": total})
	}
	progress, err := st.DiagnosticProgress(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range progress {
		if p.State != "complete" {
			t.Fatalf("incomplete diagnostics: %+v", p)
		}
	}
	result := map[string]any{"before_ledger_sha256": beforeHash, "after_ledger_sha256": afterHash, "before": before, "after": after, "samples": samples, "mode_backfill": progress}
	data, err := json.MarshalIndent(result, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(filepath.Dir(path), "audit.json"), data, 0600); err != nil {
		t.Fatal(err)
	}
	t.Logf("ledger=%s events=%d total=%d fast=%d unknown=%d", afterHash, after.EventCount, after.Usage.Total, after.Modes.Fast.Total, after.Modes.Unknown.Total)
}
