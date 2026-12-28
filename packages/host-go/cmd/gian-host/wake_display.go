package main

import (
	"cmp"
	"fmt"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
)

func imDisplayText(req im.BotWakeRequest) string {
	if req.DisplayText != "" {
		return req.DisplayText
	}
	messages := req.Messages
	if len(messages) == 0 {
		messages = []im.Message{req.Message}
	}
	var parts []string
	if req.TruncatedCount > 0 {
		parts = append(parts, fmt.Sprintf("%d earlier messages omitted", req.TruncatedCount))
	}
	for _, msg := range messages {
		body := msg.Body
		if msg.Forward != nil {
			for _, fwd := range msg.Forward.Messages {
				body += "\nForwarded: " + cmp.Or(fwd.Body, "Attachment")
			}
		}
		parts = append(parts, cmp.Or(strings.TrimSpace(body), "Attachment"))
	}
	return strings.Join(parts, "\n\n")
}

func scheduleDisplayText(s schedule.Schedule, kind string) string {
	prompt := strings.TrimSpace(s.Prompt)
	if kind == "deadline" {
		// ScheduleOneShotDeadline appends routing IDs after the complete note.
		note := strings.TrimPrefix(prompt, "[Deadline] ")
		if i := strings.LastIndex(note, " (job="); i >= 0 && strings.Contains(note[i:], " assignment=") && strings.HasSuffix(note, ")") {
			note = note[:i]
		}
		return "Deadline: " + note
	}
	name := cmp.Or(strings.TrimSpace(s.Name), "Automation")
	if strings.HasPrefix(prompt, "[Gian ") || name == prompt || prompt == "" {
		return name
	}
	return name + ": " + prompt
}
