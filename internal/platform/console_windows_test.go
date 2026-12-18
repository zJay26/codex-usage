package platform

import (
	"os"
	"os/exec"
	"syscall"
	"testing"

	"golang.org/x/sys/windows"
)

// Exercise the fresh console Windows allocates for a desktop launch without
// opening a browser or accessing any user state on the CI runner.
func TestOwnConsole(t *testing.T) {
	const child = "CODEX_USAGE_TEST_NEW_CONSOLE"
	if os.Getenv(child) == "1" {
		if !OwnConsole() {
			t.Fatal("did not detect the new console")
		}
		return
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe, "-test.run=^TestOwnConsole$")
	cmd.Env = append(os.Environ(), child+"=1")
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NEW_CONSOLE, HideWindow: true}
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("new console: %v %s", err, out)
	}
}
