package proxy

import (
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

// TestHostP12_GrokHomeEnvSetOnHostSpawn verifies HOST-P1-2:
// BuildProxyChildEnv for grok sets both GIAN_AGENT_HOME and GROK_HOME.
func TestHostP12_GrokHomeEnvSetOnHostSpawn(t *testing.T) {
	dataDir := t.TempDir()
	userHome := t.TempDir()
	grokHome := filepath.Join(dataDir, "homes", "grok", "agent-1")

	env, _, err := BuildProxyChildEnv([]string{"PATH=/usr/bin"}, ProxyEnvOptions{
		PluginID:      "grok",
		PluginDataDir: dataDir,
		UserHome:      userHome,
		AgentHome:     grokHome,
	})
	if err != nil {
		t.Fatalf("BuildProxyChildEnv(grok): %v", err)
	}
	envMap := map[string]string{}
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok {
			envMap[k] = v
		}
	}
	if envMap["GROK_HOME"] != grokHome {
		t.Fatalf("expected GROK_HOME=%q, got %q", grokHome, envMap["GROK_HOME"])
	}
	if envMap["GIAN_AGENT_HOME"] != grokHome {
		t.Fatalf("expected GIAN_AGENT_HOME=%q, got %q", grokHome, envMap["GIAN_AGENT_HOME"])
	}
}

// TestSDKP22_RedactDiagnosticTextUTF8Safe verifies valid UTF-8 truncation at 1024-byte cap.
func TestSDKP22_RedactDiagnosticTextUTF8Safe(t *testing.T) {
	// Construct >1024 bytes where byte 1024 lands inside a 3-byte UTF-8 character.
	raw := "x" + strings.Repeat("\u20ac", 400)
	got := RedactDiagnosticText(raw)
	if !utf8.ValidString(got) {
		t.Fatalf("RedactDiagnosticText produced invalid UTF-8")
	}
	if !strings.HasSuffix(got, "...") {
		t.Fatalf("expected ellipsis suffix on truncated diagnostic")
	}
}
