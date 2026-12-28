package slackbridge

import (
	"context"
	"errors"
	"net/url"
	"regexp"
	"strings"
	"time"
)

type ConfigureRequest struct {
	BotID        string   `json:"bot_id"`
	AppID        string   `json:"app_id"`
	AppToken     string   `json:"app_token,omitempty"`
	BotToken     string   `json:"bot_token,omitempty"`
	ChannelIDs   []string `json:"channel_ids,omitempty"`
	EnableBridge bool     `json:"enable_bridge,omitempty"`
}

type BotReport struct {
	OK            bool     `json:"ok"`
	BotUserID     string   `json:"bot_user_id"`
	TeamID        string   `json:"team_id"`
	Connected     bool     `json:"socket_mode_connected"`
	BoundChannels []string `json:"bound_channels"`
}

var (
	channelPattern = regexp.MustCompile(`^[CG][A-Z0-9_]{1,31}$`)
	botPattern     = regexp.MustCompile(`^B[A-Z0-9_]{1,31}$`)
	dmPattern      = regexp.MustCompile(`^D[A-Z0-9_]{1,31}$`)
)

// ConfigureBot accepts a direct owner handoff or re-verifies the exact saved
// binding. Never pass credentials through tool arguments or the tool ledger.
func (m *Manager) ConfigureBot(ctx context.Context, req ConfigureRequest) (BotReport, error) {
	var zero BotReport
	bot, ok := m.host.LookupLocalBot(req.BotID)
	if !ok || !appIDPattern.MatchString(req.AppID) || len(req.ChannelIDs) > 50 {
		return zero, &ValidationError{Message: "invalid bot, app or channel selection"}
	}
	selected := map[string]string{}
	for _, id := range req.ChannelIDs {
		if _, dup := selected[id]; dup || !channelPattern.MatchString(id) {
			return zero, &ValidationError{Message: "invalid or duplicate channel ID"}
		}
		selected[id] = ""
	}
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	m.lifecycleMu.Lock()
	ready := !m.closed && m.rootCtx != nil && m.rootCtx.Err() == nil
	m.lifecycleMu.Unlock()
	if !ready {
		return zero, errors.New("Slack bridge not started")
	}
	m.mu.RLock()
	enabled, team := m.cfg.Enabled, m.tokens.ConfigTeamID
	saved := m.tokens.Bots[bot.ID]
	m.mu.RUnlock()
	if !enabled && !req.EnableBridge {
		return zero, &ValidationError{Message: "owner approval to enable Slack Bridge required"}
	}
	if req.AppToken == "" && req.BotToken == "" {
		binding, found, err := m.store.GetBotBinding(bot.ID)
		if err != nil || !found || binding.SlackAppID != req.AppID {
			return zero, &ValidationError{Message: "matching Keychain binding required"}
		}
		req.AppToken, req.BotToken = saved.AppToken, saved.BotToken
	}
	if !validSecret(req.AppToken, "xapp-") || !validSecret(req.BotToken, "xoxb-") {
		return zero, &ValidationError{Message: "invalid Slack app or bot token"}
	}
	if parts := strings.SplitN(req.AppToken, "-", 4); len(parts) == 4 && parts[1] == "1" && parts[2] != req.AppID {
		return zero, &ValidationError{Message: "app token belongs to another app"}
	}
	client := NewSlackClient(m.apiBaseURL, req.BotToken, req.AppToken, "", m.httpClient)
	preflight := func(res BotTestResult) error {
		if !teamPattern.MatchString(res.TeamID) || (team != "" && team != res.TeamID) ||
			!reSlackMemberID.MatchString(res.SlackBotUserID) || !botPattern.MatchString(res.SlackBotID) ||
			(res.DMChannelID != "" && !dmPattern.MatchString(res.DMChannelID)) {
			return &ValidationError{Message: "Slack identity or workspace mismatch"}
		}
		var info struct {
			Bot struct {
				AppID string `json:"app_id"`
			} `json:"bot"`
		}
		if err := client.callGet(ctx, "bots.info", req.BotToken, url.Values{"bot": {res.SlackBotID}}, &info); err != nil || info.Bot.AppID != req.AppID {
			return &ValidationError{Message: "cannot verify bot membership in the Slack app"}
		}
		if len(selected) == 0 {
			return nil
		}
		channels, err := client.listChannels(ctx, "users.conversations")
		if err != nil {
			return errors.New("cannot verify Slack channel membership")
		}
		for _, ch := range channels {
			if _, wanted := selected[ch.ID]; wanted && !ch.Archived && !ch.IsMPIM {
				selected[ch.ID] = firstText(ch.Name, ch.ID)
			}
		}
		for id, name := range selected {
			paused, err := m.store.paused(id)
			if err != nil || paused || name == "" {
				return &ValidationError{Message: "requested channel paused or bot is not a member"}
			}
		}
		return nil
	}
	_, verified, err := m.upsertBotLocked(ctx, bot.ID, BotUpsertRequest{SlackAppID: &req.AppID, BotToken: &req.BotToken, AppToken: &req.AppToken, Verify: true}, preflight)
	if err != nil {
		var invalid *ValidationError
		if errors.As(err, &invalid) {
			return zero, invalid
		}
		return zero, errors.New("Slack bot verification or secure binding failed")
	}
	if !enabled {
		if _, err := m.updateConfigLocked(ctx, ConfigUpdateRequest{Enabled: &req.EnableBridge}); err != nil {
			return zero, errors.New("bound bot but could not start Slack Bridge")
		}
	}
	report := BotReport{BotUserID: verified.SlackBotUserID, TeamID: verified.TeamID, BoundChannels: []string{}}
	for _, id := range req.ChannelIDs {
		cid, err := m.bindChannel(ctx, id, selected[id], []string{"bot_" + bot.ID})
		if err == nil && cid != "" {
			report.BoundChannels = append(report.BoundChannels, id)
		}
	}
	// apps.connections.open alone does not prove a live WebSocket.
	report.Connected = m.waitForSocket(ctx, bot.ID)
	report.OK = report.Connected && len(report.BoundChannels) == len(selected)
	return report, nil
}

func (m *Manager) waitForSocket(ctx context.Context, botID string) bool {
	ba := m.botAppByMemberOrBotID(botID)
	if ba == nil {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	tick := time.NewTicker(25 * time.Millisecond)
	defer tick.Stop()
	for {
		ba.mu.Lock()
		state := ba.status.state
		ba.mu.Unlock()
		if state != ConnStateConnecting {
			return state == ConnStateConnected
		}
		select {
		case <-ctx.Done():
			return false
		case <-tick.C:
		}
	}
}
