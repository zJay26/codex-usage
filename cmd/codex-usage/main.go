package main

import (
	"fmt"
	"os"

	"github.com/zJay26/codex-usage/internal/app"
	"github.com/zJay26/codex-usage/internal/platform"
)

func main() {
	args := os.Args[1:]
	desktop := len(args) == 0 && platform.OwnConsole()
	if desktop {
		args = []string{"portable"}
	}
	code := (app.CLI{Stdout: os.Stdout, Stderr: os.Stderr}).Run(args)
	if desktop && code != 0 {
		fmt.Fprintln(os.Stderr, "Press Enter to close / 按回车键关闭")
		_, _ = fmt.Scanln()
	}
	os.Exit(code)
}
