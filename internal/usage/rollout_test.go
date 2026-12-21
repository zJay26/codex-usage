package usage

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/klauspost/compress/zstd"

	"github.com/zJay26/codex-usage/internal/model"
)

func zstdFrame(t *testing.T, text string) []byte {
	t.Helper()
	enc, err := zstd.NewWriter(nil, zstd.WithEncoderConcurrency(1))
	if err != nil {
		t.Fatal(err)
	}
	defer enc.Close()
	return enc.EncodeAll([]byte(text), nil)
}

func TestCompressedRolloutStateRecovery(t *testing.T) {
	for _, dir := range []string{"sessions", "archived_sessions"} {
		t.Run(dir, func(t *testing.T) {
			ctx := context.Background()
			st, home, original := accountingFixture(t)
			writeDiscoveryState(t, home, "scope-test", original)
			first := scanResponses(t, st, home)
			if first.Warnings != 1 {
				t.Fatalf("expected missing state rollout: %+v", first)
			}

			probe := &ActivityProbe{}
			if _, err := probe.Changed(ctx, []string{home}); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(home, dir, "a.jsonl.zst")
			if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
				t.Fatal(err)
			}
			body := accountingMeta + accountingTurn("one") + strings.Repeat(" ", 128<<10) + "\n" +
				responseN("scope-test", "one", "r1", 17, 17)
			frame := zstdFrame(t, body)
			if err := os.WriteFile(path, frame, 0600); err != nil {
				t.Fatal(err)
			}
			if changed, err := probe.Changed(ctx, []string{home}); err != nil || !changed {
				t.Fatalf("archive not detected: %v", err)
			}
			got := scanResponses(t, st, home)
			if got.Files != 1 || got.EventsInserted != 1 || got.Warnings != 0 {
				t.Fatalf("archive not ingested: %+v", got)
			}
			session, err := st.Session(ctx, "scope-test")
			if err != nil || session.RolloutPath != path || session.Title != "state title" {
				t.Fatalf("missing state metadata: %+v %v", session, err)
			}
			if warnings, err := st.Warnings(ctx, 5); err != nil || len(warnings) != 0 {
				t.Fatalf("unresolved warnings: %+v %v", warnings, err)
			}
			cursor, ok, err := st.GetCursor(ctx, path)
			if err != nil || !ok || cursor.Size != int64(len(frame)) || cursor.Offset != int64(len(body)) {
				t.Fatalf("unexpected cursor: %+v %v", cursor, err)
			}
			if again := scanResponses(t, st, home); again.Records != 0 {
				t.Fatalf("unchanged archive replayed: %+v", again)
			}
			appendAccounting(t, path, string(zstdFrame(t, responseN("scope-test", "one", "r2", 3, 20))))
			if tail := scanResponses(t, st, home); tail.Records != 1 || tail.EventsInserted != 1 {
				t.Fatalf("appended frame: %+v", tail)
			}
			accountingTotal(t, st, 20)
			if _, err := os.Stat(original); !os.IsNotExist(err) {
				t.Fatalf("unexpected extracted file: %v", err)
			}
		})
	}
}

func TestCompressedRolloutKeepsOwnerAndForkBoundary(t *testing.T) {
	st, home, original := accountingFixture(t)
	writeDiscoveryState(t, home, "parent", original)
	child := `{"type":"session_meta","payload":{"id":"child","forked_from_id":"parent"}}` + "\n"
	body := child + accountingToken(110, 110) + `{"type":"session_meta","payload":{"id":"parent"}}` + "\n" +
		accountingTurn("work") + accountingToken(117, 7)
	if err := os.WriteFile(original+".zst", zstdFrame(t, body), 0600); err != nil {
		t.Fatal(err)
	}
	d := DiscoverHome(context.Background(), home)
	if d.WarningKind != "state_rollout_missing" || d.Sessions[0].RolloutPath != original {
		t.Fatalf("attached state metadata to wrong owner: %+v", d)
	}
	scanResponses(t, st, home)
	accountingTotal(t, st, 7)
}

func TestCompressedRolloutReplacesPlainWithoutReplay(t *testing.T) {
	st, home, path := accountingFixture(t)
	body := accountingMeta + accountingTurn("one") + accountingToken(10, 10) + accountingToken(30, 20)
	appendAccounting(t, path, body)
	scanResponses(t, st, home)
	if err := os.WriteFile(path+".zst", zstdFrame(t, body), 0600); err != nil {
		t.Fatal(err)
	}
	scanResponses(t, st, home)
	accountingTotal(t, st, 30)
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	scanResponses(t, st, home)
	accountingTotal(t, st, 30)
}

func TestCorruptZstdRolloutRollsBackAndRetries(t *testing.T) {
	st, home, plain := accountingFixture(t)
	path := plain + ".zst"
	frame := zstdFrame(t, accountingMeta+accountingTurn("one")+accountingToken(10, 10))
	tail := zstdFrame(t, accountingToken(15, 5))
	if err := os.WriteFile(path, append(frame, tail[:len(tail)-1]...), 0600); err != nil {
		t.Fatal(err)
	}
	writeDiscoveryRollout(t, filepath.Join(home, "sessions", "b.jsonl"), "other")
	got := scanResponses(t, st, home)
	if got.Warnings != 1 || got.EventsInserted != 1 {
		t.Fatalf("corrupt archive affected next file: %+v", got)
	}
	if _, ok, err := st.GetCursor(context.Background(), path); err != nil || ok {
		t.Fatalf("cursor committed after failed decode: %v", err)
	}
	accountingTotal(t, st, 10)
	appendAccounting(t, path, string(tail[len(tail)-1:]))
	scanResponses(t, st, home)
	accountingTotal(t, st, 25)
	if summary, err := st.Summary(context.Background(), model.Filter{}); err != nil || summary.CoverageIncomplete {
		t.Fatalf("warning not cleared: %+v %v", summary, err)
	}
}

func TestArchiveOwnerCacheRechecksModifiedFile(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "a.JSONL.ZST")
	write := func(text string) {
		t.Helper()
		if err := os.WriteFile(path, zstdFrame(t, text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(accountingMeta)
	first := make(map[string]archiveOwner)
	if got := archiveOwnerLookup(ctx, nil, first)(path); got != "scope-test" {
		t.Fatalf("unverified owner: %q", got)
	}
	next := make(map[string]archiveOwner)
	if got := archiveOwnerLookup(ctx, first, next)(path); got != "scope-test" || next[path] != first[path] {
		t.Fatalf("owner not retained: %q", got)
	}
	// Keep the compressed size identical so only the prefix distinguishes owners.
	write(strings.Replace(accountingMeta, "scope-test", "other-test", 1))
	info, err := os.Stat(path)
	if err != nil || info.Size() != first[path].size {
		t.Fatalf("expected a same-size replacement: %v, %v", info, err)
	}
	if got := archiveOwnerLookup(ctx, next, make(map[string]archiveOwner))(path); got != "other-test" {
		t.Fatalf("stale owner after replacement: %q", got)
	}
}
