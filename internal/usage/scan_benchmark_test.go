package usage

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/zJay26/codex-usage/internal/model"
	"github.com/zJay26/codex-usage/internal/store"
)

// BenchmarkWarmScan exercises the full incremental scanner, including discovery,
// prefix verification, metadata checks and writes. No external data is used.
// go test ./internal/usage -run '^$' -bench '^BenchmarkWarmScan$' -benchtime=5x -benchmem
func BenchmarkWarmScan(b *testing.B) {
	const files = 10_000
	ctx := context.Background()
	home := b.TempDir()
	dir := filepath.Join(home, "sessions")
	if err := os.Mkdir(dir, 0700); err != nil {
		b.Fatal(err)
	}
	var active string
	for i := range files {
		id := fmt.Sprintf("bench-%05d", i)
		active = filepath.Join(dir, id+".jsonl")
		data := fmt.Sprintf(`{"type":"session_meta","payload":{"id":%q}}`, id) + "\n" + accountingTurn("one") + accountingToken(10, 10)
		if err := os.WriteFile(active, []byte(data), 0600); err != nil {
			b.Fatal(err)
		}
	}
	st, err := store.Open(filepath.Join(home, "bench.sqlite"))
	if err != nil {
		b.Fatal(err)
	}
	defer st.Close()
	scanner := Scanner{Store: st}
	homes := []string{home}
	if r, err := scanner.Scan(ctx, homes, false); err != nil || r.EventsInserted != files {
		b.Fatalf("initial scan: %+v %v", r, err)
	}
	var n int64
	for b.Loop() {
		b.StopTimer()
		n++
		f, err := os.OpenFile(active, os.O_APPEND|os.O_WRONLY, 0600)
		if err != nil {
			b.Fatal(err)
		}
		if _, err := f.WriteString(accountingToken(10+n, 1)); err != nil {
			b.Fatal(err)
		}
		if err := f.Close(); err != nil {
			b.Fatal(err)
		}
		b.StartTimer()
		r, err := scanner.Scan(ctx, homes, false)
		if err != nil || r.Files != files || r.EventsInserted != 1 || r.Records != 1 || r.Warnings != 0 {
			b.Fatalf("incremental scan: %+v %v", r, err)
		}
	}
	if x, err := st.Summary(ctx, model.Filter{}); err != nil || x.GrandTotal != 10*files+n {
		b.Fatalf("after %d appends: %+v %v", n, x, err)
	}
}
