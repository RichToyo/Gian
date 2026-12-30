package proxy

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestStage3_ResolveLocalRuntimeBinaryFindsKimiAndGrokOfficialHomes(t *testing.T) {
	home := t.TempDir()

	kimiBin := filepath.Join(home, ".kimi-code", "bin", "kimi")
	if err := os.MkdirAll(filepath.Dir(kimiBin), 0o755); err != nil {
		t.Fatalf("mkdir kimi dir: %v", err)
	}
	if err := os.WriteFile(kimiBin, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatalf("write kimi bin: %v", err)
	}

	grokBin := filepath.Join(home, ".grok", "bin", "grok")
	if err := os.MkdirAll(filepath.Dir(grokBin), 0o755); err != nil {
		t.Fatalf("mkdir grok dir: %v", err)
	}
	if err := os.WriteFile(grokBin, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatalf("write grok bin: %v", err)
	}

	getenv := func(key string) string {
		switch key {
		case "HOME":
			return home
		case "PATH":
			return "/usr/bin:/bin"
		default:
			return ""
		}
	}

	if got := ResolveLocalRuntimeBinary("kimi", getenv); got != kimiBin {
		t.Fatalf("ResolveLocalRuntimeBinary(kimi) = %q, want %q", got, kimiBin)
	}
	if got := ResolveLocalRuntimeBinary("grok", getenv); got != grokBin {
		t.Fatalf("ResolveLocalRuntimeBinary(grok) = %q, want %q", got, grokBin)
	}
}

func TestStage3_ResolveLocalRuntimeBinaryFindsZCodeBinAndCjs(t *testing.T) {
	dir := t.TempDir()
	zcodeCjs := filepath.Join(dir, "zcode", "agent", "zcode.cjs")
	if err := os.MkdirAll(filepath.Dir(zcodeCjs), 0o755); err != nil {
		t.Fatalf("mkdir zcode dir: %v", err)
	}
	if err := os.WriteFile(zcodeCjs, []byte("console.log('0.18.4')\n"), 0o644); err != nil {
		t.Fatalf("write zcode.cjs: %v", err)
	}
	t.Setenv("GIAN_NODE_BIN", "/bin/sh")
	if IsLocalRuntimeEntry("zcode", zcodeCjs) {
		t.Fatal("bare script without Runtime metadata reported ready")
	}
	source, err := os.ReadFile("../../../proxies/zcode-proxy/src/runtime/source.json")
	if err != nil {
		t.Fatal(err)
	}
	var pin struct{ ProtocolEntrypointSHA256 string }
	if err := json.Unmarshal(source, &pin); err != nil {
		t.Fatal(err)
	}
	integration, err := json.Marshal(map[string]any{
		"schemaVersion": 1, "upstreamEntrypointSha256": pin.ProtocolEntrypointSHA256,
		"integratedEntrypointSha256": strings.Repeat("a", 64), "catalogProjectionSha256": strings.Repeat("b", 64),
	})
	if err != nil {
		t.Fatal(err)
	}
	for path, body := range map[string]string{
		"agent/provider/zcode-builtin.json": "{}",
		"gian-source.json":                  string(source),
		"gian-integration.json":             string(integration),
	} {
		file := filepath.Join(dir, "zcode", path)
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	if got := ResolveLocalRuntimeBinary("com.zhipu.zcode", func(k string) string {
		if k == "ZCODE_CJS" {
			return zcodeCjs
		}
		return ""
	}); got != zcodeCjs {
		t.Fatalf("ResolveLocalRuntimeBinary(zcode via ZCODE_CJS) = %q, want %q", got, zcodeCjs)
	}
	if got := ResolveLocalRuntimeBinary("zcode", func(k string) string {
		if k == "ZCODE_BIN" {
			return zcodeCjs
		}
		return ""
	}); got != zcodeCjs {
		t.Fatalf("ResolveLocalRuntimeBinary(zcode via ZCODE_BIN) = %q, want %q", got, zcodeCjs)
	}
}
