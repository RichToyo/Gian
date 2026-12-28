package catalog

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestActiveTreeVerification(t *testing.T) {
	mgr, rt := installedRuntime(t)
	plugin, err := mgr.ActivePlugin("codex")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.ActiveRuntimeForPlugin("codex"); err != nil {
		t.Fatal(err)
	}
	inventory := func(kind string) *treeStat {
		slot, ok := mgr.verifiedTrees.Load([2]string{"codex", kind})
		if !ok {
			t.Fatalf("%s verification not cached", kind)
		}
		return &slot.(*verifiedTree).files[0]
	}
	p, r := inventory("proxy"), inventory("runtime")
	var wg sync.WaitGroup
	for range 12 {
		wg.Go(func() {
			if _, err := mgr.ActivePlugin("codex"); err != nil {
				t.Error(err)
			}
			if _, err := mgr.ActiveRuntimeForPlugin("codex"); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	if p != inventory("proxy") || r != inventory("runtime") {
		t.Fatal("status reads repeated full verification")
	}
	// A rewritten active pointer must not reuse the prior verification.
	pointer := filepath.Join(mgr.dataDir, "runtimes", "by-plugin", "codex.json")
	raw, err := os.ReadFile(pointer)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(pointer, append(raw, ' '), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = mgr.ActiveRuntimeForPlugin("codex"); err != nil {
		t.Fatal(err)
	}
	if r == inventory("runtime") {
		t.Fatal("reused old generation inventory")
	}
	for _, path := range []string{rt.EntryPath, plugin.EntryPath} {
		original, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		write := func(path string, data []byte) {
			t.Helper()
			if err := os.WriteFile(path, data, 0755); err != nil {
				t.Fatal(err)
			}
		}
		for _, mode := range []string{"modify", "replace", "truncate", "remove"} {
			if _, err := mgr.ActiveRuntimeForPlugin("codex"); err != nil {
				t.Fatal(err)
			}
			info, err := os.Stat(path)
			if err != nil {
				t.Fatal(err)
			}
			switch mode {
			case "modify":
				write(path, make([]byte, len(original)))
			case "replace":
				write(path+".other", make([]byte, len(original)))
				if err := os.Rename(path+".other", path); err != nil {
					t.Fatal(err)
				}
				if err := os.Chtimes(path, time.Now(), info.ModTime()); err != nil {
					t.Fatal(err)
				}
			case "truncate":
				write(path, nil)
			case "remove":
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := mgr.ActiveRuntimeForPlugin("codex"); err == nil {
				t.Fatalf("missed %s: %s", mode, path)
			}
			write(path, original)
		}
	}
}

func TestLaunchVerificationIgnoresStatusInventory(t *testing.T) {
	for _, kind := range []string{"proxy", "runtime"} {
		t.Run(kind, func(t *testing.T) {
			mgr, rt := installedRuntime(t)
			plugin, err := mgr.ActivePlugin("codex")
			if err != nil {
				t.Fatal(err)
			}
			if _, err := mgr.ActiveRuntimeForPlugin("codex"); err != nil {
				t.Fatal(err)
			}
			path := rt.EntryPath
			if kind == "proxy" {
				path = plugin.EntryPath
			}
			if err := os.WriteFile(path, []byte("invalid"), 0755); err != nil {
				t.Fatal(err)
			}
			// Simulate an indistinguishable stat snapshot. Launch must still rehash.
			slot, _ := mgr.verifiedTrees.Load([2]string{"codex", kind})
			tree := slot.(*verifiedTree)
			tree.files, err = snapshotTree(tree.dir)
			if err != nil {
				t.Fatal(err)
			}
			if kind == "proxy" {
				if _, err := mgr.VerifyActivePlugin("codex"); err == nil {
					t.Fatal("trusted proxy status at launch")
				}
			}
			if _, err := mgr.VerifyActiveRuntimeForPlugin("codex"); err == nil {
				t.Fatal("trusted runtime status at launch")
			}
		})
	}
}

func TestTreeScopeSwitchAndDeepCheck(t *testing.T) {
	dir := t.TempDir()
	scope := verificationScope{cache: &sync.Map{}, plugin: "codex"}
	checks := 0
	verify := func() error { checks++; return nil }
	for _, generation := range []byte{1, 1, 2, 2, 1} {
		scope.generation[0] = generation
		if err := scope.check("runtime", dir, "digest", verify); err != nil {
			t.Fatal(err)
		}
	}
	if checks != 3 {
		t.Fatalf("expected three generation changes, got %d", checks)
	}
	scope.cache = nil
	if err := scope.check("runtime", dir, "digest", verify); err != nil || checks != 4 {
		t.Fatalf("deep check skipped: %v", err)
	}
}

func BenchmarkRuntimeVerification(b *testing.B) {
	dir := b.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "cli"), make([]byte, 16<<20), 0755); err != nil {
		b.Fatal(err)
	}
	digest, err := ComputeDirectoryFingerprint(dir, true)
	if err != nil {
		b.Fatal(err)
	}
	verify := func() error {
		got, err := ComputeDirectoryFingerprint(dir, true)
		if got != digest || err != nil {
			b.Fatalf("fingerprint: %v", err)
		}
		return nil
	}
	for _, name := range []string{"deep", "status"} {
		b.Run(name, func(b *testing.B) {
			scope := verificationScope{}
			if name == "status" {
				scope.cache = &sync.Map{}
			}
			if err := scope.check("runtime", dir, digest, verify); err != nil {
				b.Fatal(err)
			}
			for b.Loop() {
				if err := scope.check("runtime", dir, digest, verify); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
