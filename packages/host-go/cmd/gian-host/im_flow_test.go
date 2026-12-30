package main

import (
	"cmp"
	"context"
	"slices"
	"strings"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
)

// What follows hides the way of the messages from the tests of both: what they check is the same,
// but each way keeps its records in a table of its own.

func (h *imHost) onRequests() bool { _, on := h.m45.imFlow.(*imRequestFlow); return on }

// stopReplies ends posting what assistants write at the end of a turn, as if Gian died right before.
func (h *imHost) stopReplies() {
	if f, ok := h.m45.imFlow.(*imReplies); ok {
		f.unsub()
		return
	}
	limited, cancel := context.WithCancel(h.Context())
	cancel()
	_ = h.m45.imFlow.(*imRequestFlow).requests.Close(limited)
}

// state is how far a message got, in the words of im_wakes: open until an assistant has it, then
// accepted until the answer is posted.
func (h *imHost) state(m contract.Message) (state string) {
	if !h.onRequests() {
		_ = h.db.Reader().QueryRow(`SELECT state FROM im_wakes WHERE message_id = ?`, m.ID).Scan(&state)
		return cmp.Or(state, "none")
	}
	var reason string
	var arrived bool
	_ = h.db.Reader().QueryRow(`SELECT h.state, h.reason, EXISTS (SELECT 1 FROM tool_deliveries d WHERE d.id = h.s2_delivery_id AND h.next_attempt_at IS NULL)
		FROM pa_requests r JOIN pa_requests h ON h.id = COALESCE(r.merged_into, r.id) WHERE r.message_id = ?`, m.ID).Scan(&state, &reason, &arrived)
	switch parequest.State(state) {
	case "":
		return "none"
	case parequest.Running, parequest.Posting:
		return "accepted"
	case parequest.Failed:
		if reason == parequest.PostFailed {
			return "accepted" // the next start posts it
		}
		return "failed"
	case parequest.Expired:
		return "missed"
	case parequest.Done, parequest.Cancelled:
		return "done"
	}
	if arrived {
		return "accepted"
	}
	return "open"
}

func (h *imHost) records() string {
	if h.onRequests() {
		return "pa_requests"
	}
	return "im_wakes"
}

// forgetTheEnd lets a message look as if Gian had ended right after its answer was posted.
func (h *imHost) forgetTheEnd() {
	if h.onRequests() {
		h.exec(`UPDATE pa_requests SET state = 'posting', finished_at = NULL`)
		return
	}
	h.exec(`UPDATE im_wakes SET state = 'accepted'`)
}

// keepNoRecords leaves the data as a version did that had no such records.
func (h *imHost) keepNoRecords() {
	h.exec(`DELETE FROM pa_requests`)
	h.exec(`DELETE FROM im_wakes`)
	h.exec(`DELETE FROM im_read_positions`)
}

// saveRecords notes how far all messages are. The result brings that back, as if a version without
// such records had run meanwhile. Gian must not run then: it goes on writing them.
func (h *imHost) saveRecords() (restore func()) {
	tables := []string{"pa_requests", "im_wakes", "im_read_positions"}
	for _, table := range tables {
		h.exec(`CREATE TABLE before_` + table + ` AS SELECT * FROM ` + table)
	}
	return func() {
		h.Helper()
		db := h.file("gian-v2.db")
		defer db.Close()
		for _, table := range tables {
			if _, err := db.Exec(`DELETE FROM ` + table + `; INSERT INTO ` + table + ` SELECT * FROM before_` + table); err != nil {
				h.Fatal(err)
			}
		}
	}
}

func (h *imHost) age(m contract.Message, age time.Duration) {
	sent := map[string]string{"pa_requests": "active_since", "im_wakes": "sent_at"}[h.records()]
	h.exec(`UPDATE `+h.records()+` SET `+sent+` = ? WHERE message_id = ?`, time.Now().Add(-age).UTC().Format("2006-01-02T15:04:05.000000000Z07:00"), m.ID)
}

// triedThreeTimes lets a message look as if Gian had ended three times while handing it over.
func (h *imHost) triedThreeTimes(m contract.Message) {
	if h.onRequests() {
		h.exec(`UPDATE pa_requests SET state = 'main_queued', s2_delivery_id = id || ':main:1:1', handovers = 3 WHERE message_id = ?`, m.ID)
		return
	}
	h.exec(`UPDATE im_wakes SET attempts = 3 WHERE message_id = ?`, m.ID)
}

// countAnAnswer records that an assistant wrote to a conversation, without the message itself.
func (h *imHost) countAnAnswer(bot pa.Bot, conv string) {
	if h.onRequests() {
		h.exec(`UPDATE pa_requests SET s2_posts = 1 WHERE bot_id = ? AND conversation_id = ?`, bot.ID, conv)
		return
	}
	h.m45.imWakes.MarkExplicitPosted(bot.ID, conv)
}

// forgetTheTurn lets the messages look as if nobody had told yet which turn has them. A request
// knows that before the agent does.
func (h *imHost) forgetTheTurn() {
	if h.onRequests() {
		return
	}
	h.m45.imWakes.mu.Lock()
	defer h.m45.imWakes.mu.Unlock()
	for _, e := range h.m45.imWakes.entries {
		e.TurnID, e.Primary = "", false
	}
}

// notices are the texts of Gian itself in a conversation, oldest first.
func (h *imHost) notices(conv, root string) (out []string) {
	h.Helper()
	msgs, err := h.m45.IMV2.LocalClient().ListMessages(context.Background(), conv, root)
	if err != nil {
		h.Fatal(err)
	}
	for _, m := range msgs {
		if m.RootID == root && strings.HasPrefix(m.ClientMsgID, parequest.OwnPrefix) {
			out = append(out, m.Body)
		}
	}
	return out
}

func (h *imHost) noticed(conv, root string, want ...string) {
	h.Helper()
	h.eventually("the notices "+strings.Join(want, " | "), func() bool { return slices.Equal(h.notices(conv, root), want) })
}
