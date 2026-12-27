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

	"github.com/zJay26/codex-usage/internal/model"
	"github.com/zJay26/codex-usage/internal/store"
)

func appliedSettings(thread, tier string) string {
	return fmt.Sprintf(`{"type":"event_msg","payload":{"type":"thread_settings_applied","thread_id":%q,"thread_settings":{"service_tier":%q}}}`+"\n", thread, tier)
}

func simpleTurn(turn string) string {
	return fmt.Sprintf(`{"type":"turn_context","payload":{"turn_id":%q,"model":"gpt-6.2-sol"}}`+"\n", turn)
}

func TestAppliedSettingsFollowRequestsAndSurviveRestart(t *testing.T) {
	st, home, path := accountingFixture(t)
	appendAccounting(t, path, accountingMeta+simpleTurn("one")+appliedSettings("scope-test", "priority")+
		responseN("scope-test", "one", "a", 11, 11))
	scanResponses(t, st, home)
	// 同一轮中途切换，只影响后面的请求。另一个线程的设置不能覆盖。
	appendAccounting(t, path, appliedSettings("other", "default")+responseN("scope-test", "one", "b", 12, 23)+
		appliedSettings("scope-test", "ultrafast")+responseN("scope-test", "one", "c", 13, 36)+
		simpleTurn("two")+responseN("scope-test", "two", "d", 14, 14)+
		appliedSettings("scope-test", "default")+responseN("scope-test", "two", "e", 15, 29)+
		appliedSettings("scope-test", "priority")+strings.Replace(accountingTurn("three"), "fast", "default", 1)+
		responseN("scope-test", "three", "f", 16, 16))
	scanResponses(t, st, home)
	check := func() {
		t.Helper()
		x, err := st.Summary(context.Background(), model.Filter{})
		if err != nil || x.EventCount != 6 || x.GrandTotal != 81 || x.Modes.Fast.Total != 50 || x.Modes.Ultrafast.Total != 27 || x.Modes.Unknown.Total != 0 {
			t.Fatalf("incorrect settings: %+v %v", x, err)
		}
	}
	check()
	// 模拟旧版本的已完成回填标记，升级后只重放元数据。
	old, err := sql.Open("sqlite", st.DBPath())
	if err != nil {
		t.Fatal(err)
	}
	for _, stmt := range []string{"DELETE FROM meta WHERE key='thread_settings_backfill_v1'", "UPDATE usage_events SET service_mode='unknown',mode_source='unavailable',service_tier=''", "DELETE FROM turn_service_modes"} {
		if _, err = old.Exec(stmt); err != nil {
			t.Fatal(err)
		}
	}
	old.Close()
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	st, err = store.Open(st.DBPath())
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if got := scanResponses(t, st, home); got.EventsInserted != 0 {
		t.Fatal(got)
	}
	check()
}

func TestDetailedResponsePrecedesContext(t *testing.T) {
	st, home, path := accountingFixture(t)
	first := responseN("scope-test", "one", "a", 11, 11)
	early := strings.Replace(responseN("scope-test", "two", "b", 12, 12), `"thread_id"`, `"model":"gpt-6.3-astra","thread_id"`, 1)
	appendAccounting(t, path, accountingMeta+simpleTurn("one")+first+accountingToken(11, 11)+
		`{"type":"event_msg","payload":{"type":"task_started","turn_id":"two"}}`+"\n"+accountingToken(11, 11)+early)
	scanResponses(t, st, home)
	appendAccounting(t, path, accountingToken(23, 12)+simpleTurn("two"))
	if r := scanResponses(t, st, home); r.Warnings != 0 {
		t.Fatal(r)
	}
	ev, err := st.Events(context.Background(), store.EventQuery{Filter: model.Filter{Model: "gpt-6.3-astra"}, Limit: 5})
	if err != nil || len(ev) != 1 || ev[0].TurnID != "two" {
		t.Fatalf("response model lost: %+v %v", ev, err)
	}
	accountingTotal(t, st, 23)
	appendAccounting(t, path, accountingToken(25, 2))
	if r := scanResponses(t, st, home); r.Warnings != 1 {
		t.Fatalf("real unmatched response hidden: %+v", r)
	}
}

func TestLateContextFillsMissingModel(t *testing.T) {
	st, home, path := accountingFixture(t)
	appendAccounting(t, path, accountingMeta+responseN("scope-test", "one", "a", 10, 10))
	scanResponses(t, st, home)
	appendAccounting(t, path, simpleTurn("one"))
	scanResponses(t, st, home)
	x, err := st.Summary(context.Background(), model.Filter{Model: "gpt-6.2-sol"})
	if err != nil || x.GrandTotal != 10 {
		t.Fatalf("late context: %+v %v", x, err)
	}
}

