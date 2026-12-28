package usage

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zJay26/codex-usage/internal/model"
)

func TestRebuildGuardsMissingSourcesAndAcceptsVerifiedMoves(t *testing.T) {
	ctx := context.Background()
	for _, scenario := range []string{"unconfigured", "unmounted", "missing directory", "wrong owner", "only metadata", "damaged record", "partial replacement", "altered response", "archived and compressed"} {
		t.Run(scenario, func(t *testing.T) {
			st, home, path := accountingFixture(t)
			appendAccounting(t, path, accountingMeta+simpleTurn("one")+accountingToken(100, 100))
			other := t.TempDir()
			dir := filepath.Join(other, "sessions")
			if err := os.MkdirAll(dir, 0700); err != nil {
				t.Fatal(err)
			}
			aux := filepath.Join(dir, "auxiliary.jsonl")
			content := strings.Replace(accountingMeta, "scope-test", "auxiliary", 1) + simpleTurn("two") + responseN("auxiliary", "two", "id1", 20, 20)
			full := content + responseN("auxiliary", "two", "id2", 30, 50)
			appendAccounting(t, aux, full)
			s := Scanner{Store: st}
			homes := []string{home, other}
			if _, err := s.Scan(ctx, homes, false); err != nil {
				t.Fatal(err)
			}
			accountingTotal(t, st, 150)
			revision := st.Revision()
			switch scenario {
			case "unconfigured":
				homes = homes[:1]
			case "unmounted":
				if err := os.Rename(other, other+".offline"); err != nil {
					t.Fatal(err)
				}
				defer os.Rename(other+".offline", other)
			case "missing directory":
				if err := os.Rename(dir, dir+".offline"); err != nil {
					t.Fatal(err)
				}
			case "wrong owner":
				writeDiscoveryRollout(t, aux, "unrelated")
			case "only metadata":
				if err := os.WriteFile(aux, []byte(strings.Replace(accountingMeta, "scope-test", "auxiliary", 1)), 0600); err != nil {
					t.Fatal(err)
				}
			case "damaged record":
				if err := os.WriteFile(aux, []byte(content+`{"type":"token_usage_record","payload":invalid}`+"\n"), 0600); err != nil {
					t.Fatal(err)
				}
			case "partial replacement", "altered response", "archived and compressed":
				if err := os.Remove(aux); err != nil {
					t.Fatal(err)
				}
				archived := filepath.Join(other, "archived_sessions")
				if err := os.MkdirAll(archived, 0700); err != nil {
					t.Fatal(err)
				}
				if scenario == "partial replacement" {
					full = content
				}
				if scenario == "altered response" {
					full = content + responseN("auxiliary", "two", "id2", 11, 31)
				}
				if err := os.WriteFile(filepath.Join(archived, "renamed.jsonl.zst"), zstdFrame(t, full), 0600); err != nil {
					t.Fatal(err)
				}
			}
			result, err := s.Scan(ctx, homes, true)
			if scenario == "archived and compressed" {
				if err != nil {
					t.Fatal(err)
				}
			} else if err == nil || result.EventsInserted != 0 || st.Revision() != revision {
				t.Fatalf("unsafe partial replacement committed: %+v, err=%v revision=%d -> %d", result, err, revision, st.Revision())
			}
			accountingTotal(t, st, 150)
		})
	}
}

func TestRebuildRequiresPriorWarningForSamePathLoss(t *testing.T) {
	for _, scenario := range []string{"truncated", "rewritten", "changed totals", "compressed truncation"} {
		t.Run(scenario, func(t *testing.T) {
			ctx := context.Background()
			st, home, path := accountingFixture(t)
			first := accountingMeta + simpleTurn("one") + responseN("scope-test", "one", "A", 20, 20)
			compressed := scenario == "compressed truncation"
			if compressed {
				path += ".zst"
			}
			replace := func(content string) {
				t.Helper()
				data := []byte(content)
				if compressed {
					data = zstdFrame(t, content)
				}
				if err := os.WriteFile(path, data, 0600); err != nil {
					t.Fatal(err)
				}
			}
			replace(first + responseN("scope-test", "one", "B", 30, 50))
			scanResponses(t, st, home)
			accountingTotal(t, st, 50)
			// An unrelated warning must never authorize loss in this source.
			if err := st.AddWarning(ctx, "rollout_truncated", path+".other", "unrelated"); err != nil {
				t.Fatal(err)
			}
			revision := st.Revision()
			after, kind, total := first, "rollout_truncated", int64(20)
			switch scenario {
			case "rewritten":
				after, kind, total = first+responseN("scope-test", "one", "C", 30, 50), "rollout_rewritten", 50
			case "changed totals":
				after, kind, total = first+responseN("scope-test", "one", "B", 11, 31), "rollout_rewritten", 31
			}
			replace(after)
			s := Scanner{Store: st}
			homes := []string{home}
			if r, err := s.Scan(ctx, homes, true); err == nil || r.EventsInserted != 0 || st.Revision() != revision {
				t.Fatalf("unannounced rewrite committed: %+v, err=%v, revision=%d -> %d", r, err, revision, st.Revision())
			}
			accountingTotal(t, st, 50)
			var required *RebuildRequiredError
			if _, err := s.Scan(ctx, homes, false); !errors.As(err, &required) || required.Kind != kind {
				t.Fatalf("expected %s after rollback, got %v", kind, err)
			}
			if _, err := s.Scan(ctx, homes, true); err != nil {
				t.Fatal(err)
			}
			accountingTotal(t, st, total)
		})
	}
}

