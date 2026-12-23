package slackbridge

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strings"
)

var appIDPattern = regexp.MustCompile(`^A[A-Z0-9_]{2,31}$`)

type appTokens struct {
	Configuration string `json:"configurationToken"`
	Refresh       string `json:"refreshToken"`
}

func (m *Manager) saveAppTokens(pair appTokens) error {
	bundle, err := m.secrets.Update(func(b *TokenBundle) error {
		b.ConfigurationToken = pair.Configuration
		b.RefreshToken = pair.Refresh
		return nil
	})
	if err == nil {
		m.mu.Lock()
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
	pair := appTokens{strings.TrimSpace(*p.Configuration), strings.TrimSpace(*p.Refresh)}
	if (pair.Configuration != "" || pair.Refresh != "") && (!strings.HasPrefix(pair.Configuration, "xoxe.xoxp-") || !strings.HasPrefix(pair.Refresh, "xoxe-")) {
		m.writeAPIError(w, &ValidationError{Message: "invalid Slack configuration token pair"})
		return
	}
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	if err := m.saveAppTokens(pair); err != nil {
		m.writeAPIError(w, err)
		return
	}
	writeJSONResponse(w, 200, m.Status(r.Context()))
}

// Rotate once, and persist both replacements before retrying a rejected request.
// Never retry ambiguous transport failures, especially on create or delete.
func (m *Manager) callManifest(ctx context.Context, action string, form url.Values, out any) error {
	m.mu.RLock()
	token, refresh := m.tokens.ConfigurationToken, m.tokens.RefreshToken
	m.mu.RUnlock()
	if token == "" {
		return &ValidationError{Message: "configuration token required"}
	}
	client := m.primaryClient()
	method := "apps.manifest." + action
	err := client.callForm(ctx, method, token, form, out)
	var api *SlackAPIError
	if !errors.As(err, &api) || refresh == "" || (api.Code != "token_expired" && api.Code != "invalid_auth" && api.Code != "expired_token") {
		return err
	}
	const rotate = "tooling.tokens.rotate"
	body := url.Values{"refresh_token": {refresh}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, client.apiBase+"/"+rotate, strings.NewReader(body.Encode()))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	var result struct {
		Token   string `json:"token"`
		Refresh string `json:"refresh_token"`
	}
	if err = client.doSlackAPI(req, rotate, &result); err != nil {
		return err
	}
	if result.Token == "" || result.Refresh == "" {
		return errors.New("incomplete Slack rotation response")
	}
	if err = m.saveAppTokens(appTokens{result.Token, result.Refresh}); err != nil {
		return err
	}
	return client.callForm(ctx, method, result.Token, form, out)
}

func (m *Manager) handleManifestAction(w http.ResponseWriter, r *http.Request, action string) {
	var body struct {
		BotID   string `json:"botId"`
		AppID   string `json:"appId"`
		Confirm string `json:"confirmAppId"`
	}
	if decodeJSONBody(r, false, &body) != nil || (action != "create" && !appIDPattern.MatchString(body.AppID)) || (action == "create" && body.AppID != "") || (action == "delete" && body.Confirm != body.AppID) {
		m.writeAPIError(w, &ValidationError{Message: "invalid app request; deletion requires confirmAppId equal to appId"})
		return
	}
	form := url.Values{}
	if action != "create" {
		form.Set("app_id", body.AppID)
	}
	if action != "delete" {
		manifest, err := m.GenerateManifest(body.BotID)
		if err != nil {
			m.writeAPIError(w, err)
			return
		}
		form.Set("manifest", manifest.ManifestJSON)
	}
	// Deliberately ignore credentials returned by Slack on creation.
	var result struct {
		AppID string `json:"app_id"`
	}
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	err := m.callManifest(r.Context(), action, form, &result)
	var invalid *ValidationError
	if errors.As(err, &invalid) {
		m.writeAPIError(w, err)
		return
	}
	if action == "create" {
		body.AppID = result.AppID
	}
	if err != nil || !appIDPattern.MatchString(body.AppID) {
		code := ClassifyErrorCode(err)
		if code == "" {
			code = ErrCodeSlackError
		}
		writeJSONResponse(w, 502, map[string]string{"code": "SLACK_API_ERROR", "error": "Slack app operation failed", "errorCode": code})
		return
	}
	response := map[string]any{"ok": true, "appId": body.AppID, "status": "deleted"}
	if action != "delete" {
		settings := "https://api.slack.com/apps/" + body.AppID
		// Socket Mode manifests do not register an OAuth redirect URL.
		response["installUrl"] = settings + "/install-on-team"
		response["appTokenUrl"] = settings + "/general"
		response["status"] = "install_required"
	}
	writeJSONResponse(w, 200, response)
}