func TestIsolatedRewriteAllowsOtherHomesAndDiagnosticBackfill(t *testing.T) {
	st, home, path := accountingFixture(t)
	appendAccounting(t, path, accountingMeta+simpleTurn("one")+accountingToken(100, 100))
	scanResponses(t, st, home)
	if err := os.WriteFile(path, []byte(accountingMeta+simpleTurn("one")+accountingToken(200, 200)), 0600); err != nil {
		t.Fatal(err)
	}
	appendAccounting(t, filepath.Join(home, "sessions", "z.jsonl"), strings.Replace(accountingMeta, "scope-test", "new", 1)+simpleTurn("two")+accountingToken(20, 20))
	other := t.TempDir()
	if err := os.MkdirAll(filepath.Join(other, "sessions"), 0700); err != nil {
		t.Fatal(err)
	}
	appendAccounting(t, filepath.Join(other, "sessions", "c.jsonl"), strings.Replace(accountingMeta, "scope-test", "last", 1)+simpleTurn("three")+accountingToken(30, 30))
	logDB, err := sql.Open("sqlite", filepath.Join(home, "logs_2.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer logDB.Close()
	if _, err := logDB.Exec("CREATE TABLE logs(id INTEGER PRIMARY KEY,ts INTEGER,thread_id TEXT,target TEXT,feedback_log_body TEXT)"); err != nil {
		t.Fatal(err)
	}
	if _, err := logDB.Exec("INSERT INTO logs VALUES(1,100,'scope-test','codex_core::session::handlers',?)", diagnosticFixture("one", `Some(Some("priority"))`)); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		r, err := (&Scanner{Store: st}).Scan(context.Background(), []string{home, other}, false)
		var required *RebuildRequiredError
		if !errors.As(err, &required) || r.Warnings != 1 || r.Files != 3 {
			t.Fatalf("partial result: %+v %v", r, err)
		}
		x, err := st.Summary(context.Background(), model.Filter{})
		if err != nil || x.GrandTotal != 150 || x.Modes.Fast.Total != 100 || !x.CoverageIncomplete {
			t.Fatalf("isolated scan: %+v %v", x, err)
		}
	}
}

func TestVerifiedArchiveReplacement(t *testing.T) {
	st, home, path := accountingFixture(t)
	content := accountingMeta + simpleTurn("one") + responseN("scope-test", "one", "first", 10, 10) + accountingToken(10, 10)
	appendAccounting(t, path, content)
	scanResponses(t, st, home)
	ctx := context.Background()
	if err := st.AddWarning(ctx, "rollout_rewritten", path, "mtime"); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	write := func(data string) {
		t.Helper()
		if err := os.WriteFile(path+".zst", zstdFrame(t, data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(content)
	scanResponses(t, st, home)
	if w, err := st.Warnings(ctx, 5); err != nil || len(w) != 0 {
		t.Fatalf("stale warning: %+v %v", w, err)
	}
	// 压缩参数或非计量元数据变化时，以同一会话的请求和用量核验历史。
	changed := strings.Replace(content, `"id":"scope-test"`, `"id":"scope-test","cli_version":"another"`, 1)
	write(changed)
	if r := scanResponses(t, st, home); r.Warnings != 0 || r.EventsInserted != 0 {
		t.Fatal(r)
	}
	write(strings.ReplaceAll(changed, "10", "11"))
	if _, err := (&Scanner{Store: st}).Scan(ctx, []string{home}, false); err == nil {
		t.Fatal("changed tokens silently accepted")
	}
	accountingTotal(t, st, 10)
	write(changed + responseN("scope-test", "one", "second", 7, 17))
	scanResponses(t, st, home)
	accountingTotal(t, st, 17)
}

func TestRebuildFailureKeepsOldLedger(t *testing.T) {
	st, home, path := accountingFixture(t)
	appendAccounting(t, path, accountingMeta+accountingTurn("one")+accountingToken(100, 100))
	scanResponses(t, st, home)
	if err := os.WriteFile(path, []byte(accountingMeta+responseN("scope-test", "one", "x", 30, 30)+responseN("scope-test", "one", "x", 40, 40)), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := (&Scanner{Store: st}).Scan(context.Background(), []string{home}, true); err == nil {
		t.Fatal("conflicting rebuild succeeded")
	}
	accountingTotal(t, st, 100)
}

func TestReferencedForkSnapshotRequiresExactParentBoundary(t *testing.T) {
	const child = "01912345-0000-7000-8000-000000000010"
	const turn = "01912345-0000-7000-8000-000000000011"
	for _, tc := range []struct {
		name, separator   string
		offset, ord, last int
		want              int64
	}{
		{"plain", "-", 0, 0, 20, 100},
		{"multi-part archive", "_", 0, 0, 20, 100},
		{"wrong logical boundary", "-", 0, 1, 20, 200},
		{"partial byte boundary", "-", -1, 0, 20, 200},
		{"different previous usage", "-", 0, 0, 10, 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st, home, path := accountingFixture(t)
			parent := accountingMeta + simpleTurn("original") + accountingToken(100, 20)
			parentPath := filepath.Join(home, "sessions", "rollout"+tc.separator+"base.jsonl")
			if tc.separator == "_" {
				if err := os.WriteFile(parentPath+".zst", zstdFrame(t, parent), 0600); err != nil {
					t.Fatal(err)
				}
			} else {
				appendAccounting(t, parentPath, parent)
			}
			meta := fmt.Sprintf(`{"type":"session_meta","payload":{"id":%q,"forked_from_id":"scope-test","history_base":{"thread_id":"base","end_ordinal_exclusive":%d,"end_byte_offset":%d}}}`, child, 3+tc.ord, len(parent)+tc.offset) + "\n"
			start := fmt.Sprintf(`{"type":"event_msg","payload":{"type":"task_started","turn_id":%q}}`, turn) + "\n"
			appendAccounting(t, path, meta+appliedSettings(child, "priority")+start+simpleTurn(turn))
			scanResponses(t, st, home)
			appendAccounting(t, path, accountingToken(100, int64(tc.last)))
			scanResponses(t, st, home)
			accountingTotal(t, st, tc.want)
			appendAccounting(t, path, accountingToken(110, 10))
			scanResponses(t, st, home)
			accountingTotal(t, st, tc.want+10)
			x, err := st.Summary(context.Background(), model.Filter{SessionID: child})
			if err != nil || x.Modes.Fast.Total != tc.want-90 {
				t.Fatalf("child modes %+v %v", x, err)
			}
		})
	}
}

func TestRebuildReplacesObsoleteJSONLSettings(t *testing.T) {
	ctx := context.Background()
	st, home, path := accountingFixture(t)
	before := accountingMeta + accountingTurn("one") + accountingToken(10, 10)
	appendAccounting(t, path, before)
	scanResponses(t, st, home)
	if err := os.WriteFile(path, []byte(strings.Replace(before, "fast", "default", 1)), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := (&Scanner{Store: st}).Scan(ctx, []string{home}, true); err != nil {
		t.Fatal(err)
	}
	x, err := st.Summary(ctx, model.Filter{})
	if err != nil || x.Modes.Regular.Total != 10 || x.Modes.Unknown.Total != 0 {
		t.Fatalf("stale turn evidence: %+v %v", x, err)
	}
}

func TestConflictingResponseDoesNotBlockIndependentFile(t *testing.T) {
	st, home, path := accountingFixture(t)
	prefix := accountingMeta + simpleTurn("t") + responseN("scope-test", "t", "dup", 10, 10)
	appendAccounting(t, path, prefix)
	scanResponses(t, st, home)
	appendAccounting(t, path, responseN("scope-test", "t", "dup", 20, 20))
	writeDiscoveryRollout(t, filepath.Join(home, "sessions", "b.jsonl"), "other")
	s := Scanner{Store: st}
	if _, err := s.Scan(context.Background(), []string{home}, false); !errors.Is(err, store.ErrResponseConflict) {
		t.Fatalf("missing conflict: %v", err)
	}
	if !s.LastAttempt().Blocked(path) || s.LastAttempt().BlockedFiles != 1 {
		t.Fatal("missing isolation state")
	}
	accountingTotal(t, st, 20)
}

func TestHistoricalForkSnapshotIsExcludedWithoutDeletingTheOriginal(t *testing.T) {
	ctx := context.Background()
	st, home, path := accountingFixture(t)
	const child = "01912345-0000-7000-8000-000000000010"
	const turn = "01912345-0000-7000-8000-000000000011"
	parent := accountingMeta + simpleTurn("original") + accountingToken(100, 20)
	meta := fmt.Sprintf(`{"type":"session_meta","payload":{"id":%q,"forked_from_id":"scope-test","history_base":{"thread_id":"base","end_ordinal_exclusive":3,"end_byte_offset":%d}}}`, child, len(parent)) + "\n"
	start := fmt.Sprintf(`{"type":"event_msg","payload":{"type":"task_started","turn_id":%q}}`, turn) + "\n"
	appendAccounting(t, path, meta+start+simpleTurn(turn)+accountingToken(100, 20))
	scanResponses(t, st, home)
	accountingTotal(t, st, 100)
	// 模拟旧版首次升级。父文件恢复之前的证据不足，不能直接扣减。
	db, err := sql.Open("sqlite", st.DBPath())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec("UPDATE file_cursors SET accounting_json='{}'"); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec("DELETE FROM mode_file_backfills"); err != nil {
		t.Fatal(err)
	}
	appendAccounting(t, filepath.Join(home, "sessions", "rollout-base.jsonl"), parent)
	for range 2 {
		scanResponses(t, st, home)
	}
	accountingTotal(t, st, 100)
	x, err := st.Summary(ctx, model.Filter{SessionID: child})
	if err != nil || x.EventCount != 0 {
		t.Fatalf("child history counted again: %+v %v", x, err)
	}
	var saved int64
	if err := db.QueryRow("SELECT total_tokens FROM usage_events WHERE provenance='fork_replay' AND session_id=?", child).Scan(&saved); err != nil || saved != 100 {
		t.Fatalf("audit row: %d %v", saved, err)
	}
}

func TestCompressedRewriteRejectsOtherOwnerAndAlteredTimestamp(t *testing.T) {
	for _, tc := range []string{"wrong owner", "timestamp", "truncated history"} {
		t.Run(tc, func(t *testing.T) {
			st, home, plain := accountingFixture(t)
			path := plain + ".zst"
			first := accountingMeta + simpleTurn("one") + responseN("scope-test", "one", "id-1", 10, 10)
			body := first + responseN("scope-test", "one", "id-2", 20, 30)
			write := func(data string) {
				t.Helper()
				if err := os.WriteFile(path, zstdFrame(t, data), 0600); err != nil {
					t.Fatal(err)
				}
			}
			write(body)
			scanResponses(t, st, home)
			switch tc {
			case "wrong owner":
				write(strings.ReplaceAll(body, "scope-test", "someone-else"))
			case "timestamp":
				write(strings.ReplaceAll(body, "01:00:00Z", "09:00:00Z"))
			default:
				write(first)
			}
			if _, err := (&Scanner{Store: st}).Scan(context.Background(), []string{home}, false); err == nil {
				t.Fatal("unverified rewrite accepted")
			}
			accountingTotal(t, st, 30)
			write(body)
			scanResponses(t, st, home)
			if ws, err := st.Warnings(context.Background(), 10); err != nil || len(ws) > 0 {
				t.Fatal(ws, err)
			}
		})
	}
}

func TestNestedForkMustShareEveryHistoryBoundary(t *testing.T) {
	const child = "01912345-0000-7000-8000-000000000010"
	const turn = "01912345-0000-7000-8000-000000000011"
	for _, tt := range []struct {
		name   string
		offset int
		want   int64
	}{
		{"same ancestor", 0, 100}, {"different ancestor boundary", 1, 200},
	} {
		t.Run(tt.name, func(t *testing.T) {
			st, home, path := accountingFixture(t)
			parent := accountingMeta + simpleTurn("original") + accountingToken(100, 20)
			appendAccounting(t, filepath.Join(home, "sessions", "rollout-base.jsonl"), parent)
			meta := func(id, fork string, n int) string {
				return fmt.Sprintf(`{"type":"session_meta","payload":{"id":%q,"forked_from_id":%q,"history_base":{"thread_id":"base","end_ordinal_exclusive":3,"end_byte_offset":%d}}}`, id, fork, n) + "\n"
			}
			appendAccounting(t, filepath.Join(home, "sessions", "rollout-middle.jsonl"), meta("middle", "scope-test", len(parent)+tt.offset))
			start := fmt.Sprintf(`{"type":"event_msg","payload":{"type":"task_started","turn_id":%q}}`, turn) + "\n"
			appendAccounting(t, path, meta(child, "middle", len(parent))+start+simpleTurn(turn)+accountingToken(100, 20))
			scanResponses(t, st, home)
			accountingTotal(t, st, tt.want)
		})
	}
}

func TestBackfillCorrectsStaleContextAndPreservesExplicitModel(t *testing.T) {
	st, home, path := accountingFixture(t)
	const earlier = "gpt-6.1-sol"
	first := strings.Replace(simpleTurn("one"), "gpt-6.2-sol", earlier, 1)
	direct := strings.Replace(responseN("scope-test", "two", "explicit", 20, 30), `"thread_id"`, `"model":"gpt-6.3-astra","thread_id"`, 1)
	appendAccounting(t, path, accountingMeta+first+responseN("scope-test", "two", "no-model", 10, 10)+direct+simpleTurn("two"))
	scanResponses(t, st, home)
	legacy, err := sql.Open("sqlite", st.DBPath())
	if err != nil {
		t.Fatal(err)
	}
	defer legacy.Close()
	if _, err = legacy.Exec("UPDATE usage_events SET model=?", earlier); err != nil {
		t.Fatal(err)
	}
	if _, err = legacy.Exec("DELETE FROM mode_file_backfills"); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		scanResponses(t, st, home)
	}
	for name, n := range map[string]int64{"gpt-6.2-sol": 10, "gpt-6.3-astra": 20, earlier: 0} {
		summary, err := st.Summary(context.Background(), model.Filter{Model: name})
		if err != nil || summary.GrandTotal != n {
			t.Fatalf("model %s: %+v %v", name, summary, err)
		}
	}
}
