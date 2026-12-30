package pafront

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
	"github.com/RichToyo/Gian-IM/pkg/contract"
)

// Step 3 exposes neither answer_owner nor a front transition. Keep the
// experiment on the same single SQLite writer, outside S2's Waiting and
// Settle sets. No new column, and no use of S2's posting state or turn IDs.
// Before enabling this mode, recovery must distinguish an uncommitted front
// row from a staged command and replay only the latter, unchanged.
const front parequest.State = "front"

func stamp(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000000000Z07:00") }

// Create handles the same bot. If the solo assistant changed, keep the
// thread window across that change too. The earlier insert wins a race.
func (a *Arbitrator) coveredByOtherBot(ctx context.Context, r parequest.Request) (bool, error) {
	now := a.opt.Now()
	var covered bool
	err := a.db.Reader().QueryRowContext(ctx, `SELECT EXISTS (
		SELECT 1 FROM pa_requests
		WHERE conversation_id=? AND root_id=? AND bot_id<>? AND ack_state<>'skipped'
		AND rowid < (SELECT rowid FROM pa_requests WHERE id=?)
		AND ((ack_state='open' AND front_due_at>?) OR (ack_state='sent' AND ack_at>?)))`,
		r.ConversationID, r.RootID, r.BotID, r.ID, stamp(now), stamp(now.Add(-parequest.AckGap))).Scan(&covered)
	return covered, err
}

func changed(result sql.Result, err error) error {
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err == nil && n != 1 {
		return ErrLate
	}
	return err
}

func (s *slot) transfer(ctx context.Context) error {
	return changed(s.a.db.Writer().ExecContext(ctx, `UPDATE pa_requests
		SET state='received', answer_owner='s2', epoch=epoch+1, front_due_at=NULL, updated_at=?
		WHERE id=? AND epoch=? AND state='front' AND answer_owner='s1'`,
		stamp(s.a.opt.Now()), s.request.ID, s.request.Epoch))
}

func (s *slot) answer(ctx context.Context, text string) error {
	a, r := s.a, s.request
	actor, err := a.opt.Poster.Actor(ctx, r.BotID)
	if err != nil {
		return s.reject(ctx, errors.Join(ErrIneligible, err))
	}
	cmd := contract.SendMessageCmd{ClientMsgID: parequest.OwnPrefix + r.ID + ":answer", Actor: actor,
		ConversationID: r.ConversationID, RootID: r.RootID, Body: text}
	if err = s.stage(ctx, cmd); err != nil {
		return s.reject(ctx, err)
	}
	// Never hand off after this point: a send error may mean IM already
	// stored the answer. The durable command, not a new S1 turn, owns retry.
	s.closed = true
	ctx = context.WithoutCancel(ctx)
	if _, err = a.im.SendMessage(ctx, cmd); err != nil {
		return err
	}
	now := stamp(a.opt.Now())
	return changed(a.db.Writer().ExecContext(ctx, `UPDATE pa_requests
		SET state='done', finished_at=?, updated_at=?
		WHERE id=? AND epoch=? AND state='front' AND answer_owner='s1'`, now, now, r.ID, r.Epoch+1))
}

func (s *slot) stage(ctx context.Context, cmd contract.SendMessageCmd) error {
	tx, err := s.a.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = changed(tx.ExecContext(ctx, `UPDATE pa_requests SET epoch=epoch+1, front_due_at=NULL, updated_at=?
		WHERE id=? AND epoch=? AND state='front' AND answer_owner='s1'`,
		stamp(s.a.opt.Now()), s.request.ID, s.request.Epoch)); err != nil {
		return err
	}
	if err = s.a.opt.StageAnswer(ctx, tx, cmd); err != nil {
		return err
	}
	actor, err := s.a.check(ctx, s.request, false)
	if err != nil || actor != cmd.Actor {
		return errors.Join(ErrIneligible, err)
	}
	if !s.a.opt.Now().Before(s.due) {
		return ErrLate
	}
	return tx.Commit()
}
