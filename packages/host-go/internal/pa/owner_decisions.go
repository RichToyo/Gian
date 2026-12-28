package pa

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"unicode/utf16"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
)

// The directory, bot list, activity and answer route must agree about when a
// worker request belongs to the owner. A linked ask represents it only once.
const liveBackingSQL = `(NULLIF(ak.interaction_id,'') IS NULL OR EXISTS (
 SELECT 1 FROM proxy_interactions p WHERE p.id=ak.interaction_id AND p.status='pending'))`

const openAskSQL = `ak.status IN ('pending','open') AND ` + liveBackingSQL

const ownerApprovalSQL = `i.status='pending' AND (i.session_id=b.session_id OR (
 EXISTS (SELECT 1 FROM pa_assignments a WHERE a.session_id=i.session_id AND a.bot_id=b.id AND a.status IN ('running','active'))
 AND EXISTS (SELECT 1 FROM inbox_items WHERE id='approval:'||i.id AND status='pending')
)) AND NOT EXISTS (SELECT 1 FROM pa_asks ak WHERE ak.bot_id=b.id AND ak.interaction_id=i.id AND ` + openAskSQL + `)`

type entryTarget struct {
	Kind      string `json:"kind"`
	ChannelID string `json:"channelId"`
	Epoch     string `json:"epoch"`
	RootID    string `json:"rootId"`
	EntryID   string `json:"entryId"`
}

type decisionChoice struct {
	askIndex int
	Kind     string `json:"kind"`
	OptionID string `json:"optionId,omitempty"`
	Decision string `json:"decision,omitempty"`
	Label    string `json:"label"`
}

type decisionInput struct {
	ID        string        `json:"id"`
	Label     string        `json:"label"`
	Type      string        `json:"type"`
	Required  bool          `json:"required"`
	Choices   []inputChoice `json:"choices,omitempty"`
	Sensitive bool          `json:"sensitive,omitempty"`
}

type inputChoice struct {
	Value       string `json:"value"`
	DisplayName string `json:"displayName"`
}

type questionResponse struct {
	Choices []decisionChoice `json:"choices"`
	Inputs  []decisionInput  `json:"inputs"`
}

type ownerDecision struct {
	OccurrenceID string           `json:"occurrenceId"`
	Target       entryTarget      `json:"target"`
	Response     questionResponse `json:"response"`
	WorkerName   string           `json:"workerName,omitempty"`
}

type decisionEntry struct {
	BotNeedsYouItem
	botID, botName, jobID, assignmentID, turnID string
	revision                                    int
	origin                                      TurnOrigin
	room                                        OwnerRoom
	card                                        ownerDecision
	resolution, resolvedAt                      string
	closed                                      bool
}

func wireText(s string, limit int) string {
	for i, r := range s {
		limit -= utf16.RuneLen(r)
		if limit < 0 {
			return s[:i]
		}
	}
	return s
}

type approvalFields struct {
	Inputs    []decisionInput
	Questions []struct {
		Question    string
		MultiSelect bool
		Options     []struct{ Label string }
	}
	CancelInputOptionalActions []string
	PlanActions, ScopeOptions  []string
	Actions                    []json.RawMessage
}

var actionLabels = map[string]string{
	"allow_once": "Allow once", "allow_session": "Allow for this session", "decline": "Decline",
	"accept_with_auto": "Accept with auto mode", "accept_with_ask": "Accept and ask before edits", "keep_planning": "Keep planning",
}

