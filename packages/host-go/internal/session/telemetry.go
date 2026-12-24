package session

import (
	"context"
	"log/slog"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func resolveTurnTriggerKind(explicit, dispatchKind, internalEventKind string, inDisplay, dispatchDisplay map[string]any) string {
	for _, raw := range []string{explicit, dispatchKind} {
		if normalized := normalizeTriggerKind(raw); normalized != "" {
			return normalized
		}
	}
	if normalized := normalizeTriggerKind(internalEventKind); normalized != "" {
		return normalized
	}
	for _, disp := range []map[string]any{inDisplay, dispatchDisplay} {
		if disp == nil {
			continue
		}
		if k, ok := disp["kind"].(string); ok {
			if normalized := normalizeTriggerKind(k); normalized != "" {
				return normalized
			}
		}
	}
	return "manual"
}

func normalizeTriggerKind(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	if s == "" {
		return ""
	}
	switch s {
	case "dm":
		return "dm"
	case "channel", "thread":
		return "channel"
	case "worker.completed", "worker_completed":
		return "worker_completed"
	case "worker.approval", "worker_approval":
		return "worker_approval"
	case "worker.question", "worker_question":
		return "worker_question"
	case "worker.stalled", "worker_stalled":
		return "worker_stalled"
	case "connector":
		return "connector"
	case "schedule", "automation":
		return "schedule"
	case "deadline":
		return "deadline"
	case "manual", "workbench":
		return "manual"
	default:
		if strings.HasPrefix(s, "worker.") {
			return strings.ReplaceAll(s, ".", "_")
		}
		return s
	}
}

func isCompactionHistoryReason(reason string) bool {
	r := strings.ToLower(strings.TrimSpace(reason))
	if r == "" {
		return false
	}
	return strings.Contains(r, "compact") || strings.Contains(r, "truncat") || strings.Contains(r, "trim")
}

func (m *Manager) recordCompactionSignal(ctx context.Context, sessionID, activeTurnID string) {
	m.liveMu.Lock()
	ls := m.live[sessionID]
	if ls != nil && activeTurnID == "" {
		ls.compactedPending = true
	}
	m.liveMu.Unlock()

	if activeTurnID != "" && m.db != nil {
		if err := m.db.MarkTurnCompacted(context.WithoutCancel(ctx), activeTurnID); err != nil {
			slog.Debug("session: failed to mark turn compacted", "turn_id", activeTurnID, "error", err)
		}
	}
}

func (m *Manager) recordTurnUsageTelemetry(ctx context.Context, sessionID, activeTurnID, notifTurnID string, d proxy.UsageUpdatedData) {
	turnID := strings.TrimSpace(notifTurnID)
	if turnID == "" {
		turnID = strings.TrimSpace(activeTurnID)
	}

	var (
		peakContextIn int64
		turnOutput    int64
		compacted     bool
	)

	m.liveMu.Lock()
	ls := m.live[sessionID]
	if ls != nil {
		if d.Conversation != nil && d.Conversation.Mode == "reset" {
			if turnID != "" {
				compacted = true
			} else {
				ls.compactedPending = true
			}
			ls.hasConvInputCursor = false
			ls.hasConvOutputCursor = false
			ls.lastConvInputTokens = 0
			ls.lastConvOutputTokens = 0
			ls.lastContextUsed = 0
		}

		if d.Context != nil && d.Context.Used >= 0 {
			// Detect silent provider compaction when active context drops by more than half.
			if ls.lastContextUsed >= 1000 && d.Context.Used*2 < ls.lastContextUsed {
				if turnID != "" {
					compacted = true
				} else {
					ls.compactedPending = true
				}
			}
			if d.Context.Used > 0 {
				ls.lastContextUsed = d.Context.Used
			}
			if d.Context.Used > ls.activeTurnContextIn {
				ls.activeTurnContextIn = d.Context.Used
			}
		}

		if d.Conversation != nil && d.Conversation.Mode != "reset" {
			mode := d.Conversation.Mode
			if mode == "delta" {
				if d.Context == nil && d.Conversation.InputTokens != nil && *d.Conversation.InputTokens > 0 {
					if *d.Conversation.InputTokens > ls.activeTurnContextIn {
						ls.activeTurnContextIn = *d.Conversation.InputTokens
					}
				}
				if d.Conversation.OutputTokens != nil && *d.Conversation.OutputTokens > 0 {
					ls.activeTurnOutputTokens += *d.Conversation.OutputTokens
				}
			} else {
				// Cumulative / absolute counters across conversation lifetime.
				if d.Conversation.InputTokens != nil && *d.Conversation.InputTokens >= 0 {
					curIn := *d.Conversation.InputTokens
					var deltaIn int64
					if ls.hasConvInputCursor {
						if curIn >= ls.lastConvInputTokens {
							deltaIn = curIn - ls.lastConvInputTokens
						}
					} else {
						deltaIn = curIn
					}
					ls.lastConvInputTokens = curIn
					ls.hasConvInputCursor = true
					if d.Context == nil && deltaIn > ls.activeTurnContextIn {
						ls.activeTurnContextIn = deltaIn
					}
				}
				if d.Conversation.OutputTokens != nil && *d.Conversation.OutputTokens >= 0 {
					curOut := *d.Conversation.OutputTokens
					var deltaOut int64
					if ls.hasConvOutputCursor {
						if curOut >= ls.lastConvOutputTokens {
							deltaOut = curOut - ls.lastConvOutputTokens
						}
					} else {
						deltaOut = curOut
					}
					ls.lastConvOutputTokens = curOut
					ls.hasConvOutputCursor = true
					if deltaOut > 0 {
						ls.activeTurnOutputTokens += deltaOut
					}
				}
			}
		}

		peakContextIn = ls.activeTurnContextIn
		turnOutput = ls.activeTurnOutputTokens
	}
	m.liveMu.Unlock()

	if turnID == "" || m.db == nil {
		return
	}
	if peakContextIn == 0 && turnOutput == 0 && !compacted {
		return
	}
	if err := m.db.UpdateTurnUsageMetrics(context.WithoutCancel(ctx), turnID, peakContextIn, turnOutput, compacted); err != nil {
		slog.Debug("session: failed to update turn usage metrics", "turn_id", turnID, "error", err)
	}
}

func (m *Manager) recordTurnFeedbackBestEffort(ctx context.Context, kind, turnID, sessionID string) {
	if m == nil || m.db == nil || strings.TrimSpace(turnID) == "" {
		return
	}
	err := m.db.RecordTurnFeedback(context.WithoutCancel(ctx), sqlite.TurnFeedbackEvent{
		Kind:      kind,
		TurnID:    turnID,
		SessionID: sessionID,
		ActorKind: FeedbackActorKindFromContext(ctx),
	})
	if err != nil {
		slog.Debug("session: failed to record turn feedback", "kind", kind, "turn_id", turnID, "error", err)
	}
}
