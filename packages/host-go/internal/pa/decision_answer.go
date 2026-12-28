package pa

import (
	"cmp"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
)

type answerParams struct {
	OccurrenceID string         `json:"occurrenceId"`
	Target       entryTarget    `json:"target"`
	OptionID     string         `json:"optionId"`
	Inputs       map[string]any `json:"inputs"`
}
type decisionAnswer struct {
	Key    string       `json:"idempotency_key"`
	Params answerParams `json:"params"`
}
type decisionReceipt struct {
	OccurrenceID string      `json:"occurrenceId"`
	Target       entryTarget `json:"target"`
	Answered     bool        `json:"answered"`
	Revision     int64       `json:"revision"`
}
type savedAnswer struct {
	Hash                      string
	Receipt                   decisionReceipt
	InteractionID, ResponseID string
}
type decisionFlight struct {
	hash    string
	done    chan struct{}
	receipt decisionReceipt
	err     error
}

func (p answerParams) choice(response questionResponse) (decisionChoice, bool) {
	var found decisionChoice
	for _, choice := range response.Choices {
		if cmp.Or(choice.OptionID, choice.Decision) != p.OptionID {
			continue
		}
		if found.Kind != "" {
			return decisionChoice{}, false
		}
		found = choice
	}
	if found.Kind == "" {
		return found, false
	}
	seen := 0
	for _, i := range response.Inputs {
		v, ok := p.Inputs[i.ID]
		if !ok {
			if i.Required && found.Decision != "decline" {
				return found, false
			}
			continue
		}
		seen++
		valid := func(v any) bool {
			s, ok := v.(string)
			return ok && s == wireText(s, 65536) && (len(i.Choices) == 0 || slices.ContainsFunc(i.Choices, func(c inputChoice) bool { return c.Value == s }))
		}
		switch i.Type {
		case "multi_select":
			values, ok := v.([]any)
			if !ok || len(values) > 100 || (len(values) == 0 && i.Required && found.Decision != "decline") {
				return found, false
			}
			for _, x := range values {
				if !valid(x) {
					return found, false
				}
			}
		case "boolean":
			if _, ok := v.(bool); !ok {
				return found, false
			}
		default:
			if !valid(v) || (i.Required && v == "" && found.Decision != "decline") {
				return found, false
			}
		}
	}
	return found, seen == len(p.Inputs)
}

func (a *decisionAnswer) decode(r *http.Request) bool {
	raw, err := io.ReadAll(http.MaxBytesReader(nil, r.Body, maxHTTPBodyBytes))
	if err != nil {
		return false
	}
	obj, err := parseStrictOriginObject(string(raw))
	if err != nil || json.Unmarshal(raw, a) != nil {
		return false
	}
	// encoding/json accepts case-insensitive field names; Zod requires exact keys.
	hasKeys := func(v any, keys ...string) bool {
		m, ok := v.(map[string]any)
		if !ok || len(m) != len(keys) {
			return false
		}
		for _, k := range keys {
			if m[k] == nil {
				return false
			}
		}
		return true
	}
	params, _ := obj["params"].(map[string]any)
	if !hasKeys(obj, "idempotency_key", "params") || !hasKeys(params, "occurrenceId", "target", "optionId", "inputs") ||
		!hasKeys(params["target"], "kind", "channelId", "epoch", "rootId", "entryId") {
		return false
	}
	p := a.Params
	if strings.TrimSpace(a.Key) == "" || a.Key != wireText(a.Key, 192) || len(p.Inputs) > 100 ||
		p.Target.Kind != "channel_entry" || p.OccurrenceID != r.PathValue("occurrenceId") ||
		p.OptionID == "" || p.OptionID != wireText(p.OptionID, 2048) {
		return false
	}
	for _, s := range []string{p.OccurrenceID, p.Target.ChannelID, p.Target.Epoch, p.Target.RootID, p.Target.EntryID} {
		if s == "" || s != wireText(s, 128) {
			return false
		}
	}
	for k := range p.Inputs {
		if k == "" || k != wireText(k, 2048) {
			return false
		}
	}
	return true
}

func (e *Engine) handleAnswerDecision(w http.ResponseWriter, r *http.Request) {
	var a decisionAnswer
	if !a.decode(r) {
		writeJSON(w, 400, map[string]string{"error": "Invalid decision request"})
		return
	}
	receipt, err := e.answerDecision(r.Context(), a)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, 200, receipt)
}

var unavailable = fmt.Errorf("%w: decision is no longer open", ErrConflict)
var keyConflict = fmt.Errorf("%w: decision idempotency key already used", ErrConflict)