func approvalResponse(category, subject, options string) questionResponse {
	r := questionResponse{Choices: []decisionChoice{}, Inputs: []decisionInput{}}
	var fields approvalFields
	var native []session.NativeInteractionOption
	if json.Unmarshal([]byte(subject), &fields) != nil || json.Unmarshal([]byte(options), &native) != nil {
		return r
	}
	for _, i := range fields.Inputs {
		if i.ID == "" || !slices.Contains([]string{"text", "multiline_text", "single_select", "multi_select", "boolean"}, i.Type) {
			return r
		}
	}
	if len(fields.Inputs) > 0 {
		r.Inputs = fields.Inputs
	} else {
		for _, q := range fields.Questions {
			if q.Question == "" {
				return r
			}
			i := decisionInput{ID: q.Question, Label: q.Question, Type: "single_select", Required: true}
			if q.MultiSelect {
				i.Type = "multi_select"
			}
			for _, o := range q.Options {
				i.Choices = append(i.Choices, inputChoice{o.Label, o.Label})
			}
			r.Inputs = append(r.Inputs, i)
		}
	}
	if len(native) > 0 {
		for _, o := range native {
			if o.OptionID == "" {
				continue
			}
			action := "allow_once"
			switch cmp.Or(o.Kind, o.OptionID) {
			case "reject_once", "reject_always", "decline", "cancel", "dismiss", "deny", "reject", "keep_planning":
				action = "decline"
			case "allow_always", "allow_session":
				action = "allow_session"
			}
			if slices.Contains(fields.CancelInputOptionalActions, o.OptionID) {
				action = "decline"
			}
			r.Choices = append(r.Choices, decisionChoice{Kind: "native", OptionID: o.OptionID, Decision: action, Label: wireText(cmp.Or(o.Label, o.OptionID), 512)})
		}
		return r
	}
	if len(fields.Actions) > 0 {
		return r
	}
	actions := fields.PlanActions
	for _, a := range actions {
		if a != "accept_with_auto" && a != "accept_with_ask" && a != "keep_planning" {
			return r
		}
	}
	if len(actions) == 0 {
		if category == "question" && len(r.Inputs) == 0 {
			return r
		}
		actions = []string{"allow_once", "decline"}
		if category != "question" && slices.Contains(fields.ScopeOptions, "session") {
			actions = []string{"allow_once", "allow_session", "decline"}
		}
	}
	for _, a := range actions {
		r.Choices = append(r.Choices, decisionChoice{Kind: "decision", Decision: a, Label: actionLabels[a]})
	}
	return r
}

const askOriginSQL = `COALESCE((SELECT c.value FROM pa_events ev JOIN config c ON c.key='pa.event_origin.'||ev.id
 WHERE ev.bot_id=ak.bot_id AND ev.kind='ask.created' AND json_extract(ev.payload_json,'$.ask_id')=ak.id LIMIT 1),
 (SELECT value FROM config WHERE key='pa.job_origin.'||ak.job_id),'')`

func askOrigin(ctx context.Context, db sqlQueryer, botID, id string) (TurnOrigin, error) {
	var raw string
	err := db.QueryRowContext(ctx, "SELECT "+askOriginSQL+" FROM pa_asks ak WHERE ak.bot_id=? AND ak.id=?", botID, id).Scan(&raw)
	if err != nil || raw == "" {
		return TurnOrigin{Scope: SearchScopeDM}, err
	}
	return parseStoredRecordOriginStrict(raw)
}

// Load the backing identity, not a client-supplied session or interaction.
// The event origin survives later turns of the assistant in other rooms.
func (e *Engine) pendingDecisions(ctx context.Context, botID string) ([]decisionEntry, error) {
	return e.loadDecisions(ctx, botID, false)
}

