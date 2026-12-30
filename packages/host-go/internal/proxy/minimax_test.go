package proxy

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestMiniMaxHomeAndRuntime(t *testing.T) {
	const id = "io.minimax.code"
	dir := t.TempDir()
	spec, ok := LookupProviderSpec(id)
	if !ok || spec.TerminalHomeEnvVar != "MINIMAX_DATA_DIR" || DefaultProviderHomePath(id, dir) != filepath.Join(dir, ".minimax") || !slices.Equal(spec.LoginArgs, []string{"login"}) {
		t.Fatal("incorrect MiniMax defaults")
	}
	home, err := ResolveManagedHome(dir, id, "test")
	if err != nil {
		t.Fatal(err)
	}
	env := ProviderHomeEnvironment(id, home, dir)
	if env["MINIMAX_DATA_DIR"] != home || env["GIAN_AGENT_HOME"] != home {
		t.Fatal("home not isolated")
	}
	bin := filepath.Join(dir, "mcode")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, env := range []map[string]string{{"MCODE_BIN": bin}, {"PATH": dir}} {
		if ResolveLocalRuntimeBinary(id, func(k string) string { return env[k] }) != bin {
			t.Fatal("mcode not discovered")
		}
	}
}
