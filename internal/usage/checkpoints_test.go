package usage

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zJay26/codex-usage/internal/model"
	"github.com/zJay26/codex-usage/internal/store"
)

func TestWarmScanPreservesAllVerificationAndMatchesFreshReplay(t *testing.T) {
	st, home, active := accountingFixture(t)
	ctx := context.Background()
	dir := filepath.Dir(active)
	for i := range 32 {
		id := fmt.Sprintf("s-%02d", i)
		writeDiscoveryRollout(t, filepath.Join(dir, id+".jsonl"), id)
	}
	malformed := filepath.Join(dir, "s-03.jsonl")
	original, err := os.ReadFile(malformed)
	if err != nil {
		t.Fatal(err)
	}
	initial, err := os.Stat(malformed)
	if err != nil {
		t.Fatal(err)
	}
	archive := filepath.Join(dir, "compressed.jsonl.zst")
	archived := strings.Replace(accountingMeta, "scope-test", "archived", 1) + simpleTurn("a") + accountingToken(11, 11)
	if err := os.WriteFile(archive, zstdFrame(t, archived), 0600); err != nil {
		t.Fatal(err)
	}
	appendAccounting(t, active, accountingMeta+simpleTurn("t")+appliedSettings("scope-test", "priority")+responseN("scope-test", "t", "A", 3, 3))
	scanner := Scanner{Store: st}
	homes := []string{home}
	scan := func() ScanResult {
		t.Helper()
		r, err := scanner.Scan(ctx, homes, false)
		if err != nil || r.BlockedFiles != 0 || r.Warnings != 0 {
			t.Fatalf("warm scan %+v err=%v", r, err)
		}
		return r
	}
	scan()
	ready, err := scanner.unchangedFiles(ctx, home, []string{active, archive, malformed}, nil)
	if err != nil || len(ready) != 3 || !ready[0] || !ready[1] || !ready[2] {
		t.Fatalf("eligible files: %v, %v", ready, err)
	}
	v := st.Revision()
	if r := scan(); r.Records != 0 || st.Revision() != v {
		t.Fatalf("idle scan mutated ledger: %+v", r)
	}

	// Same length, same timestamp. The prefix still proves a rewrite.
	modified := strings.Replace(string(original), "s-03", "z-03", 1)
	if err := os.WriteFile(malformed, []byte(modified), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(malformed, initial.ModTime(), initial.ModTime()); err != nil {
		t.Fatal(err)
	}
	appendAccounting(t, active, appliedSettings("scope-test", "ultrafast")+responseN("scope-test", "t", "B", 7, 10))
	r, err := scanner.Scan(ctx, homes, false)
	var changed *RebuildRequiredError
	if !errors.As(err, &changed) || r.EventsInserted != 1 || r.BlockedFiles != 1 || !scanner.LastAttempt().Blocked(malformed) {
		t.Fatalf("missed rewrite or append: %+v %v", r, err)
	}
	accountingTotal(t, st, 341)
	if err := os.WriteFile(malformed, original, 0600); err != nil {
		t.Fatal(err)
	}
	scan()
	if w, err := st.Warnings(ctx, 5); err != nil || len(w) != 0 {
		t.Fatalf("recovery warnings: %+v err=%v", w, err)
	}
	db, err := sql.Open("sqlite", st.DBPath())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`DELETE FROM mode_file_backfills;DELETE FROM relationship_backfills;
        UPDATE usage_events SET service_mode='unknown',service_tier='',mode_source='unavailable'`); err != nil {
		t.Fatal(err)
	}
	scan()
	read := func(db *store.Store) map[string]model.UsageEvent {
		t.Helper()
		records := make(map[string]model.UsageEvent)
		if err := db.WalkEvents(ctx, model.Filter{}, func(e model.UsageEvent) error {
			e.MachineID = ""
			e.ObservedAt = time.Time{}
			records[e.ID] = e
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		return records
	}
	fresh, err := store.Open(filepath.Join(t.TempDir(), "fresh.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	if _, err := (&Scanner{Store: fresh}).Scan(ctx, homes, true); err != nil {
		t.Fatal(err)
	}
	if a, b := read(st), read(fresh); !maps.Equal(a, b) {
		t.Fatalf("incremental/replay event mismatch (%d, %d records)", len(a), len(b))
	}
}
