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

var (
	teamPattern = regexp.MustCompile(`^T[A-Z0-9_]{1,31}$`)
	tokenBody   = regexp.MustCompile(`^[a-zA-Z0-9_.-]+$`)
)

func validSecret(s, prefix string) bool {
	body, ok := strings.CutPrefix(s, prefix)
	return ok && tokenBody.MatchString(body)
}

func (p appTokens) valid() bool {
	return validSecret(p.Configuration, "xoxe.xoxp-") && validSecret(p.Refresh, "xoxe-") &&
		p.ExpiresAt >= 0 && (p.TeamID == "" || teamPattern.MatchString(p.TeamID))
}

type configStatus struct {
	Configured    bool   `json:"configured"`
	ExpiresAt     int64  `json:"expires_at"`
	LastRotatedAt int64  `json:"last_rotated_at"`
	TeamID        string `json:"team_id,omitempty"`
}

func (m *Manager) configStatus() configStatus {
	m.mu.RLock()
	defer m.mu.RUnlock()
	t := m.tokens
	return configStatus{Configured: t.ConfigurationToken != "" && t.RefreshToken != "",
		ExpiresAt: t.ConfigExpiresAt, LastRotatedAt: t.ConfigRotatedAt, TeamID: t.ConfigTeamID}
}

// Slack returns Unix seconds in exp, not an OAuth expires_in duration.
func (m *Manager) rotateLocked(ctx context.Context) (string, error) {
	m.mu.RLock()
	refresh, team := m.tokens.RefreshToken, m.tokens.ConfigTeamID
	m.mu.RUnlock()
	if refresh == "" {
		return "", &ValidationError{Message: "configuration token pair required"}
	}
	const method = "tooling.tokens.rotate"
	client := m.primaryClient()
	form := url.Values{"refresh_token": {refresh}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, client.apiBase+"/"+method, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	var result struct {
		Token   string `json:"token"`
		Refresh string `json:"refresh_token"`
		Exp     int64  `json:"exp"`
		TeamID  string `json:"team_id"`
	}
	if err := client.doSlackAPI(req, method, &result); err != nil {
		return "", err
	}
	now := time.Now()
	pair := appTokens{Configuration: result.Token, Refresh: result.Refresh, ExpiresAt: result.Exp, TeamID: firstText(result.TeamID, team)}
	if pair.ExpiresAt == 0 {
		pair.ExpiresAt = now.Add(12 * time.Hour).Unix()
	}
	if !pair.valid() || pair.ExpiresAt <= now.Unix() || pair.Refresh == refresh || (team != "" && team != pair.TeamID) {
		return "", errors.New("invalid Slack rotation response")
	}
	if err := m.saveAppTokens(pair, now.Unix()); err != nil {
		return "", errors.New("unable to save rotated Slack credentials; replace the configuration pair")
	}
	return pair.Configuration, nil
}

func (m *Manager) handleConfigToken(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		writeJSONResponse(w, 200, m.configStatus())
		return
	}
	var pair appTokens
	if r.Method == http.MethodPut && (decodeJSONBody(r, false, &pair) != nil || !pair.valid()) {
		m.writeAPIError(w, &ValidationError{Message: "invalid Slack configuration token pair"})
		return
	}
	// Concurrent explicit rotate requests for the same generation share the first result.
	m.mu.RLock()
	before := m.tokens.RefreshToken
	m.mu.RUnlock()
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	var err error
	if r.Method == http.MethodPost {
		m.mu.RLock()
		same := before == m.tokens.RefreshToken
		m.mu.RUnlock()
		if same {
			_, err = m.rotateLocked(r.Context())
		}
	} else {
		err = m.saveAppTokens(pair, 0)
	}
	if err != nil {
		m.onboardingError(w, err)
		return
	}
	writeJSONResponse(w, 200, m.configStatus())
}
