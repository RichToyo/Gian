package parequest

import (
	"context"
	"strings"
)

// IsDelivery tells a delivery that was made for a request from one of the old path.
func IsDelivery(id string) bool { return strings.Contains(id, ":main:") }

// HandBack is the opposite of MoveWakes: it leaves everything to the wakes of the old path, and no
// request stays behind. It runs when Gian starts with the setting off, before the old path looks
// what it has to do. That one finds out by itself how far a message got, from the same records of
// the session manager, so an unfinished request becomes an open wake that names its last delivery.
//
// What is finished moves along, so that no message is taken for a new one. A request that failed
// can't be tried again afterwards, and a notice that wasn't posted yet is lost: the old path has
// neither.
func (s *Store) HandBack(ctx context.Context) error {
	var any bool
	if err := s.db.Reader().QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM pa_requests)`).Scan(&any); err != nil || !any {
		return err
	}
	return s.write(ctx, func(t *tx) error {
		// h stands for r: messages that are sent or answered together have one state.
		if err := t.exec(`INSERT INTO im_wakes (message_key, bot_id, message_id, conversation_id, root_id, member_id, remote,
				sent_at, state, attempts, delivery_id, posted, created_at, updated_at)
			SELECT r.message_key, r.bot_id, r.message_id, r.conversation_id, r.root_id, 'bot_' || r.bot_id, r.remote,
				CASE h.state WHEN 'held' THEN ? ELSE h.active_since END, -- its age counts from the end of the hold
				CASE WHEN h.finished_at IS NULL OR h.reason = 'post_failed' THEN 'open'
					WHEN h.state = 'expired' THEN 'missed' WHEN h.state = 'failed' THEN 'failed' ELSE 'done' END,
				h.handovers,
				-- One that surely didn't arrive is sent again, under another name.
				CASE WHEN h.state IN ('received', 'held') OR h.state = 'main_queued' AND h.next_attempt_at IS NOT NULL
					THEN '' ELSE COALESCE(h.s2_delivery_id, '') END,
				h.s2_posts > 0, r.created_at, ?
			FROM pa_requests r JOIN pa_requests h ON h.id = COALESCE(r.merged_into, r.id)
			WHERE true
			ON CONFLICT (message_key, bot_id) DO UPDATE SET message_id = excluded.message_id, sent_at = excluded.sent_at, state = excluded.state,
				attempts = excluded.attempts, delivery_id = excluded.delivery_id, posted = excluded.posted, updated_at = excluded.updated_at`,
			fixed(t.now), fixed(t.now)); err != nil {
			return err
		}
		return t.exec(`DELETE FROM pa_requests`)
	})
}
