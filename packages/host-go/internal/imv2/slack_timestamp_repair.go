package imv2

import (
	"context"
	"strconv"
	"strings"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/store"
)

// SlackTimestampRepairReport summarizes the one-time repair of created_at
// timestamps on pre-#91 Slack-backfilled (slk-history-*) messages.
type SlackTimestampRepairReport struct {
	MessagesScanned int
	MessagesUpdated int
	Skipped         bool
}

// parseSlackBackfillClientMsgID extracts the original Slack message timestamp
// from a Slack backfill client_msg_id ("slk-history-<channelID>-<sec>[.<frac>]").
func parseSlackBackfillClientMsgID(clientMsgID string) (time.Time, bool) {
	rest, ok := strings.CutPrefix(strings.TrimSpace(clientMsgID), "slk-history-")
	if !ok || rest == "" {
		return time.Time{}, false
	}
	idx := strings.LastIndexByte(rest, '-')
	if idx <= 0 || idx >= len(rest)-1 {
		return time.Time{}, false
	}
	return parseSlackTSString(rest[idx+1:])
}

func parseSlackTSString(ts string) (time.Time, bool) {
	raw := strings.TrimSpace(ts)
	if raw == "" {
		return time.Time{}, false
	}
	secStr, fracStr, _ := strings.Cut(raw, ".")
	sec, err := strconv.ParseInt(secStr, 10, 64)
	if err != nil || sec <= 0 {
		return time.Time{}, false
	}
	var nsec int64
	if fracStr != "" {
		for i := 0; i < len(fracStr); i++ {
			if fracStr[i] < '0' || fracStr[i] > '9' {
				return time.Time{}, false
			}
		}
		if len(fracStr) > 9 {
			fracStr = fracStr[:9]
		} else if len(fracStr) < 9 {
			fracStr += strings.Repeat("0", 9-len(fracStr))
		}
		n, err := strconv.ParseInt(fracStr, 10, 64)
		if err != nil {
			return time.Time{}, false
		}
		nsec = n
	}
	return time.Unix(sec, nsec).UTC(), true
}

// RepairSlackBackfillTimestamps safely and idempotently repairs created_at to
// the original Slack ts on messages already backfilled before #91
// (client_msg_id prefixed with "slk-history-").
//
// Rules:
//   - Touch ONLY "slk-history-*" messages; non-Slack and live messages are untouched.
//   - NEVER delete messages or alter seq numbers; updates happen in place via
//     tx.UpdateMessage so sequence order remains completely intact.
//   - Idempotent: messages whose created_at already equals their Slack ts are skipped.
func RepairSlackBackfillTimestamps(ctx context.Context, st store.Store, companyID string) (SlackTimestampRepairReport, error) {
	var report SlackTimestampRepairReport
	if st == nil {
		return report, nil
	}
	companyID = strings.TrimSpace(companyID)
	if companyID == "" {
		companyID = DefaultLocalCompanyID
	}

	err := st.Update(ctx, func(tx store.Tx) error {
		convs, err := tx.ListConversations(ctx, companyID)
		if err != nil {
			return err
		}
		for _, conv := range convs {
			seen := make(map[string]bool)
			visit := func(rootID string) error {
				msgs, err := tx.ListMessages(ctx, conv.ID, rootID)
				if err != nil {
					return err
				}
				for _, msg := range msgs {
					if seen[msg.ID] {
						continue
					}
					seen[msg.ID] = true
					report.MessagesScanned++
					origTS, ok := parseSlackBackfillClientMsgID(msg.ClientMsgID)
					if !ok {
						continue
					}
					if msg.CreatedAt.Equal(origTS) {
						continue
					}
					msg.CreatedAt = origTS
					if err := tx.UpdateMessage(msg); err != nil {
						return err
					}
					report.MessagesUpdated++
				}
				return nil
			}
			if err := visit(""); err != nil {
				return err
			}
			roots, err := tx.ThreadRoots(conv.ID)
			if err != nil {
				return err
			}
			for _, rootID := range roots {
				if err := visit(rootID); err != nil {
					return err
				}
			}
		}
		return nil
	})
	return report, err
}
