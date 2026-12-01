//go:build !unix && !windows

package config

import "os"

// Platforms without a native service use the in-process configuration lock.
func lockConfigFile(_ *os.File) error { return nil }
