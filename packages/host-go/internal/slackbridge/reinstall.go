package slackbridge

import "strings"

// Keep the pending grant types with the sealed credentials. Exporting a
// repaired manifest or rotating a management token says nothing about the
// scopes granted to the installed bot and user.
type primaryReinstall struct {
	AppID string `json:"app_id"`
	Bot   bool   `json:"bot"`
	User  bool   `json:"user"`
}

func (p *primaryReinstall) forApp(id string) bool {
	return p != nil && p.AppID == id
}

// Called under writeMu after Slack accepts the manifest. Preserve any
// outstanding grant from an earlier update of this app.
func (m *Manager) recordReinstall(id string, diff ManifestDiff, permissionsUpdated bool) (bool, error) {
	m.mu.RLock()
	current := m.tokens.PrimaryReinstall
	m.mu.RUnlock()
	p := primaryReinstall{AppID: id, Bot: len(diff.MissingScopes) > 0, User: len(diff.MissingUserScopes) > 0}
	if !p.Bot && !p.User {
		if !permissionsUpdated {
			return current.forApp(id), nil
		}
		// Slack reported a change without identifying the affected token.
		p.Bot, p.User = true, true
	}
	if current.forApp(id) {
		p.Bot = p.Bot || current.Bot
		p.User = p.User || current.User
	}
	return true, m.saveReinstallLocked(&p)
}

func (m *Manager) saveReinstallLocked(p *primaryReinstall) error {
	bundle, err := m.secrets.Update(func(b *TokenBundle) error {
		b.PrimaryReinstall = p
		return nil
	})
	m.mu.Lock()
	defer m.mu.Unlock()
	if err != nil {
		// Slack may already have accepted the change. Fail closed in memory.
		if p != nil {
			m.tokens.PrimaryReinstall = p
		}
		return err
	}
	m.tokens = bundle
	return nil
}

// Apply this in the same sealed write as the token replacement. Saving
// identical credentials, clearing a field or changing xapp does not grant OAuth.
func (b *TokenBundle) replaceGrants(oldBot, oldUser string) {
	p := b.PrimaryReinstall
	if p == nil {
		return
	}
	if id := appIDFromToken(b.PrimaryAppToken); id != "" && id != p.AppID {
		return
	}
	if b.PrimaryBotToken != "" && b.PrimaryBotToken != oldBot {
		p.Bot = false
	}
	if b.PrimaryUserToken != "" && b.PrimaryUserToken != oldUser {
		p.User = false
	}
	if !p.Bot && !p.User {
		b.PrimaryReinstall = nil
	}
}

// Reinstallation can leave token strings unchanged. Only the actual granted
// scopes on successful auth.test responses prove that those tokens caught up.
func (m *Manager) confirmReinstall(p *primaryReinstall, bot, user SlackAuthTest, res *PrimaryTestResult) error {
	want, err := GeneratePrimaryManifest()
	if err != nil {
		return err
	}
	check := func(step *VerificationStepResult, required []string, header string) {
		granted := strings.FieldsFunc(header, func(r rune) bool { return r == ',' || r == ' ' })
		if len(missing(required, granted)) > 0 {
			*step = VerificationStepResult{ErrorCode: ErrCodeMissingScope, Error: "Reinstall the Slack app and verify the required OAuth scopes."}
			res.OK = false
		}
	}
	if p.Bot {
		check(&res.AuthTest, want.Manifest.OAuthConfig.Scopes.Bot, bot.scopes)
	}
	if p.User {
		check(&res.UserAuth, want.Manifest.OAuthConfig.Scopes.User, user.scopes)
	}
	if !res.OK {
		return nil
	}
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	// A concurrent update or credential save invalidates this check.
	m.mu.RLock()
	current := m.tokens.PrimaryReinstall
	m.mu.RUnlock()
	if current != p {
		return nil
	}
	return m.saveReinstallLocked(nil)
}
