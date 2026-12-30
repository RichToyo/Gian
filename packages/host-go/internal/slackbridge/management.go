package slackbridge

import (
	"context"
	"slices"
	"strings"
	"time"
)

// Only expose allowlisted diagnostics. Missing credentials and unverified
// permissions are independent of the installed app's manifest.
type PrimaryAudit struct {
	AppID            string        `json:"appId,omitempty"`
	Diff             *ManifestDiff `json:"diff,omitempty"`
	ErrorCode        string        `json:"errorCode,omitempty"`
	Missing          []string      `json:"missingCredentials"`
	UpgradeNeeded    bool          `json:"upgradeNeeded"`
	ReinstallPending bool          `json:"reinstallPending,omitempty"`
}

func appIDFromToken(token string) string {
	parts := strings.SplitN(token, "-", 4)
	if len(parts) == 4 && parts[0] == "xapp" && appIDPattern.MatchString(parts[2]) {
		return parts[2]
	}
	return ""
}

func (a PrimaryAudit) status(t TokenBundle) PrimaryAudit {
	if a.AppID == "" {
		a.AppID = appIDFromToken(t.PrimaryAppToken)
	}
	a.Missing = []string{}
	for _, field := range []struct{ name, value string }{
		{"configurationToken", t.ConfigurationToken}, {"refreshToken", t.RefreshToken},
		{"primaryAppToken", t.PrimaryAppToken}, {"primaryBotToken", t.PrimaryBotToken}, {"primaryUserToken", t.PrimaryUserToken},
	} {
		if field.value == "" {
			a.Missing = append(a.Missing, field.name)
		}
	}
	a.ReinstallPending = t.PrimaryReinstall.forApp(a.AppID)
	// Older clients derive readiness from diff.needs_update alone. Keep
	// genuine drift visible, but withhold a clean diff until OAuth catches up.
	if a.ReinstallPending && a.Diff != nil && !a.Diff.NeedsUpdate {
		a.Diff = nil
	}
	a.UpgradeNeeded = a.ReinstallPending || len(a.Missing) > 0 || (a.Diff != nil && a.Diff.NeedsUpdate)
	return a
}

// An explicit audit can always refresh the snapshot. Avoid waiting for a
// configuration writer from a workspace worker that the writer may stop.
func (m *Manager) auditPrimary(ctx context.Context) {
	if !m.writeMu.TryLock() {
		return
	}
	defer m.writeMu.Unlock()
	m.mu.RLock()
	id := appIDFromToken(m.tokens.PrimaryAppToken)
	ready := id != "" && m.tokens.ConfigurationToken != "" && m.audit.Diff == nil
	m.mu.RUnlock()
	if ready {
		_, _ = m.onboardLocked(ctx, "audit", "primary", id)
	}
}

type ManagementWarning struct {
	Operation string `json:"operation"`
	Target    string `json:"target"`
	Code      string `json:"code"`
	At        string `json:"at"`
}

func (m *Manager) managementResult(op, target string, err error) string {
	code := ClassifyErrorCode(err)
	m.mu.Lock()
	defer m.mu.Unlock()
	target = SanitizeString(target)
	// A retry refreshes one reason. Success resolves every reason for this
	// operation and target, leaving failures on other edits intact.
	m.warnings = slices.DeleteFunc(m.warnings, func(w ManagementWarning) bool {
		return w.Operation == op && w.Target == target && (err == nil || w.Code == code)
	})
	if err != nil {
		w := ManagementWarning{Operation: op, Target: target, Code: code, At: time.Now().UTC().Format(time.RFC3339Nano)}
		m.warnings = slices.Insert(m.warnings, 0, w)
		m.logger.Warn("Slack management sync failed", "operation", op, "code", code)
	}
	return code
}