func TestRebuildMigrationCanReplaceObsoleteSnapshotIDsOnly(t *testing.T) {
	for _, detailed := range []bool{false, true} {
		t.Run(fmt.Sprintf("response_%t", detailed), func(t *testing.T) {
			ctx := context.Background()
			st, home, path := accountingFixture(t)
			line := accountingToken(100, 100)
			if detailed {
				line = responseN("scope-test", "one", "A", 100, 100)
			}
			appendAccounting(t, path, accountingMeta+simpleTurn("one")+line)
			scanResponses(t, st, home)
			db, err := sql.Open("sqlite", st.DBPath())
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			if _, err := db.Exec(`UPDATE usage_events SET id=id||'-old';
                INSERT INTO meta(key,value) VALUES ('historical_rebuild_required','old parser')`); err != nil {
				t.Fatal(err)
			}
			_, err = (&Scanner{Store: st}).Scan(ctx, []string{home}, true)
			if (err != nil) != detailed {
				t.Fatalf("unexpected migration result: detailed=%v, err=%v", detailed, err)
			}
			_, pending, err := st.HistoricalRebuildReason(ctx)
			if err != nil || pending != detailed {
				t.Fatalf("pending=%v err=%v", pending, err)
			}
			accountingTotal(t, st, 100)
		})
	}
}

