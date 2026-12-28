package server

import (
	"database/sql"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/zJay26/codex-usage/internal/store"
)

// BenchmarkDashboardHTTP exercises the real handlers, SQL, pricing and JSON
// serialization. Recreate the server (but not the DB) for cold response caches.
func BenchmarkDashboardHTTP(b *testing.B) {
	path := filepath.Join(b.TempDir(), "benchmark.sqlite")
	st, err := store.Open(path)
	if err != nil {
		b.Fatal(err)
	}
	defer st.Close()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		b.Fatal(err)
	}
	defer db.Close()
	count := 100000
	if os.Getenv("CODEX_USAGE_BENCH_MILLION") == "1" {
		count = 1000000
	}
	if _, err = db.Exec(`WITH RECURSIVE r(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM r WHERE i<9999)
 INSERT INTO sessions(session_id,title,parent_session_id)
 SELECT printf('s-%05d',i),'Synthetic test '||i,CASE WHEN i%5=0 THEN '' ELSE printf('s-%05d',i-i%5) END FROM r`); err != nil {
		b.Fatal(err)
	}
	if _, err = db.Exec(`WITH RECURSIVE r(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM r WHERE i<?)
 INSERT INTO usage_events(id,usage_at,observed_at,local_date,machine_id,session_id,model,service_mode,provenance,confidence,input_tokens,cached_input_tokens,output_tokens,total_tokens)
 SELECT 'evt-'||i,1780000000+i,1780000000+i,date(1780000000+i,'unixepoch'),'m',printf('s-%05d',i%10000),'gpt-6.3-astra',CASE WHEN i%7=0 THEN 'fast' ELSE 'standard' END,'session_jsonl','exact',1000,200,200,1200 FROM r`, count); err != nil {
		b.Fatal(err)
	}
	for _, route := range []string{"session-tree?limit=20", "summary", "timeseries?bucket=day", "cost-estimate?cost_basis=codex_fast_weighted", "breakdown?dimension=model"} {
		for _, cold := range []bool{true, false} {
			b.Run(fmt.Sprintf("%s/cold=%v", route, cold), func(b *testing.B) {
				srv := (&Server{Store: st}).Handler()
				request := httptest.NewRequest("GET", "/api/v1/"+route, nil)
				run := func() {
					w := httptest.NewRecorder()
					srv.ServeHTTP(w, request)
					if w.Code != 200 || w.Body.Len() < 120 {
						b.Fatalf("HTTP %d %s", w.Code, w.Body.String())
					}
				}
				run()
				b.ResetTimer()
				b.ReportAllocs()
				for i := 0; i < b.N; i++ {
					if cold {
						srv = (&Server{Store: st}).Handler()
					}
					run()
				}
			})
		}
	}
}
