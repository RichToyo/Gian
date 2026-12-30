package proxy

// FrontCapability separates what the proxy advertised from what the Host
// permits. An unknown or contradictory report is never proof of isolation.
type FrontCapability struct {
	Enforcement string `json:"enforcement"`
	Eligible    bool   `json:"eligible"`
}

// FrontTier is a policy requirement, never evidence that this agent meets it.
func FrontTier(provider string) string {
	switch CanonicalProviderID(provider) {
	case "claude":
		return "strict"
	case "codex", "io.gian.antigravity", "kimi":
		return "best_effort"
	}
	return ""
}

func InspectFront(provider string, caps map[string]int) FrontCapability {
	var c FrontCapability
	switch {
	case caps[CapHostOnlyStrict] == 1 && caps[CapHostOnlyBestEffort] == 0:
		c.Enforcement = "strict"
	case caps[CapHostOnlyBestEffort] == 1 && caps[CapHostOnlyStrict] == 0:
		c.Enforcement = "best_effort"
	default:
		return c
	}
	c.Eligible = c.Enforcement == FrontTier(provider) && caps[CapToolProfile] == 1 &&
		caps[CapIntegrationMCPStreamHTTP] > 0 && ValidateCapabilities(caps) == nil
	return c
}