func (e *Engine) answerDecision(ctx context.Context, a decisionAnswer) (decisionReceipt, error) {
	key := fmt.Sprintf("pa.decision.receipt.%x", sha256.Sum256([]byte(a.Key)))
	raw, _ := json.Marshal(a.Params)
	hash := fmt.Sprintf("%x", sha256.Sum256(raw))
	e.answerMu.Lock()
	if f := e.answers[key]; f != nil {
		e.answerMu.Unlock()
		if f.hash != hash {
			return decisionReceipt{}, keyConflict
		}
		select {
		case <-f.done:
			return f.receipt, f.err
		case <-ctx.Done():
			return decisionReceipt{}, ctx.Err()
		}
	}
	if e.answers == nil {
		e.answers = map[string]*decisionFlight{}
	}
	f := &decisionFlight{hash: hash, done: make(chan struct{})}
	e.answers[key] = f
	e.answerMu.Unlock()
	defer func() {
		e.answerMu.Lock()
		delete(e.answers, key)
		close(f.done)
		e.answerMu.Unlock()
	}()
	f.receipt, f.err = e.submitDecision(ctx, key, hash, a.Params)
	return f.receipt, f.err
}

type ApprovalResponder interface {
	RespondInteraction(context.Context, session.RespondInteractionInput) (session.Interaction, error)
}

func (e *Engine) submitDecision(ctx context.Context, key, hash string, p answerParams) (decisionReceipt, error) {
	var zero decisionReceipt
	raw, exists, err := e.db.Settings().GetRaw(ctx, key)
	if err != nil {
		return zero, err
	}
	if exists {
		var prior savedAnswer
		if json.Unmarshal([]byte(raw), &prior) != nil || prior.Hash != hash {
			return zero, keyConflict
		}
		if prior.ResponseID == "" {
			return prior.Receipt, nil
		}
		// A reserved provider response is not success until the matching ACK.
		var status string
		err = e.db.Reader().QueryRowContext(ctx, `SELECT i.status FROM proxy_interactions i JOIN proxy_interaction_responses r
   ON r.interaction_id=i.id WHERE i.id=? AND r.response_id=?`, prior.InteractionID, prior.ResponseID).Scan(&status)
		if err == nil && status == "resolved" {
			return prior.Receipt, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return zero, unavailable
		}
		// A definitive RPC rejection removed this reservation. Retry only the same request.
	}
	cards, err := e.cards(ctx, e.ownerRooms(ctx), "")
	if err != nil {
		return zero, err
	}
	for _, item := range cards {
		if item.card.OccurrenceID != p.OccurrenceID || item.card.Target != p.Target {
			continue
		}
		choice, ok := p.choice(item.card.Response)
		if !ok {
			return zero, fmt.Errorf("%w: invalid decision answer", ErrInvalidArgument)
		}
		revision := e.clock().UnixMilli()
		if b, ok := e.UnifiedIMBridge().(interface{ ReserveOwnerRevision() uint64 }); ok {
			revision = int64(b.ReserveOwnerRevision())
		}
		receipt := decisionReceipt{p.OccurrenceID, p.Target, true, revision}
		reserve := func(tx *sql.Tx, responseID string) error {
			saved := savedAnswer{Hash: hash, Receipt: receipt, ResponseID: responseID}
			if responseID != "" {
				// Recheck the inbox handoff under the session manager's write lock.
				var permitted bool
				if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM pa_bots b WHERE b.id=? AND b.deleted_at IS NULL AND
					(b.session_id=? OR EXISTS(SELECT 1 FROM pa_assignments a JOIN inbox_items n
					 ON n.id='approval:'||? AND n.status='pending' WHERE a.id=? AND a.bot_id=b.id
					 AND a.session_id=? AND a.status IN ('running','active'))))`, item.botID, *item.SessionID, item.ID, item.assignmentID, *item.SessionID).Scan(&permitted); err != nil || !permitted {
					return unavailable
				}
				saved.InteractionID = item.ID
			}
			encoded, err := json.Marshal(saved)
			if err != nil {
				return err
			}
			res, err := tx.ExecContext(ctx, `INSERT INTO config(key,value,updated_at) VALUES(?,?,datetime('now'))
   ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at WHERE config.value=?`, key, string(encoded), raw)
			if err != nil {
				return err
			}
			if n, err := res.RowsAffected(); err != nil || n != 1 {
				return keyConflict
			}
			return nil
		}
		if item.Kind == "ask" {
			answer, optionID := "", choice.OptionID
			if choice.Kind == "ask" {
				answer = item.Options[choice.askIndex]
			} else {
				answer, _ = p.Inputs["answer"].(string)
				if strings.TrimSpace(answer) == "" {
					return zero, fmt.Errorf("%w: answer is required", ErrInvalidArgument)
				}
				optionID = "" // The submit button is not a selected PA option.
			}
			_, err = e.answerAsk(ctx, item.botID, item.ID, answer, optionID, reserve)
			if err != nil {
				return zero, unavailable
			}
		} else {
			if e.approvals == nil {
				return zero, unavailable
			}
			updated, err := e.approvals.RespondInteraction(ctx, session.RespondInteractionInput{
				SessionID: *item.SessionID, InteractionID: item.ID, Decision: choice.Decision, NativeOptionID: choice.OptionID,
				Answers: p.Inputs, ExpectedInteractionRevision: &item.revision, ResolvedBy: "im", Reserve: reserve,
			})
			if errors.Is(err, session.ErrInvalidArgument) {
				return zero, fmt.Errorf("%w: invalid approval choice", ErrInvalidArgument)
			}
			if err != nil || updated.Status != "resolved" {
				return zero, unavailable
			}
		}
		return receipt, nil
	}
	return zero, unavailable
}
