package slackbridge

import (
	"context"
	"errors"
	"net/url"
	"strings"
	"time"
)

type soloVerification struct {
	app                 *botAppRuntime
	channel, owner, bot string
	generation          uint64
	checked             time.Time
	allowed             bool
}

// VerifySoloOwnerPrivateChannel checks a Slack channel using only the named
// local bot's credentials. Pass zero maxAge immediately before posting. A
// routing check may reuse the last positive or negative proof for up to 15s.
// Errors always deny; neither the IM roster nor SoloTarget proves privacy.
func (m *Manager) VerifySoloOwnerPrivateChannel(ctx context.Context, channel, botID string, maxAge time.Duration) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	app := m.botAppByMemberOrBotID(botID)
	if app == nil || !app.client.HasBotToken() || !isChannel(channel) || strings.TrimSpace(channel) != channel {
		return false, nil
	}
	owner, bot := m.ownerSlackUserID(), app.config().SlackBotUserID
	if !reSlackMemberID.MatchString(owner) || !reSlackMemberID.MatchString(bot) || owner == bot {
		return false, nil
	}

	now := m.clock.Now()
	w := &m.workspace
	w.Lock()
	gen, connection := w.generation[channel], w.catchUp
	last := w.solo
	age := now.Sub(last.checked)
	if age >= 0 && age < min(maxAge, 15*time.Second) && last.app == app && last.channel == channel &&
		last.owner == owner && last.bot == bot && last.generation == gen {
		w.Unlock()
		return last.allowed, nil
	}
	// A fresh check supersedes any cached allowance, even on API failure.
	w.solo = soloVerification{}
	w.soloRequest++
	request := w.soloRequest
	w.Unlock()

	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	allowed, err := app.client.verifySolo(ctx, channel, owner, bot)
	if err != nil {
		return false, err
	}
	if m.botAppByMemberOrBotID(botID) != app || app.config().SlackBotUserID != bot || m.ownerSlackUserID() != owner {
		return false, nil
	}
	w.Lock()
	defer w.Unlock()
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if gen != w.generation[channel] || connection != w.catchUp {
		return false, nil
	}
	if maxAge > 0 && request == w.soloRequest {
		w.solo = soloVerification{app, channel, owner, bot, gen, now, allowed}
	}
	return allowed, nil
}

func (c *SlackClient) verifySolo(ctx context.Context, channel, owner, bot string) (bool, error) {
	// Missing or null safety flags are unknown, not false.
	var info struct {
		Channel struct {
			ID       string `json:"id"`
			Private  *bool  `json:"is_private"`
			Shared   *bool  `json:"is_shared"`
			External *bool  `json:"is_ext_shared"`
			Org      *bool  `json:"is_org_shared"`
			Archived *bool  `json:"is_archived"`
			Pending  bool   `json:"is_pending_ext_shared"`
			IM       bool   `json:"is_im"`
			MPIM     bool   `json:"is_mpim"`
		} `json:"channel"`
	}
	q := url.Values{"channel": {channel}}
	if err := c.callGet(ctx, "conversations.info", c.botToken, q, &info); err != nil {
		return false, err
	}
	ch := info.Channel
	if ch.ID != channel || ch.Private == nil || !*ch.Private || ch.Pending || ch.IM || ch.MPIM {
		return false, nil
	}
	for _, unsafe := range []*bool{ch.Shared, ch.External, ch.Org, ch.Archived} {
		if unsafe == nil || *unsafe {
			return false, nil
		}
	}

	q.Set("limit", "200")
	seen := map[string]bool{}
	cursors := map[string]bool{}
	for {
		var page struct {
			Members  []string `json:"members"`
			More     *bool    `json:"has_more"`
			Metadata struct {
				Next *string `json:"next_cursor"`
			} `json:"response_metadata"`
		}
		if err := c.callGet(ctx, "conversations.members", c.botToken, q, &page); err != nil {
			return false, err
		}
		for _, id := range page.Members {
			if (id != owner && id != bot) || seen[id] {
				return false, nil
			}
			seen[id] = true
		}
		if page.Members == nil || page.Metadata.Next == nil {
			return false, errors.New("incomplete Slack member page")
		}
		next := *page.Metadata.Next
		if strings.TrimSpace(next) != next || cursors[next] || (page.More != nil && *page.More != (next != "")) {
			return false, errors.New("ambiguous Slack member cursor")
		}
		if next == "" {
			return seen[owner] && seen[bot], nil
		}
		if len(cursors) >= 8 {
			return false, errors.New("too many Slack member pages")
		}
		cursors[next] = true
		q.Set("cursor", next)
	}
}
