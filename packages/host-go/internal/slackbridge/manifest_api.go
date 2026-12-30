package slackbridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"slices"
)

// ManifestDiff is an allowlist: never include arbitrary exported content or credentials.
type ManifestDiff struct {
	MissingUserScopes []string `json:"missing_user_scopes"`
	MissingScopes     []string `json:"missing_scopes"`
	MissingEvents     []string `json:"missing_events"`
	SocketMode        bool     `json:"socket_mode_enabled"`
	Messages          bool     `json:"messages_tab_enabled"`
	ReadOnly          bool     `json:"messages_tab_read_only_enabled"`
	NeedsUpdate       bool     `json:"needs_update"`
}

type AppReport struct {
	ReinstallPending bool          `json:"reinstall_pending,omitempty"`
	OK               bool          `json:"ok"`
	AppID            string        `json:"app_id,omitempty"`
	GeneralURL       string        `json:"general_url,omitempty"`
	OAuthURL         string        `json:"oauth_url,omitempty"`
	NextSteps        string        `json:"next_steps,omitempty"`
	Summary          string        `json:"summary,omitempty"`
	Diff             *ManifestDiff `json:"diff,omitempty"`
}

func appLinks(id string) AppReport {
	base := "https://api.slack.com/apps/" + id
	return AppReport{OK: true, AppID: id, GeneralURL: base + "/general", OAuthURL: base + "/oauth",
		NextSteps: "Generate an app-level token with connections:write on General, install or reinstall on OAuth, then run slack.bot.configure."}
}

func missing(required, actual []string) []string {
	out := []string{}
	for _, s := range required {
		if !slices.Contains(actual, s) {
			out = append(out, s)
		}
	}
	return out
}

func auditManifest(want, got SlackAppManifest) ManifestDiff {
	home := got.Features.AppHome
	d := ManifestDiff{
		MissingUserScopes: missing(want.OAuthConfig.Scopes.User, got.OAuthConfig.Scopes.User),
		MissingScopes:     missing(want.OAuthConfig.Scopes.Bot, got.OAuthConfig.Scopes.Bot),
		MissingEvents:     missing(want.Settings.EventSubscriptions.BotEvents, got.Settings.EventSubscriptions.BotEvents),
		SocketMode:        got.Settings.SocketModeEnabled, Messages: home.MessagesTabEnabled, ReadOnly: home.MessagesTabReadOnlyEnabled,
	}
	d.NeedsUpdate = len(d.MissingScopes)+len(d.MissingUserScopes)+len(d.MissingEvents) > 0 || !d.SocketMode || !d.Messages || d.ReadOnly || got.Features.BotUser.DisplayName == ""
	return d
}

func object(parent map[string]any, key string) map[string]any {
	child, _ := parent[key].(map[string]any)
	if child == nil {
		child = map[string]any{}
		parent[key] = child
	}
	return child
}

// Slack replaces the complete manifest. Keep unrelated settings, user scopes,
// app branding, redirects and unrecognized fields from the current export.
func repairManifest(raw json.RawMessage, want, got SlackAppManifest, diff ManifestDiff) (string, error) {
	var app map[string]any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&app); err != nil || app == nil || got.DisplayInformation.Name == "" {
		return "", errors.New("incomplete Slack app export")
	}
	features := object(app, "features")
	if got.Features.BotUser.DisplayName == "" {
		features["bot_user"] = want.Features.BotUser
	}
	home := object(features, "app_home")
	home["messages_tab_enabled"] = true
	home["messages_tab_read_only_enabled"] = false
	settings := object(app, "settings")
	settings["socket_mode_enabled"] = true
	object(settings, "event_subscriptions")["bot_events"] = append(got.Settings.EventSubscriptions.BotEvents, diff.MissingEvents...)
	scopes := object(object(app, "oauth_config"), "scopes")
	if len(diff.MissingUserScopes) > 0 {
		scopes["user"] = append(got.OAuthConfig.Scopes.User, diff.MissingUserScopes...)
	}
	scopes["bot"] = append(got.OAuthConfig.Scopes.Bot, diff.MissingScopes...)
	out, err := json.Marshal(app)
	return string(out), err
}

