package slackbridge

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

var appIDPattern = regexp.MustCompile(`^A[A-Z0-9_]{2,31}$`)

type appTokens struct {
	Configuration string `json:"access_token"`
	Refresh       string `json:"refresh_token"`
	ExpiresAt     int64  `json:"expires_at"`
	TeamID        string `json:"team_id,omitempty"`
}

// All writers, including the legacy /apps/tokens route, hold writeMu until
// both the sealed bundle and the in-memory snapshot have been replaced.
func (m *Manager) saveAppTokens(pair appTokens, rotatedAt int64) error {
	bundle, err := m.secrets.Update(func(b *TokenBundle) error {
		b.ConfigurationToken = pair.Configuration
		b.RefreshToken = pair.Refresh
		b.ConfigExpiresAt = pair.ExpiresAt
		b.ConfigTeamID = pair.TeamID
		b.ConfigRotatedAt = rotatedAt
		return nil
	})
	if err == nil {
		m.mu.Lock()
		if rotatedAt == 0 {
			m.audit = PrimaryAudit{}
		}
		m.tokens = bundle
		m.mu.Unlock()
	}
	return err
}

func (m *Manager) handleAppTokens(w http.ResponseWriter, r *http.Request) {
	var p struct {
		Configuration *string `json:"configurationToken"`
		Refresh       *string `json:"refreshToken"`
	}
	if decodeJSONBody(r, false, &p) != nil || p.Configuration == nil || p.Refresh == nil {
		m.writeAPIError(w, &ValidationError{Message: "supply both configurationToken and refreshToken"})
		return
	}
	pair := appTokens{Configuration: strings.TrimSpace(*p.Configuration), Refresh: strings.TrimSpace(*p.Refresh)}
	if pair != (appTokens{}) && !pair.valid() {
		m.writeAPIError(w, &ValidationError{Message: "invalid Slack configuration token pair"})
		return
	}
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	if err := m.saveAppTokens(pair, 0); err != nil {
		m.writeAPIError(w, err)
		return
	}
	writeJSONResponse(w, 200, m.Status(r.Context()))
}

// Callers hold writeMu across the complete operation, including preflight,
// rotation and the single retry. Never replay an ambiguous transport failure.
func (m *Manager) callManifestLocked(ctx context.Context, action string, form url.Values, out any) error {
	m.mu.RLock()
	token, expires := m.tokens.ConfigurationToken, m.tokens.ConfigExpiresAt
	m.mu.RUnlock()
	if token == "" {
		return &ValidationError{Message: "configuration token required"}
	}
	nearExpiry := expires > 0 && expires <= time.Now().Add(15*time.Minute).Unix()
	if nearExpiry {
		var err error
		token, err = m.rotateLocked(ctx)
		if err != nil {
			return err
		}
	}
	client := m.primaryClient()
	method := "apps.manifest." + action
	err := client.callForm(ctx, method, token, form, out)
	var api *SlackAPIError
	if nearExpiry || !errors.As(err, &api) || (api.Code != "token_expired" && api.Code != "invalid_auth" && api.Code != "expired_token") {
		return err
	}
	token, err = m.rotateLocked(ctx)
	if err != nil {
		return err
	}
	return client.callForm(ctx, method, token, form, out)
}

func (m *Manager) handleManifestAction(w http.ResponseWriter, r *http.Request, action string) {
	var body struct {
		BotID   string `json:"botId"`
		AppID   string `json:"appId"`
		Confirm string `json:"confirmAppId"`
	}
	if decodeJSONBody(r, false, &body) != nil {
		m.writeAPIError(w, &ValidationError{Message: "invalid Slack app request"})
		return
	}
	if action == "delete" {
		if !appIDPattern.MatchString(body.AppID) || body.Confirm != body.AppID {
			m.writeAPIError(w, &ValidationError{Message: "deletion requires confirmAppId equal to appId"})
			return
		}
		m.writeMu.Lock()
		defer m.writeMu.Unlock()
		if err := m.callManifestLocked(r.Context(), action, url.Values{"app_id": {body.AppID}}, nil); err != nil {
			m.onboardingError(w, err)
			return
		}
		writeJSONResponse(w, 200, map[string]any{"ok": true, "appId": body.AppID, "status": "deleted"})
		return
	}
	report, err := m.OnboardApp(r.Context(), action, body.BotID, body.AppID)
	if err != nil {
		m.onboardingError(w, err)
		return
	}
	if action == "validate" || action == "audit" {
		writeJSONResponse(w, 200, report)
		return
	}
	// Preserve the existing installUrl contract while exposing the precise OAuth page.
	response := map[string]any{
		"ok": true, "appId": report.AppID, "status": "install_required",
		"installUrl":  "https://api.slack.com/apps/" + report.AppID + "/install-on-team",
		"appTokenUrl": report.GeneralURL, "oauthUrl": report.OAuthURL, "nextSteps": report.NextSteps, "summary": report.Summary,
	}
	if action == "update" && body.BotID == "primary" {
		response["reinstallPending"] = report.ReinstallPending
		if !report.ReinstallPending {
			response["status"] = "updated"
		}
	}
	writeJSONResponse(w, 200, response)
}

func (m *Manager) onboardingError(w http.ResponseWriter, err error) {
	var invalid *ValidationError
	if errors.As(err, &invalid) {
		m.writeAPIError(w, invalid)
		return
	}
	writeJSONResponse(w, 502, map[string]string{"code": "SLACK_API_ERROR", "error": "Slack onboarding failed", "errorCode": ClassifyErrorCode(err)})
}