func TestCompleteScanTimestampRequiresAllHomes(t *testing.T) {
	ctx := context.Background()
	st, home, path := accountingFixture(t)
	other := t.TempDir()
	writeDiscoveryRollout(t, filepath.Join(other, "sessions", "other.jsonl"), "other")
	appendAccounting(t, path, accountingMeta+simpleTurn("one")+accountingToken(10, 10))
	homes := []string{home, other}
	now := time.Unix(1770000000, 0)
	s := Scanner{Store: st, Now: func() time.Time { return now }}
	check := func(want time.Time) {
		t.Helper()
		status, err := st.Status(ctx)
		if err != nil || status.LastScan == nil || !status.LastScan.Equal(want) {
			t.Fatalf("last full scan=%v, want=%v, err=%v", status.LastScan, want, err)
		}
	}
	if _, err := s.Scan(ctx, homes, false); err != nil {
		t.Fatal(err)
	}
	complete := now
	check(complete)
	now = now.Add(time.Minute)
	dir := filepath.Join(home, "sessions")
	if err := os.Rename(dir, dir+".offline"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Scan(ctx, homes, false); err == nil {
		t.Fatal("empty mount advanced completion")
	}
	check(complete)
	if err := os.Rename(dir+".offline", dir); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Scan(ctx, homes, false); err != nil {
		t.Fatal(err)
	}
	if w, err := st.Warnings(ctx, 5); err != nil || len(w) != 0 {
		t.Fatalf("stale mount warning: %v %v", w, err)
	}
	complete = now
	check(complete)
	now = now.Add(time.Minute)
	if err := os.WriteFile(path, []byte(accountingMeta+simpleTurn("one")+accountingToken(99, 99)), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Scan(ctx, homes, false); err == nil {
		t.Fatal("expected rewrite failure")
	}
	check(complete)
	now = now.Add(time.Minute)
	if _, err := s.Scan(ctx, homes, true); err != nil {
		t.Fatal(err)
	}
	check(now)
}

func TestLateForkEvidenceReconcilesAfterUnmodifiedScanAndRestart(t *testing.T) {
	const child = "01912345-0000-7000-8000-000000000010"
	const turn = "01912345-0000-7000-8000-000000000011"
	for _, nested := range []bool{false, true} {
		t.Run(fmt.Sprintf("nested_%t", nested), func(t *testing.T) {
			ctx := context.Background()
			st, home, path := accountingFixture(t)
			parent := accountingMeta + simpleTurn("original") + accountingToken(100, 20)
			meta := func(id, fork string) string {
				return fmt.Sprintf(`{"type":"session_meta","payload":{"id":%q,"forked_from_id":%q,"history_base":{"thread_id":"base","end_ordinal_exclusive":3,"end_byte_offset":%d}}}`, id, fork, len(parent)) + "\n"
			}
			id := "scope-test"
			if nested {
				id = "middle"
			}
			start := fmt.Sprintf(`{"type":"event_msg","payload":{"type":"task_started","turn_id":%q}}`, turn) + "\n"
			appendAccounting(t, path, meta(child, id)+start+simpleTurn(turn)+accountingToken(100, 20)+accountingToken(110, 10))
			for range 2 {
				scanResponses(t, st, home)
			}
			accountingTotal(t, st, 110)
			appendAccounting(t, filepath.Join(home, "sessions", "rollout-base.jsonl"), parent)
			if nested {
				scanResponses(t, st, home)
				accountingTotal(t, st, 210)
				appendAccounting(t, filepath.Join(home, "sessions", "rollout-middle.jsonl"), meta("middle", "scope-test"))
			}
			for range 2 {
				scanResponses(t, st, home)
			}
			accountingTotal(t, st, 110)
			appendAccounting(t, path, accountingToken(115, 5))
			scanResponses(t, st, home)
			accountingTotal(t, st, 115)
			if _, err := (&Scanner{Store: st}).Scan(ctx, []string{home}, true); err != nil {
				t.Fatal(err)
			}
			accountingTotal(t, st, 115)
		})
	}
}

func TestReplayedResponseDoesNotInheritLaterSpeed(t *testing.T) {
	ctx := context.Background()
	st, home, path := accountingFixture(t)
	first := responseN("scope-test", "one", "first", 17, 17)
	appendAccounting(t, path, accountingMeta+simpleTurn("one")+first)
	scanResponses(t, st, home)
	appendAccounting(t, path, appliedSettings("scope-test", "priority")+first+responseN("scope-test", "one", "second", 29, 46))
	check := func() {
		t.Helper()
		summary, err := st.Summary(ctx, model.Filter{})
		if err != nil || summary.Modes.Unknown.Total != 17 || summary.Modes.Fast.Total != 29 || summary.GrandTotal != 46 {
			t.Fatalf("replayed response inherited later mode: %+v %v", summary, err)
		}
	}
	scanResponses(t, st, home)
	check()
	db, err := sql.Open("sqlite", st.DBPath())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`DELETE FROM mode_file_backfills; UPDATE usage_events SET service_mode='unknown',service_tier='',mode_source='unavailable'`); err != nil {
		t.Fatal(err)
	}
	scanResponses(t, st, home)
	check()
	if _, err := (&Scanner{Store: st}).Scan(ctx, []string{home}, true); err != nil {
		t.Fatal(err)
	}
	check()
}

func TestReplayCannotRewriteKnownResponseModel(t *testing.T) {
	for _, scenario := range []string{"appended duplicate", "changed archive", "late explicit model"} {
		t.Run(scenario, func(t *testing.T) {
			st, home, path := accountingFixture(t)
			original := responseN("scope-test", "one", "same", 100, 100)
			sol := strings.Replace(original, `"thread_id"`, `"model":"gpt-6.2-sol","thread_id"`, 1)
			altered := strings.Replace(sol, "gpt-6.2-sol", "gpt-6.3-astra", 1)
			ctx := context.Background()
			write := func(text string) {
				t.Helper()
				if scenario == "changed archive" {
					if err := os.WriteFile(path+".zst", zstdFrame(t, accountingMeta+text), 0600); err != nil {
						t.Fatal(err)
					}
				} else {
					appendAccounting(t, path, text)
				}
			}
			switch scenario {
			case "changed archive":
				write(sol)
			case "late explicit model":
				write(accountingMeta + original)
			default:
				write(accountingMeta + sol)
			}
			scanResponses(t, st, home)
			if scenario == "late explicit model" {
				write(sol)
			} else {
				write(altered)
			}
			r, err := (&Scanner{Store: st}).Scan(ctx, []string{home}, false)
			if scenario == "changed archive" {
				var rewrite *RebuildRequiredError
				if !errors.As(err, &rewrite) || r.BlockedFiles != 1 {
					t.Fatalf("accepted conflicting archive: %+v %v", r, err)
				}
			} else if err != nil {
				t.Fatal(err)
			}
			x, err := st.Summary(ctx, model.Filter{Model: "gpt-6.2-sol"})
			if err != nil || x.GrandTotal != 100 {
				t.Fatalf("unexpected model attribution: %+v %v", x, err)
			}
			accountingTotal(t, st, 100)
		})
	}
}

func TestDiagnosticDispatchUsesStructuredEvidence(t *testing.T) {
	const target = "codex_core::session::handlers"
	legacy := strings.Replace(diagnosticFixture("t", `Some(Some("priority"))`), "sub=Submission", "sub = Submission", 1)
	modern := `session_loop{thread_id=s}: Submission thread_id=s submission_id=t operation="turn_input" op=TurnInput { input: "sub=Submission", requested_settings: ThreadSettingsOverrides { service_tier: Some(Some("priority")) } }`
	for _, body := range []string{legacy, modern} {
		if id, m, ok := diagnosticMode("s", target, body); !ok || id != "t" || m.ServiceMode != model.ModeFast {
			t.Errorf("lost setting for %q: id=%q mode=%+v", body, id, m)
		}
	}
	if _, _, ok := diagnosticMode("s", target, strings.Replace(modern, `Some(Some("priority"))`, "None", 1)); ok {
		t.Fatal("quoted diagnostic text must not imply a mode")
	}
}