// History includes terminal entries, but never widens the set used by
// attention, tasks, or answer authorization. Never read provider input values.
func (e *Engine) loadDecisions(ctx context.Context, botID string, history bool) ([]decisionEntry, error) {
	asks, approvals := openAskSQL, ownerApprovalSQL
	if history {
		asks = "(" + asks + " OR ak.status IN ('answered','resolved'))"
		approvals = "(" + approvals + ` OR (i.status='resolved' AND i.resolved_by='im' AND
 (i.session_id=b.session_id OR EXISTS (SELECT 1 FROM pa_assignments a JOIN tool_deliveries d ON d.id=a.delivery_id
 WHERE a.bot_id=b.id AND a.session_id=i.session_id AND d.turn_id=i.turn_id))))`
	}
	rows, err := e.db.Reader().QueryContext(ctx, `
 SELECT b.id,b.name,'ask',ak.id,ak.question,ak.created_at,COALESCE(ak.options_json,'[]'),
 COALESCE(ak.session_id,''),COALESCE(ak.interaction_id,''),COALESCE(ak.job_id,''),'','','',0,'','{}',
 `+askOriginSQL+`,ak.status IN ('answered','resolved') AS closed,COALESCE(ak.answer,''),COALESCE(ak.answered_at,'')
 FROM pa_bots b JOIN pa_asks ak ON ak.bot_id=b.id
 WHERE b.deleted_at IS NULL AND (?1='' OR b.id=?1) AND `+asks+`
 UNION ALL
 SELECT b.id,b.name,'approval',i.id,COALESCE(i.description,''),i.created_at,COALESCE(i.native_options_json,'[]'),
 i.session_id,i.id,COALESCE(a.job_id,''),COALESCE(a.id,''),COALESCE(a.title,''),COALESCE(i.turn_id,''),i.revision,
 i.category,COALESCE(i.subject_json,'{}'),COALESCE(c.value,''),i.status='resolved',
 COALESCE((SELECT action_id FROM proxy_interaction_responses WHERE interaction_id=i.id),i.decision,''),COALESCE(i.resolved_at,'')
 FROM pa_bots b JOIN proxy_interactions i ON `+approvals+`
 LEFT JOIN pa_assignments a ON a.rowid=COALESCE(
 (SELECT x.rowid FROM pa_assignments x JOIN tool_deliveries d ON d.id=x.delivery_id
 WHERE x.session_id=i.session_id AND x.bot_id=b.id AND d.turn_id=i.turn_id AND (i.status='resolved' OR x.status IN ('active','running')) LIMIT 1),
 (SELECT MAX(x.rowid) FROM pa_assignments x WHERE x.session_id=i.session_id AND x.bot_id=b.id AND x.status IN ('active','running')))
 LEFT JOIN config c ON c.key='pa.assignment_origin.'||a.id
 WHERE b.deleted_at IS NULL AND (?1='' OR b.id=?1)`, botID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []decisionEntry
	for rows.Next() {
		var p decisionEntry
		var created, options, sid, iid, worker, category, subject, stored string
		if err := rows.Scan(&p.botID, &p.botName, &p.Kind, &p.ID, &p.Title, &created, &options, &sid, &iid, &p.jobID, &p.assignmentID, &worker, &p.turnID, &p.revision, &category, &subject, &stored, &p.closed, &p.resolution, &p.resolvedAt); err != nil {
			return nil, err
		}
		p.At = parseTimestampMs(created)
		p.SessionID, p.InteractionID, p.TaskID = optStrValue(sid), optStrValue(iid), optStrValue(p.jobID)
		p.Options = []string{}
		p.origin = TurnOrigin{Scope: SearchScopeDM}
		if stored != "" {
			p.origin, err = parseStoredRecordOriginStrict(stored)
			if err != nil {
				return nil, err
			}
		}
		if p.Kind == "ask" {
			p.card.OccurrenceID = p.ID
			if p.closed {
				result = append(result, p)
				continue
			}
			if err := json.Unmarshal([]byte(options), &p.Options); err != nil {
				return nil, err
			}
			p.card.Response = questionResponse{Choices: []decisionChoice{}, Inputs: []decisionInput{}}
			for n, label := range p.Options {
				if strings.TrimSpace(label) == "" {
					continue
				}
				p.card.Response.Choices = append(p.card.Response.Choices, decisionChoice{Kind: "ask", askIndex: n, OptionID: fmt.Sprintf("%s/%d", p.ID, n), Label: wireText(label, 512)})
			}
			// Web submits "ask" buttons without inputs. A targeted native
			// button carries the typed answer; the backing is still a PA ask.
			if len(p.card.Response.Choices) == 0 {
				p.card.Response = questionResponse{
					Choices: []decisionChoice{{Kind: "native", OptionID: p.ID + "/answer", Decision: "allow_once", Label: "Answer"}},
					Inputs:  []decisionInput{{ID: "answer", Label: "Answer", Type: "multiline_text", Required: true}},
				}
			}
		} else {
			p.Title = cmp.Or(strings.TrimSpace(p.Title), "Approval required")
			p.Detail = category
			if worker != "" {
				p.Detail = "Worker: " + worker
				p.card.WorkerName = wireText(worker, 512)
			}
			p.card.OccurrenceID = fmt.Sprintf("approval-%x", sha256.Sum256([]byte(sid+"\x00"+p.turnID+"\x00"+iid)))
			p.card.Response = approvalResponse(category, subject, options)
			for _, choice := range p.card.Response.Choices {
				if cmp.Or(choice.OptionID, choice.Decision) == p.resolution {
					p.resolution = choice.Label
					break
				}
			}
		}
		result = append(result, p)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// History merges closed cards into the timeline before appending open
	// cards. Compare instants, not RFC 3339 asks against SQLite approvals.
	slices.SortFunc(result, func(a, b decisionEntry) int {
		if a.closed != b.closed {
			if a.closed {
				return -1
			}
			return 1
		}
		return cmp.Or(cmp.Compare(a.At, b.At), cmp.Compare(a.ID, b.ID), cmp.Compare(a.Kind, b.Kind))
	})
	return result, nil
}