// OnboardApp shares the authenticated HTTP and owner-DM paths. Deletion is
// intentionally unavailable here. Validation is mandatory before each write.
func (m *Manager) OnboardApp(ctx context.Context, action, botID, appID string) (AppReport, error) {
	var zero AppReport
	if (action != "create" && action != "audit" && action != "update" && action != "validate") ||
		(action == "create" && appID != "") || ((action == "audit" || action == "update" || appID != "") && !appIDPattern.MatchString(appID)) {
		return zero, &ValidationError{Message: "invalid Slack app request"}
	}
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	return m.onboardLocked(ctx, action, botID, appID)
}

func (m *Manager) onboardLocked(ctx context.Context, action, botID, appID string) (report AppReport, err error) {
	var zero AppReport
	var canonical ManifestResponse
	var diff ManifestDiff
	var pending bool
	const reinstallSteps = "Reinstall the primary app on OAuth and save the bot and user tokens in Slack Bridge settings."
	primary := botID == "primary" && (action == "audit" || action == "update")
	if primary {
		m.mu.RLock()
		id := appIDFromToken(m.tokens.PrimaryAppToken)
		pending = m.tokens.PrimaryReinstall.forApp(appID)
		m.mu.RUnlock()
		if id != "" && id != appID {
			return zero, &ValidationError{Message: "primary app ID mismatch"}
		}
		canonical, err = GeneratePrimaryManifest()
		defer func() {
			m.mu.Lock()
			defer m.mu.Unlock()
			m.audit = PrimaryAudit{AppID: appID, Diff: report.Diff, ErrorCode: ClassifyErrorCode(err)}
		}()
	} else {
		canonical, err = m.GenerateManifest(botID)
	}
	if err != nil {
		return zero, &ValidationError{Message: "valid local bot required"}
	}
	form := url.Values{}
	if appID != "" {
		form.Set("app_id", appID)
	}
	manifest := canonical.ManifestJSON
	if action == "audit" || action == "update" {
		var export struct {
			Manifest json.RawMessage `json:"manifest"`
		}
		if err := m.callManifestLocked(ctx, "export", form, &export); err != nil {
			return zero, err
		}
		var got SlackAppManifest
		if json.Unmarshal(export.Manifest, &got) != nil || got.DisplayInformation.Name == "" {
			return zero, errors.New("invalid Slack manifest export")
		}
		diff = auditManifest(canonical.Manifest, got)
		if action == "audit" {
			result := appLinks(appID)
			if primary {
				result.NextSteps = "The primary manifest is up to date."
				if pending {
					result.ReinstallPending = true
					result.NextSteps = reinstallSteps
				}
			}
			result.Diff = &diff
			if diff.NeedsUpdate {
				result.NextSteps = "Review missing permissions and run slack.app.update before installation."
			}
			return result, nil
		}
		manifest, err = repairManifest(export.Manifest, canonical.Manifest, got, diff)
		if err != nil {
			return zero, err
		}
	}
	form.Set("manifest", manifest)
	if err := m.callManifestLocked(ctx, "validate", form, nil); err != nil {
		return zero, err
	}
	if action == "validate" {
		return AppReport{OK: true}, nil
	}
	var result struct {
		AppID              string `json:"app_id"`
		PermissionsUpdated bool   `json:"permissions_updated"`
	}
	if err := m.callManifestLocked(ctx, action, form, &result); err != nil {
		return zero, err
	}
	if action == "create" {
		appID = result.AppID
	}
	if !appIDPattern.MatchString(appID) || (result.AppID != "" && result.AppID != appID) {
		return zero, errors.New("invalid Slack app response")
	}
	report = appLinks(appID)
	if primary {
		report.ReinstallPending, err = m.recordReinstall(appID, diff, result.PermissionsUpdated)
		if err != nil {
			return zero, err
		}
		repaired := auditManifest(canonical.Manifest, canonical.Manifest)
		report.Diff = &repaired
		report.NextSteps = "The primary manifest is up to date."
		if report.ReinstallPending {
			report.NextSteps = reinstallSteps
		}
	}
	report.Summary = fmt.Sprintf("Socket Mode and writable App Home Messages enabled; includes %d required bot scopes and %d bot events.",
		len(canonical.Manifest.OAuthConfig.Scopes.Bot), len(canonical.Manifest.Settings.EventSubscriptions.BotEvents))
	return report, nil
}
