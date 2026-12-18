package app

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zJay26/codex-usage/internal/cliui"
	"github.com/zJay26/codex-usage/internal/config"
	"github.com/zJay26/codex-usage/internal/platform"
)

func TestPortableLifecycle(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CODEX_USAGE_HOME", filepath.Join(root, "state"))
	t.Setenv("CODEX_HOME", filepath.Join(root, "codex"))
	paths, err := config.ResolvePaths()
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	if _, err := config.Update(paths, func(cfg *config.Config) { cfg.Port = port }); err != nil {
		t.Fatal(err)
	}
	base := fmt.Sprintf("http://127.0.0.1:%d", port)
	var output bytes.Buffer
	c := CLI{Stdout: &output, Stderr: &output, locale: cliui.English}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	opened := make(chan string, 1)
	done := make(chan error, 1)
	go func() {
		done <- c.serve(ctx, "portable", nil, func(url string) error {
			opened <- url
			return errors.New("no default browser")
		})
	}()
	select {
	case url := <-opened:
		if url != base {
			t.Fatalf("opened %q", url)
		}
	case err := <-done:
		t.Fatalf("server stopped at startup: %v", err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if err := waitUpdateHealth(base+"/healthz", Version); err != nil {
		t.Fatal(err)
	}
	// A second invocation opens the same dashboard and exits independently.
	second := CLI{Stdout: io.Discard, Stderr: io.Discard}
	var reopened string
	if err := second.serve(ctx, "portable", nil, func(url string) error {
		reopened = url
		return nil
	}); err != nil || reopened != base || !sameService(paths.StateDir, base) {
		t.Fatalf("reuse: URL %q, err %v", reopened, err)
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(output.String(), "Open "+base+" manually") {
		t.Fatalf("missing browser fallback: %s", output.String())
	}
	for _, path := range []string{paths.InstalledEXE, filepath.Join(paths.StateDir, "codex-usage.pid"),
		filepath.Join(paths.StateDir, "codex-usage-start.vbs"), filepath.Join(paths.StateDir, ".codex-usage-install.json")} {
		if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("unexpected installation or stale PID at %s: %v", path, err)
		}
	}
	if _, err := os.Stat(paths.Database); err != nil {
		t.Fatal(err)
	}
}

func TestPortableRefusesUnrelatedListeners(t *testing.T) {
	dir := t.TempDir()
	cleanup, err := platform.WritePID(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	for _, body := range []string{`{"ok":true}`, `{"ok":true,"app":"codex-usage","pid":-1}`} {
		foreign := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			io.WriteString(w, body)
		}))
		defer foreign.Close()
		if sameService(dir, foreign.URL) {
			t.Fatalf("accepted unrelated listener %s", body)
		}
	}
}

func TestPortableRejectsExtraArguments(t *testing.T) {
	code, _, stderr := runCLIForLocaleTest(t, "--lang", "en", "portable", "install")
	if code == 0 || !strings.Contains(stderr, "portable takes no arguments") {
		t.Fatalf("code=%d stderr=%q", code, stderr)
	}
}
