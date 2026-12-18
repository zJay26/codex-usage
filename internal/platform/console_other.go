//go:build !windows

package platform

// OwnConsole is only used to detect a Windows desktop launch.
func OwnConsole() bool { return false }
