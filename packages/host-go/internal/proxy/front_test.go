package proxy

import "testing"

func TestFrontEnforcement(t *testing.T) {
	for _, family := range []string{"claude", "codex", "io.gian.antigravity", "antigravity", "kimi", "grok", "dsh", "zcode", "minimax", "pi", "other"} {
		for _, tier := range []string{"strict", "best_effort", "both", "none"} {
			caps := map[string]int{CapToolProfile: 1, CapIntegrationMCPStreamHTTP: 1}
			if tier == "strict" || tier == "both" {
				caps[CapHostOnlyStrict] = 1
			}
			if tier == "best_effort" || tier == "both" {
				caps[CapHostOnlyBestEffort] = 1
			}
			got := InspectFront(family, caps)
			want := tier == "strict" && family == "claude" || tier == "best_effort" &&
				(family == "codex" || family == "io.gian.antigravity" || family == "antigravity" || family == "kimi")
			report := tier
			if tier == "both" || tier == "none" {
				report = ""
			}
			if got.Eligible != want || got.Enforcement != report {
				t.Errorf("%s %s: %+v", family, tier, got)
			}
			delete(caps, CapIntegrationMCPStreamHTTP)
			if InspectFront(family, caps).Eligible {
				t.Fatal("missing MCP")
			}
			caps[CapIntegrationMCPStreamHTTP] = 1
			delete(caps, CapToolProfile)
			if InspectFront(family, caps).Eligible {
				t.Fatal("missing tool profile")
			}
		}
	}
}
