package main

import (
	"context"
	"fmt"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
)

// notice is what the owner reads in the conversation when a message can't be answered. These are the
// only texts that Gian writes itself. They never say that somebody works on something, and what went
// wrong in detail goes to the log. "" means that the status mark is enough.
func (f *imRequestFlow) notice(r parequest.Request, detail string) string {
	log := f.logger.Warn
	if r.State == parequest.Held {
		log = f.logger.Info // it is answered later
	}
	log("im requests: not answered", "request_id", r.ID, "bot_id", r.BotID, "state", r.State, "reason", r.Reason, "detail", detail)
	if !r.Owner {
		return ""
	}
	agent := f.agentName(r.BotID)
	switch r.Reason {
	case parequest.NotDelivered:
		return fmt.Sprintf("I couldn't answer this because %s didn't start. Press Retry to try again.", agent)
	case parequest.TooOften:
		return "I couldn't answer this because Gian closed several times before I got it. Press Retry to try again."
	case parequest.UnknownResult:
		return fmt.Sprintf("I can't tell whether %s got this message, so I didn't send it again. Press Retry if you still need an answer.", agent)
	case parequest.TurnFailed:
		if detail == parequest.Interrupted {
			return "I couldn't finish this because Gian was closed while I was working on it. Press Retry to try again."
		}
		return fmt.Sprintf("I couldn't finish this because %s stopped with an error. Press Retry to try again.", agent)
	case parequest.NoReply:
		return "I read this while I was working on something else and didn't answer it. Press Retry if you still need an answer."
	case parequest.PostFailed, parequest.PostRefused:
		return "My answer to this is ready, but it couldn't be posted here. Press Retry to post it."
	case parequest.Quota:
		if reset, err := time.Parse(time.RFC3339, detail); err == nil {
			return fmt.Sprintf("%s is out of quota. I'll answer this when it has quota again, probably %s.", agent, quotaTime(reset.Local(), time.Now()))
		}
		return fmt.Sprintf("%s is out of quota. I'll answer this when it has quota again.", agent)
	}
	return ""
}

// quotaTime is only what the agent announced. More quota may come before that.
func quotaTime(at, now time.Time) string {
	if at.Format(time.DateOnly) == now.Format(time.DateOnly) {
		return at.Format("at 15:04")
	}
	return at.Format("on Jan 2 at 15:04")
}

// agentName is the product behind an assistant, as the settings call it.
func (f *imRequestFlow) agentName(botID string) string {
	ctx := context.Background()
	bot, err := f.pa.GetBot(ctx, botID)
	if err != nil || bot.AgentID == "" {
		return "my agent"
	}
	agent, err := f.store.Agents().Get(ctx, bot.AgentID)
	if err != nil {
		return "my agent"
	}
	return agent.ToUserAgentStatus().ProxyName
}
