package proxy

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPiSystemSelection(t *testing.T) {
	home := t.TempDir()
	local := filepath.Join(home, ".local", "bin", "pi")
	custom := filepath.Join(home, "bin", "custom")
	path := filepath.Join(home, "tools", "pi")
	env := map[string]string{"HOME": home, "PATH": filepath.Dir(path), "PI_BIN": custom}
	probe := func(want string) {
		t.Helper()
		if got := ResolveLocalRuntimeBinary("works.earendil.pi", func(key string) string { return env[key] }); got != want {
			t.Fatalf("Pi path = %q, want %q", got, want)
		}
	}
	install := func(name, version string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(name), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(name, []byte("#!/bin/sh\n[ \"$1\" = --version ] || exit 1\necho "+version+"\n"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	install(custom, "1.9.99")
	install(path, "1.10.0")
	probe(path)
	install(local, "1.12.0")
	probe(local)
	installPiFork(t, custom, "yes")
	probe(custom)
	if got := ProviderHomeEnvironment("pi", filepath.Join(home, ".pi", "agent"), home); got["PI_CODING_AGENT_DIR"] != "" {
		t.Fatalf("overrode Pi default: %v", got)
	}
	if got := ProviderHomeEnvironment("pi", home, home); got["PI_CODING_AGENT_DIR"] != home {
		t.Fatalf("lost isolated home: %v", got)
	}
}

func installPiFork(t *testing.T, path, mode string) {
	t.Helper()
	script := `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'oh-my-pi branch build'; exit 0; fi
[ "$1 $2" = "--mode rpc" ] || exit 1
[ "$PI_CODING_AGENT_DIR" = "$HOME/agent" ] || exit 1
IFS= read -r request || exit 1
case "$request" in *get_state*) ;; *) exit 1;; esac
echo '{"type":"fork_progress","id":7}'
echo '{"type":"response","id":"wrong","command":"get_state","success":true,"data":{}}'
if [ "` + mode + `" = yes ]; then
  echo '{"type":"response","id":"gian-pi-probe","command":"get_state","success":true,"data":{"sessionId":"fork"}}'
fi
`
	if err := os.WriteFile(path, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
}

func TestPiForkRequiresMatchingRPCState(t *testing.T) {
	dir := t.TempDir()
	env := map[string]string{"HOME": dir, "PATH": dir}
	getenv := func(k string) string { return env[k] }
	custom := filepath.Join(dir, "omp")
	installPiFork(t, custom, "no")
	if HealthyPiBinary(custom, getenv) {
		t.Fatal("accepted mismatched response ID")
	}
	installPiFork(t, custom, "yes")
	if !HealthyPiBinary(custom, getenv) {
		t.Fatal("rejected compatible custom binary")
	}
	alias := filepath.Join(dir, "pi")
	installPiFork(t, alias, "yes")
	if got := ResolveLocalRuntimeBinary("works.earendil.pi", getenv); got != alias {
		t.Fatalf("branded pi alias: %q", got)
	}
}
