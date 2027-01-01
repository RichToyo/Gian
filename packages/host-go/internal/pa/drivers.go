package pa

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// CreateSessionRequest defines parameters for creating a bot or worker session.
type CreateSessionRequest struct {
	WorkspaceID        string
	AgentID            string
	Executor           string
	Name               string
	SessionType        string
	ApprovalMode       string
	Model              string
	ThinkingEffort     string
	SessionConfig      map[string]any
	TurnConfig         map[string]any
	Hidden             bool
	QuietForOwner      bool
	CreatedByActorKind string
	CreatedByActorID   string
}

// SendMessageRequest defines parameters for dispatching a prompt to a session,
// preserving structured attachments, context items, composer documents, and trusted turn origin.
type SendMessageRequest struct {
	SessionID               string
	Text                    string
	Busy                    string
	Items                   []map[string]any
	ContextItems            []map[string]any
	ComposerDocument        map[string]any
	Origin                  *TurnOrigin
	InternalEventKind       string
	AllowOwnerDMWorkerSteer bool
	OwnerIM                 bool
	// RequiredBotID + RequiredChannelOrigin enforce authoritative channel epoch/generation
	// revalidation inside the delivery claim SQLite transaction (M4 P0-1).
	RequiredBotID         string
	RequiredChannelOrigin *TurnOrigin
	// DeliveryID optionally reserves a caller-supplied delivery ID (e.g. sched-deliv-<runID>)
	// so persisted tool_deliveries rows and retries reuse the exact expected linkage.
	DeliveryID string
	// DisplayOrigin carries structured display metadata (dm/channel/thread/automation/connector/workbench)
	// persisted on user_message events for Bot Page turn origin badges.
	DisplayOrigin map[string]any
	TriggerKind   string
	TriggerMsgID  string
}

// BuildTurnPayload builds canonical turns.input_json and turns.config_json
// preserving structured items, context_items, composer_document, and turn_origin (P1-3).
func BuildTurnPayload(text string, items, contextItems []map[string]any, composerDoc map[string]any, model, effort string, origin *TurnOrigin) (string, string) {
	inputEnvelope := []map[string]any{{"type": "text", "text": text}}
	if len(items) > 0 {
		inputEnvelope = append(inputEnvelope, items...)
	}
	inputJSON, _ := json.Marshal(inputEnvelope)
	cfgPayload := map[string]any{
		"model":           model,
		"thinking_effort": effort,
	}
	if len(contextItems) > 0 {
		cfgPayload["context_items"] = contextItems
	}
	if composerDoc != nil {
		cfgPayload["composer_document"] = composerDoc
	}
	if origin != nil && (origin.Scope == SearchScopeDM || origin.Scope == SearchScopeChannel) {
		cfgPayload["turn_origin"] = origin
	}
	cfgJSON, _ := json.Marshal(cfgPayload)
	return string(inputJSON), string(cfgJSON)
}

// DecodeQueueStructuredColumns unmarshals persisted queue_entries structured JSON columns.
func DecodeQueueStructuredColumns(itemsNull, ctxNull, docNull sql.NullString) ([]map[string]any, []map[string]any, map[string]any) {
	var items []map[string]any
	if itemsNull.Valid && strings.TrimSpace(itemsNull.String) != "" {
		_ = json.Unmarshal([]byte(itemsNull.String), &items)
	}
	var ctxItems []map[string]any
	if ctxNull.Valid && strings.TrimSpace(ctxNull.String) != "" {
		_ = json.Unmarshal([]byte(ctxNull.String), &ctxItems)
	}
	var doc map[string]any
	if docNull.Valid && strings.TrimSpace(docNull.String) != "" {
		_ = json.Unmarshal([]byte(docNull.String), &doc)
	}
	return items, ctxItems, doc
}

// DeliveryResult describes the delivery created for a sent prompt.
type DeliveryResult struct {
	OriginBound bool     `json:"-"`
	Event       *PAEvent `json:"event,omitempty"`
	DeliveryID  string   `json:"delivery_id"`
	State       string   `json:"state"`
	SessionID   string   `json:"session_id"`
	TurnID      string   `json:"turn_id,omitempty"`
	TurnNumber  int      `json:"turn_number,omitempty"`
	QueueID     string   `json:"queue_id,omitempty"`
}

// SessionDriver decouples PA from M2 (Session/Proxy runtime) while allowing full
// end-to-end execution and testing.
type SessionDriver interface {
	CreateSession(ctx context.Context, req CreateSessionRequest) (storage.Session, error)
	SendMessage(ctx context.Context, req SendMessageRequest) (DeliveryResult, error)
	StopSession(ctx context.Context, sessionID string) (bool, error)
	GetSession(ctx context.Context, sessionID string) (storage.Session, error)
}

// DeadlineScheduler integrates pa.deadline with internal/schedule.
type DeadlineScheduler interface {
	ScheduleOneShotDeadline(ctx context.Context, botID, controlSessionID, dueAt, note, assignmentID, jobID string) (timerID string, automationID string, err error)
	CancelDeadline(ctx context.Context, controlSessionID, timerID string) error
}

// ChannelReadRequest carries pa.channel.read arguments.
type ChannelReadRequest struct {
	BotID     string
	ChannelID string
	Epoch     string
	RootID    string
	Cursor    string
	Around    string
	Limit     int
}

// ChannelReactRequest carries pa.channel.react arguments.
type ChannelReactRequest struct {
	BotID   string
	EntryID string
	Emoji   string
	Present bool
}

// ChannelReplyRequest carries pa.channel.reply arguments.
type ChannelReplyRequest struct {
	BotID           string
	Text            string
	RootID          string
	MentionedBotIDs []string
	AlsoSend        bool
}

// ChannelPostRequest carries pa.channel.post arguments.
type ChannelPostRequest struct {
	BotID           string
	ChannelID       string
	Text            string
	MentionedBotIDs []string
}

// ChannelDriver decouples PA/MCP channel operations from M5 (Unified IM).
type ChannelDriver interface {
	ReadChannel(ctx context.Context, req ChannelReadRequest) (any, error)
	ReactEntry(ctx context.Context, req ChannelReactRequest) (any, error)
	ReplyChannel(ctx context.Context, req ChannelReplyRequest) (any, error)
	PostChannel(ctx context.Context, req ChannelPostRequest) (any, error)
}

// SQLiteSessionDriver is a self-contained SessionDriver backed directly by M1's
// SQLite sessions, turns, queue_entries, and tool_deliveries tables.
type SQLiteSessionDriver struct {
	db *sqlite.DB
}

// NewSQLiteSessionDriver returns a SQLite-backed fallback SessionDriver.
func NewSQLiteSessionDriver(db *sqlite.DB) *SQLiteSessionDriver {
	return &SQLiteSessionDriver{db: db}
}

// txSessionCreator is an optional internal interface implemented by SQLiteSessionDriver
// so PA Engine can create sessions and dependent bot/assignment rows atomically inside
// a single SQLite transaction, guaranteeing zero orphan sessions on failure (R13-P1-3).
type txSessionCreator interface {
	CreateSessionTx(ctx context.Context, tx *sql.Tx, req CreateSessionRequest) (storage.Session, error)
}

func (d *SQLiteSessionDriver) buildSessionModel(ctx context.Context, req CreateSessionRequest) (storage.Session, error) {
	if d == nil || d.db == nil {
		return storage.Session{}, fmt.Errorf("%w: storage unavailable", ErrConflict)
	}
	wsID := strings.TrimSpace(req.WorkspaceID)
	rawSessType := strings.TrimSpace(req.SessionType)
	if wsID == "" {
		// P1-7: Supervised workers MUST inherit an explicit workspace — NEVER silently fall back to first DB workspace!
		// Unfiled bots (SessionType == "manager"/"pa_bot") stay unfiled (NULL workspace_id) rather than silently attaching to the first workspace!
		switch rawSessType {
		case "pa_worker", "subtask":
			return storage.Session{}, fmt.Errorf("%w: worker session requires an inherited workspace_id", ErrInvalidArgument)
		case "pa_bot", "manager":
			// Leave wsID empty so the bot session remains unfiled (workspace_id = NULL).
		default:
			var err error
			wsID, err = d.ensureDefaultWorkspace(ctx)
			if err != nil {
				return storage.Session{}, err
			}
		}
	}
	executor := strings.TrimSpace(req.Executor)
	if executor == "" && strings.TrimSpace(req.AgentID) != "" {
		if ag, err := d.db.Agents().Get(ctx, req.AgentID); err == nil {
			executor = ag.Executor
		}
	}
	if executor == "" {
		executor = "claude"
	}

	// Reconcile with M1 ToWire() allowlists: created_by_actor_kind uses
	// "internal_session" or "external_controller", and active_channel uses "web" or "im".
	actorKind := strings.TrimSpace(req.CreatedByActorKind)
	if actorKind == "" || actorKind == "pa_bot" {
		actorKind = "internal_session"
	}
	approvalMode := strings.TrimSpace(req.ApprovalMode)
	// Manager requests already resolved the advertised modes. An empty
	// selection keeps the agent default, including across offline rotation.
	if approvalMode == "" && rawSessType != "manager" {
		approvalMode = DefaultFullAccessApprovalMode(executor)
	}
	sessType := rawSessType
	switch sessType {
	case "coding", "subtask", "manager":
	case "pa_bot":
		sessType = "manager"
	case "pa_worker":
		sessType = "subtask"
	default:
		sessType = "coding"
	}

	return storage.Session{
		ID:                 uuid.NewString(),
		WorkspaceID:        strPtr(wsID),
		AgentID:            strPtr(req.AgentID),
		Executor:           executor,
		Name:               strPtr(req.Name),
		Status:             "new",
		SessionType:        sessType,
		ApprovalMode:       strPtr(approvalMode),
		Model:              strPtr(req.Model),
		ThinkingEffort:     strPtr(req.ThinkingEffort),
		ActiveChannel:      strPtr("web"),
		Hidden:             req.Hidden,
		QuietForOwner:      req.QuietForOwner,
		CreatedByActorKind: strPtr(actorKind),
		CreatedByActorID:   strPtr(req.CreatedByActorID),
		Revision:           1,
	}, nil
}

func (d *SQLiteSessionDriver) CreateSession(ctx context.Context, req CreateSessionRequest) (storage.Session, error) {
	sess, err := d.buildSessionModel(ctx, req)
	if err != nil {
		return storage.Session{}, err
	}
	created, err := d.db.Sessions().Create(ctx, sess)
	if err != nil {
		return storage.Session{}, err
	}
	if len(req.SessionConfig) > 0 || len(req.TurnConfig) > 0 {
		var sessCfgJSON, turnCfgJSON sql.NullString
		if len(req.SessionConfig) > 0 {
			if b, mErr := json.Marshal(req.SessionConfig); mErr == nil {
				sessCfgJSON = sql.NullString{String: string(b), Valid: true}
			}
		}
		if len(req.TurnConfig) > 0 {
			if b, mErr := json.Marshal(req.TurnConfig); mErr == nil {
				turnCfgJSON = sql.NullString{String: string(b), Valid: true}
			}
		}
		_, _ = d.db.Writer().ExecContext(ctx, `
			UPDATE sessions
			SET session_config_json = COALESCE(?, session_config_json),
			    turn_config_json = COALESCE(?, turn_config_json)
			WHERE id = ?
		`, sessCfgJSON, turnCfgJSON, created.ID)
	}
	return created, nil
}

// CreateSessionTx inserts a session row inside an existing caller SQLite transaction,
// checking RowsAffected()==1 so dependent PA writes roll back atomically on failure (R13-P1-3).
func (d *SQLiteSessionDriver) CreateSessionTx(ctx context.Context, tx *sql.Tx, req CreateSessionRequest) (storage.Session, error) {
	sess, err := d.buildSessionModel(ctx, req)
	if err != nil {
		return storage.Session{}, err
	}
	nullPtr := func(p *string) sql.NullString {
		if p == nil || *p == "" {
			return sql.NullString{}
		}
		return sql.NullString{String: *p, Valid: true}
	}
	var sessCfgJSON, turnCfgJSON sql.NullString
	if len(req.SessionConfig) > 0 {
		if b, mErr := json.Marshal(req.SessionConfig); mErr == nil {
			sessCfgJSON = sql.NullString{String: string(b), Valid: true}
		}
	}
	if len(req.TurnConfig) > 0 {
		if b, mErr := json.Marshal(req.TurnConfig); mErr == nil {
			turnCfgJSON = sql.NullString{String: string(b), Valid: true}
		}
	}
	res, err := tx.ExecContext(ctx, `
		INSERT INTO sessions (
			id, workspace_id, agent_id, executor, name, status, session_type,
			approval_mode, model, thinking_effort, active_channel,
			hidden, quiet_for_owner, session_config_json, turn_config_json,
			revision, created_by_actor_kind, created_by_actor_id
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, sess.ID, nullPtr(sess.WorkspaceID), nullPtr(sess.AgentID), sess.Executor,
		nullPtr(sess.Name), sess.Status, sess.SessionType, nullPtr(sess.ApprovalMode),
		nullPtr(sess.Model), nullPtr(sess.ThinkingEffort), nullPtr(sess.ActiveChannel),
		boolToInt(sess.Hidden), boolToInt(sess.QuietForOwner), sessCfgJSON, turnCfgJSON,
		sess.Revision, nullPtr(sess.CreatedByActorKind), nullPtr(sess.CreatedByActorID))
	if err != nil {
		return storage.Session{}, err
	}
	if n, raErr := res.RowsAffected(); raErr != nil || n != 1 {
		return storage.Session{}, fmt.Errorf("failed to create session %q (affected=%d)", sess.ID, n)
	}
	// R14-P1-3: Read back the persisted row inside tx so any trigger/DB-modified columns
	// (e.g., model, agent_id, thinking_effort, workspace_id) are returned and validated!
	return readSessionTx(ctx, tx, sess.ID)
}

// readSessionTx reads the complete persisted sessions row inside an active SQLite transaction
// (R14-P1-3, R15-P1-7).
func readSessionTx(ctx context.Context, tx *sql.Tx, sessionID string) (storage.Session, error) {
	var (
		persisted                                                       storage.Session
		wsID, taskID, agentID, name, approvalMode, model, effort        sql.NullString
		serviceTier, nativeSessID, wtPath, wtBranch, baseBranch         sql.NullString
		wtOutcome, summary, completedAt, activeChan                     sql.NullString
		pinnedAt, laterAt, remindAt, createdByKind, createdByID         sql.NullString
		pinnedInt, archivedInt, hiddenInt, unreadInt, quietInt, laterIn int
	)
	if scanErr := tx.QueryRowContext(ctx, `
		SELECT
			id, workspace_id, task_id, agent_id, executor, name, status, session_type,
			approval_mode, model, thinking_effort, service_tier, native_session_id,
			worktree_path, worktree_branch, base_branch, worktree_outcome, summary,
			completed_at, active_channel, pinned, pinned_at, archived, hidden, unread,
			quiet_for_owner, later, later_at, remind_at, sort_order, revision,
			created_by_actor_kind, created_by_actor_id, created_at, updated_at
		FROM sessions WHERE id = ?
	`, sessionID).Scan(
		&persisted.ID, &wsID, &taskID, &agentID, &persisted.Executor, &name, &persisted.Status, &persisted.SessionType,
		&approvalMode, &model, &effort, &serviceTier, &nativeSessID,
		&wtPath, &wtBranch, &baseBranch, &wtOutcome, &summary,
		&completedAt, &activeChan, &pinnedInt, &pinnedAt, &archivedInt, &hiddenInt, &unreadInt,
		&quietInt, &laterIn, &laterAt, &remindAt, &persisted.SortOrder, &persisted.Revision,
		&createdByKind, &createdByID, &persisted.CreatedAt, &persisted.UpdatedAt,
	); scanErr != nil {
		return storage.Session{}, fmt.Errorf("failed to read back persisted session %q: %w", sessionID, scanErr)
	}
	toPtr := func(ns sql.NullString) *string {
		if !ns.Valid {
			return nil
		}
		v := ns.String
		return &v
	}
	persisted.WorkspaceID = toPtr(wsID)
	persisted.TaskID = toPtr(taskID)
	persisted.AgentID = toPtr(agentID)
	persisted.Name = toPtr(name)
	persisted.ApprovalMode = toPtr(approvalMode)
	persisted.Model = toPtr(model)
	persisted.ThinkingEffort = toPtr(effort)
	persisted.ServiceTier = toPtr(serviceTier)
	persisted.NativeSessionID = toPtr(nativeSessID)
	persisted.WorktreePath = toPtr(wtPath)
	persisted.WorktreeBranch = toPtr(wtBranch)
	persisted.BaseBranch = toPtr(baseBranch)
	persisted.WorktreeOutcome = toPtr(wtOutcome)
	persisted.Summary = toPtr(summary)
	persisted.CompletedAt = toPtr(completedAt)
	persisted.ActiveChannel = toPtr(activeChan)
	persisted.Pinned = pinnedInt != 0
	persisted.PinnedAt = toPtr(pinnedAt)
	persisted.Archived = archivedInt != 0
	persisted.Hidden = hiddenInt != 0
	persisted.Unread = unreadInt != 0
	persisted.QuietForOwner = quietInt != 0
	persisted.Later = laterIn != 0
	persisted.LaterAt = toPtr(laterAt)
	persisted.RemindAt = toPtr(remindAt)
	persisted.CreatedByActorKind = toPtr(createdByKind)
	persisted.CreatedByActorID = toPtr(createdByID)
	return persisted, nil
}

func (d *SQLiteSessionDriver) appendOwnerEvent(ctx context.Context, tx *sql.Tx, sid, tid, text string, items, contextItems []map[string]any, doc map[string]any, steer bool, deliveryID string, displayOrigin map[string]any) error {
	data := map[string]any{"text": text, "input": items, "context_items": contextItems, "composer_document": doc}
	if steer {
		data["steered"] = true
	}
	if strings.TrimSpace(deliveryID) != "" {
		data["delivery_id"] = strings.TrimSpace(deliveryID)
	}
	if len(displayOrigin) > 0 {
		data["origin"] = displayOrigin
	}
	_, err := session.NewEventStore(d.db, nil).AppendEventTx(ctx, tx, "", sid, tid, uuid.NewString(), "user_message", data, "")
	return err
}

// MoveSessionWorkspace updates the session's workspace_id and resets native_session_id
// so the next turn begins cleanly in the new workspace.
func (d *SQLiteSessionDriver) MoveSessionWorkspace(ctx context.Context, sessionID, workspaceID string) (storage.Session, error) {
	if d == nil || d.db == nil {
		return storage.Session{}, fmt.Errorf("%w: storage unavailable", ErrConflict)
	}
	sess, err := d.db.Sessions().Get(ctx, sessionID)
	if err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			return storage.Session{}, ErrNotFound
		}
		return storage.Session{}, err
	}
	if derefStr(sess.WorkspaceID) == workspaceID {
		return sess, nil
	}
	if _, err := d.db.Workspaces().Get(ctx, workspaceID); err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			return storage.Session{}, fmt.Errorf("%w: workspace %q not found", ErrNotFound, workspaceID)
		}
		return storage.Session{}, err
	}
	if sess.WorktreePath != nil && strings.TrimSpace(*sess.WorktreePath) != "" {
		return storage.Session{}, fmt.Errorf("%w: a conversation in a worktree cannot change workspace", ErrConflict)
	}
	var runningTurns int
	if err := d.db.Reader().QueryRowContext(ctx,
		`SELECT COUNT(1) FROM turns WHERE session_id = ? AND status IN ('running', 'waiting_interaction')`,
		sessionID,
	).Scan(&runningTurns); err == nil && runningTurns > 0 {
		return storage.Session{}, fmt.Errorf("%w: cannot change workspace while a turn is running", ErrConflict)
	}
	if _, err := d.db.Writer().ExecContext(ctx, `
		UPDATE sessions
		SET workspace_id = ?, native_session_id = NULL, revision = revision + 1, updated_at = datetime('now')
		WHERE id = ?
	`, workspaceID, sessionID); err != nil {
		return storage.Session{}, err
	}
	return d.db.Sessions().Get(ctx, sessionID)
}

var errSteerOrigin = fmt.Errorf("%w: cannot steer message with mismatched conversation origin", ErrConflict)

func (d *SQLiteSessionDriver) SendMessage(ctx context.Context, req SendMessageRequest) (DeliveryResult, error) {
	if d == nil || d.db == nil {
		return DeliveryResult{}, fmt.Errorf("%w: storage unavailable", ErrConflict)
	}
	if strings.TrimSpace(req.Text) == "" && len(req.Items) == 0 && len(req.ContextItems) == 0 && req.ComposerDocument == nil {
		return DeliveryResult{}, ErrInvalidArgument
	}
	busy := strings.TrimSpace(req.Busy)
	if busy == "" {
		busy = "queue"
	}

	tx, err := d.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return DeliveryResult{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var status string
	var modelNull, effortNull sql.NullString
	err = tx.QueryRowContext(ctx,
		`SELECT status, model, thinking_effort FROM sessions WHERE id = ?`,
		req.SessionID,
	).Scan(&status, &modelNull, &effortNull)
	if errors.Is(err, sql.ErrNoRows) {
		return DeliveryResult{}, storage.ErrNotFound
	}
	if err != nil {
		return DeliveryResult{}, err
	}
	if status == "closed" {
		return DeliveryResult{}, fmt.Errorf("%w: session is closed", ErrConflict)
	}

	reqDeliveryID := strings.TrimSpace(req.DeliveryID)
	if reqDeliveryID != "" {
		var exSessID, exState string
		var exTurnID, exQueueID sql.NullString
		var exTurnNum sql.NullInt64
		qErr := tx.QueryRowContext(ctx, `
			SELECT session_id, turn_id, turn_number, queue_id, state
			FROM tool_deliveries WHERE id = ?
		`, reqDeliveryID).Scan(&exSessID, &exTurnID, &exTurnNum, &exQueueID, &exState)
		if qErr == nil {
			if exSessID != req.SessionID {
				return DeliveryResult{}, fmt.Errorf("%w: delivery_id %q already bound to session %q", ErrConflict, reqDeliveryID, exSessID)
			}
			return DeliveryResult{
				DeliveryID: reqDeliveryID,
				State:      exState,
				SessionID:  exSessID,
				TurnID:     exTurnID.String,
				TurnNumber: int(exTurnNum.Int64),
				QueueID:    exQueueID.String,
			}, nil
		} else if !errors.Is(qErr, sql.ErrNoRows) {
			return DeliveryResult{}, qErr
		}
	}

	// M5-B (M4 P0-1): Revalidate authoritative channel epoch/membership_generation INSIDE
	// the delivery claim transaction so concurrent membership advances cannot slip through!
	if req.RequiredBotID != "" && req.RequiredChannelOrigin != nil && req.RequiredChannelOrigin.Scope == SearchScopeChannel {
		activeOrig, aErr := verifyBotActiveTurnOriginQuery(ctx, tx, req.RequiredBotID)
		if aErr != nil {
			return DeliveryResult{}, fmt.Errorf("%w: cannot verify active channel provenance: %v", ErrConflict, aErr)
		}
		if activeOrig.Scope == SearchScopeChannel && activeOrig.ChannelID == req.RequiredChannelOrigin.ChannelID {
			if activeOrig.Epoch != req.RequiredChannelOrigin.Epoch || activeOrig.MembershipGeneration != req.RequiredChannelOrigin.MembershipGeneration {
				return DeliveryResult{}, fmt.Errorf("%w: stale or mismatched channel epoch/membership_generation during delivery claim", ErrConflict)
			}
		}
	}

	var itemsJSON, ctxItemsJSON, docJSON sql.NullString
	if len(req.Items) > 0 {
		if b, err := json.Marshal(req.Items); err == nil {
			itemsJSON = sql.NullString{String: string(b), Valid: true}
		}
	}
	if len(req.ContextItems) > 0 {
		if b, err := json.Marshal(req.ContextItems); err == nil {
			ctxItemsJSON = sql.NullString{String: string(b), Valid: true}
		}
	}
	if req.ComposerDocument != nil {
		if b, err := json.Marshal(req.ComposerDocument); err == nil {
			docJSON = sql.NullString{String: string(b), Valid: true}
		}
	}

	// Enforce single active turn invariant: when running, queue, fail, or steer the EXISTING active turn (P1-3).
	if status == "running" {
		if busy == "fail" {
			return DeliveryResult{}, fmt.Errorf("%w: session is busy", ErrConflict)
		}
		enqueue := func() (DeliveryResult, error) {
			queueID := uuid.NewString()
			deliveryID := reqDeliveryID
			if deliveryID == "" {
				deliveryID = uuid.NewString()
			}
			var nextPos int
			if err := tx.QueryRowContext(ctx,
				`SELECT COALESCE(MAX(position), 0) + 1 FROM queue_entries WHERE session_id = ?`,
				req.SessionID,
			).Scan(&nextPos); err != nil {
				return DeliveryResult{}, err
			}
			qInsRes, err := tx.ExecContext(ctx, `
				INSERT INTO queue_entries (
					id, session_id, position, text, items_json, context_items_json, composer_document_json
				) VALUES (?, ?, ?, ?, ?, ?, ?)
			`, queueID, req.SessionID, nextPos, req.Text, itemsJSON, ctxItemsJSON, docJSON)
			if err != nil {
				return DeliveryResult{}, err
			}
			if n, raErr := qInsRes.RowsAffected(); raErr != nil || n != 1 {
				return DeliveryResult{}, fmt.Errorf("failed to insert queue entry %q (affected=%d)", queueID, n)
			}
			var cfgSnap sql.NullString
			snapMap := map[string]any{}
			if text := session.PADispatchFromContext(ctx, req.SessionID).DisplayText; text != "" {
				snapMap["display_text"] = text
				snapMap["display_origin"] = req.DisplayOrigin
			}
			if req.Origin != nil {
				snapMap["turn_origin"] = req.Origin
				snapMap["owner_im"] = req.OwnerIM
				snapMap["internal_event_kind"] = req.InternalEventKind
			}
			if tk := strings.TrimSpace(req.TriggerKind); tk != "" {
				snapMap["trigger_kind"] = tk
			}
			if tm := strings.TrimSpace(req.TriggerMsgID); tm != "" {
				snapMap["trigger_msg_id"] = tm
			}
			if len(snapMap) > 0 {
				if b, err := json.Marshal(snapMap); err == nil {
					cfgSnap = sql.NullString{String: string(b), Valid: true}
				}
			}
			dInsRes, err := tx.ExecContext(ctx, `
				INSERT INTO tool_deliveries (id, session_id, queue_id, state, config_snapshot_json)
				VALUES (?, ?, ?, 'queued', ?)
			`, deliveryID, req.SessionID, queueID, cfgSnap)
			if err != nil {
				return DeliveryResult{}, err
			}
			if n, raErr := dInsRes.RowsAffected(); raErr != nil || n != 1 {
				return DeliveryResult{}, fmt.Errorf("failed to insert queued delivery %q (affected=%d)", deliveryID, n)
			}
			sUpdRes, err := tx.ExecContext(ctx, `
				UPDATE sessions SET revision = revision + 1, updated_at = datetime('now') WHERE id = ?
			`, req.SessionID)
			if err != nil {
				return DeliveryResult{}, err
			}
			if n, raErr := sUpdRes.RowsAffected(); raErr != nil || n != 1 {
				return DeliveryResult{}, fmt.Errorf("failed to bump session revision on queue (affected=%d)", n)
			}
			if err := tx.Commit(); err != nil {
				return DeliveryResult{}, err
			}
			return DeliveryResult{
				DeliveryID: deliveryID,
				State:      "queued",
				SessionID:  req.SessionID,
				QueueID:    queueID,
			}, nil
		}
		if busy == "queue" {
			return enqueue()
		}
		if busy == "steer" {
			// P1-3 & R12-P1-1: Steer the EXISTING active running turn — NEVER launch a second concurrent running turn,
			// reject >1 simultaneously running turns (fail closed), validate embedded origin identity, and assert
			// RowsAffected()==1 on EVERY steering mutation!
			type runningTurnRow struct {
				id       string
				turnNum  int
				inputStr string
				cfgStr   string
			}
			var runningRows []runningTurnRow
			tRows, qErr := tx.QueryContext(ctx, `
				SELECT id, turn_number, COALESCE(input_json, ''), COALESCE(config_json, '')
				FROM turns WHERE session_id = ? AND status = 'running'
				ORDER BY turn_number DESC LIMIT 2
			`, req.SessionID)
			if qErr != nil {
				return DeliveryResult{}, qErr
			}
			for tRows.Next() {
				var r runningTurnRow
				if sErr := tRows.Scan(&r.id, &r.turnNum, &r.inputStr, &r.cfgStr); sErr != nil {
					_ = tRows.Close()
					return DeliveryResult{}, sErr
				}
				runningRows = append(runningRows, r)
			}
			if rErr := tRows.Err(); rErr != nil {
				_ = tRows.Close()
				return DeliveryResult{}, rErr
			}
			_ = tRows.Close()
			if len(runningRows) > 1 {
				return DeliveryResult{}, fmt.Errorf("%w: session %q has %d simultaneously running turns; refusing to steer", ErrConflict, req.SessionID, len(runningRows))
			}
			if len(runningRows) == 1 && runningRows[0].id != "" {
				activeTurnID := runningRows[0].id
				activeTurnNum := runningRows[0].turnNum
				activeInputStr := runningRows[0].inputStr
				activeCfgStr := runningRows[0].cfgStr

				var existingItems []map[string]any
				_ = json.Unmarshal([]byte(activeInputStr), &existingItems)
				existingItems = append(existingItems, map[string]any{"type": "text", "text": req.Text, "steered": true})
				if len(req.Items) > 0 {
					existingItems = append(existingItems, req.Items...)
				}
				newInputJSON, _ := json.Marshal(existingItems)

				existingCfg := map[string]any{}
				if strings.TrimSpace(activeCfgStr) != "" {
					if uErr := json.Unmarshal([]byte(activeCfgStr), &existingCfg); uErr != nil {
						return DeliveryResult{}, fmt.Errorf("%w: malformed running turn config_json", ErrConflict)
					}
				}
				// Add-P0-1, R12-P0-1, R13-P0-1 & R13-P1-2: Strictly validate BOTH active turn origin AND incoming
				// req.Origin (rejecting duplicate/case-variant keys, mismatched/stale TurnID, and cross-origin steering)!
				activeOrigin, _, aOrigErr := ExtractTurnOriginFromConfigStrict(activeCfgStr)
				if aOrigErr != nil {
					return DeliveryResult{}, fmt.Errorf("%w: invalid running turn origin: %v", ErrConflict, aOrigErr)
				}
				if activeOrigin != nil && activeOrigin.TurnID != "" && activeOrigin.TurnID != activeTurnID {
					return DeliveryResult{}, fmt.Errorf("%w: running turn %q embedded origin turn_id %q mismatch", ErrConflict, activeTurnID, activeOrigin.TurnID)
				}
				if req.Origin != nil {
					if vErr := ValidateTurnOriginInvariants(*req.Origin); vErr != nil {
						return DeliveryResult{}, fmt.Errorf("%w: invalid incoming steering origin: %v", ErrConflict, vErr)
					}
					if req.Origin.TurnID != "" && req.Origin.TurnID != activeTurnID {
						return DeliveryResult{}, fmt.Errorf("%w: incoming steering origin turn_id %q mismatches active turn %q", ErrConflict, req.Origin.TurnID, activeTurnID)
					}
				}
				if activeOrigin != nil && req.Origin != nil {
					if activeOrigin.Scope != req.Origin.Scope || activeOrigin.ChannelID != req.Origin.ChannelID {
						// A turn-specific steer cannot be replayed against a fresh turn.
						if req.Origin.TurnID != "" {
							return DeliveryResult{}, errSteerOrigin
						}
						return enqueue()
					}
					if activeOrigin.Epoch != req.Origin.Epoch ||
						activeOrigin.RootID != req.Origin.RootID ||
						activeOrigin.MembershipGeneration != req.Origin.MembershipGeneration {
						return DeliveryResult{}, errSteerOrigin
					}
				} else if (activeOrigin != nil) != (req.Origin != nil) {
					// P0-5: Reject ALL asymmetric missing provenance (untagged -> channel, untagged -> DM, tagged -> untagged).
					return DeliveryResult{}, fmt.Errorf("%w: cannot steer across asymmetric conversation provenance", ErrConflict)
				}
				if len(req.ContextItems) > 0 {
					var mergedCtx []any
					if prev, ok := existingCfg["context_items"].([]any); ok {
						mergedCtx = append(mergedCtx, prev...)
					}
					for _, ci := range req.ContextItems {
						mergedCtx = append(mergedCtx, ci)
					}
					existingCfg["context_items"] = mergedCtx
				}
				if req.ComposerDocument != nil {
					var docs []any
					if prevDocs, ok := existingCfg["composer_documents"].([]any); ok {
						docs = append(docs, prevDocs...)
					} else if prevDoc, ok := existingCfg["composer_document"].(map[string]any); ok && prevDoc != nil {
						docs = append(docs, prevDoc)
					}
					docs = append(docs, req.ComposerDocument)
					existingCfg["composer_documents"] = docs
					existingCfg["composer_document"] = MergeComposerDocuments(docs)
				}
				if req.Origin != nil && activeOrigin == nil && (req.Origin.Scope == SearchScopeDM || req.Origin.Scope == SearchScopeChannel) {
					existingCfg["turn_origin"] = req.Origin
				}
				newCfgJSON, _ := json.Marshal(existingCfg)

				tUpdRes, err := tx.ExecContext(ctx, `
					UPDATE turns SET input_json = ?, config_json = ? WHERE id = ? AND status = 'running'
				`, string(newInputJSON), string(newCfgJSON), activeTurnID)
				if err != nil {
					return DeliveryResult{}, err
				}
				if n, raErr := tUpdRes.RowsAffected(); raErr != nil || n != 1 {
					return DeliveryResult{}, fmt.Errorf("failed to persist steered turn %q update (affected=%d)", activeTurnID, n)
				}

				deliveryID := reqDeliveryID
				if deliveryID == "" {
					deliveryID = uuid.NewString()
				}
				if err := d.appendOwnerEvent(ctx, tx, req.SessionID, activeTurnID, req.Text, req.Items, req.ContextItems, req.ComposerDocument, true, deliveryID, req.DisplayOrigin); err != nil {
					return DeliveryResult{}, err
				}
				dInsRes, err := tx.ExecContext(ctx, `
					INSERT INTO tool_deliveries (id, session_id, turn_id, turn_number, state, config_snapshot_json)
					VALUES (?, ?, ?, ?, 'steered', ?)
				`, deliveryID, req.SessionID, activeTurnID, activeTurnNum, string(newCfgJSON))
				if err != nil {
					return DeliveryResult{}, err
				}
				if n, raErr := dInsRes.RowsAffected(); raErr != nil || n != 1 {
					return DeliveryResult{}, fmt.Errorf("failed to insert steered delivery %q (affected=%d)", deliveryID, n)
				}

				sUpdRes, err := tx.ExecContext(ctx, `
					UPDATE sessions SET revision = revision + 1, updated_at = datetime('now') WHERE id = ?
				`, req.SessionID)
				if err != nil {
					return DeliveryResult{}, err
				}
				if n, raErr := sUpdRes.RowsAffected(); raErr != nil || n != 1 {
					return DeliveryResult{}, fmt.Errorf("failed to bump session revision on steer (affected=%d)", n)
				}
				if err := tx.Commit(); err != nil {
					return DeliveryResult{}, err
				}
				_ = d.db.RecordTurnFeedback(context.WithoutCancel(ctx), sqlite.TurnFeedbackEvent{
					Kind:      "steer",
					TurnID:    activeTurnID,
					SessionID: req.SessionID,
					ActorKind: session.FeedbackActorKindFromContext(ctx),
				})
				return DeliveryResult{
					DeliveryID: deliveryID,
					State:      "steered",
					SessionID:  req.SessionID,
					TurnID:     activeTurnID,
					TurnNumber: activeTurnNum,
				}, nil
			}
		}
	}

	// R11-P0-1: Enforce single-running-turn invariant on write/transition BEFORE starting a new turn,
	// AND verify RowsAffected()==1 on EVERY initial delivery write (turns INSERT, tool_deliveries INSERT,
	// and sessions status='running' UPDATE) so ignored writes roll back cleanly!
	var existingRunning int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ? AND status = 'running'`, req.SessionID).Scan(&existingRunning); err != nil {
		return DeliveryResult{}, err
	}
	if existingRunning > 0 {
		return DeliveryResult{}, fmt.Errorf("%w: session %q already has %d active running turn(s)", ErrConflict, req.SessionID, existingRunning)
	}

	deliveryID := reqDeliveryID
	if deliveryID == "" {
		deliveryID = uuid.NewString()
	}
	turnID := uuid.NewString()
	var nextTurn int
	if err := tx.QueryRowContext(ctx,
		`SELECT COALESCE(MAX(turn_number), 0) + 1 FROM turns WHERE session_id = ?`,
		req.SessionID,
	).Scan(&nextTurn); err != nil {
		return DeliveryResult{}, err
	}

	inputJSON, cfgJSON := BuildTurnPayload(
		req.Text, req.Items, req.ContextItems, req.ComposerDocument,
		modelNull.String, effortNull.String, req.Origin,
	)
	if strings.HasPrefix(req.InternalEventKind, "worker.") {
		var cfg map[string]any
		if err := json.Unmarshal([]byte(cfgJSON), &cfg); err != nil {
			return DeliveryResult{}, err
		}
		cfg["internal_event_kind"] = req.InternalEventKind
		rawCfg, _ := json.Marshal(cfg)
		cfgJSON = string(rawCfg)
	}

	paDisp := session.PADispatchFromContext(ctx, req.SessionID)
	trigKind := resolveSQLiteDriverTriggerKind(req.TriggerKind, paDisp.TriggerKind, req.InternalEventKind, req.Origin, req.DisplayOrigin)
	trigMsgID := strings.TrimSpace(req.TriggerMsgID)
	if trigMsgID == "" {
		trigMsgID = strings.TrimSpace(paDisp.TriggerMsgID)
	}
	memInjected := 0
	if nextTurn == 1 && paDisp.Memory != nil {
		memInjected = len(paDisp.Memory())
	}
	compactedInt := 0
	if paDisp.CompactedBeforeTurn {
		compactedInt = 1
	}
	tInsRes, err := tx.ExecContext(ctx, `
		INSERT INTO turns (
			id, session_id, turn_number, status, input_json, config_json,
			trigger_kind, trigger_msg_id, compacted_before_turn, memory_injected_bytes
		)
		VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, ?)
	`, turnID, req.SessionID, nextTurn, inputJSON, cfgJSON,
		sqlNullTrimmed(trigKind), sqlNullTrimmed(trigMsgID), compactedInt, memInjected)
	if err != nil {
		return DeliveryResult{}, err
	}
	if n, raErr := tInsRes.RowsAffected(); raErr != nil || n != 1 {
		return DeliveryResult{}, fmt.Errorf("failed to insert running turn %q (affected=%d)", turnID, n)
	}
	if err := d.appendOwnerEvent(ctx, tx, req.SessionID, turnID, req.Text, req.Items, req.ContextItems, req.ComposerDocument, false, deliveryID, req.DisplayOrigin); err != nil {
		return DeliveryResult{}, err
	}
	// Only the existing-turn update above is a steer. Session status can
	// still be running after the last turn ended; this new turn needs a binding.
	const state = "started"
	dInsRes, err := tx.ExecContext(ctx, `
		INSERT INTO tool_deliveries (id, session_id, turn_id, turn_number, state, config_snapshot_json)
		VALUES (?, ?, ?, ?, ?, ?)
	`, deliveryID, req.SessionID, turnID, nextTurn, state, cfgJSON)
	if err != nil {
		return DeliveryResult{}, err
	}
	if n, raErr := dInsRes.RowsAffected(); raErr != nil || n != 1 {
		return DeliveryResult{}, fmt.Errorf("failed to insert delivery %q (affected=%d)", deliveryID, n)
	}
	sUpdRes, err := tx.ExecContext(ctx, `
		UPDATE sessions SET status = 'running', revision = revision + 1, updated_at = datetime('now')
		WHERE id = ?
	`, req.SessionID)
	if err != nil {
		return DeliveryResult{}, err
	}
	if n, raErr := sUpdRes.RowsAffected(); raErr != nil || n != 1 {
		return DeliveryResult{}, fmt.Errorf("failed to mark session %q running (affected=%d)", req.SessionID, n)
	}
	if err := tx.Commit(); err != nil {
		return DeliveryResult{}, err
	}

	return DeliveryResult{
		DeliveryID: deliveryID,
		State:      state,
		SessionID:  req.SessionID,
		TurnID:     turnID,
		TurnNumber: nextTurn,
	}, nil
}

// CompleteActiveTurn transitions the running turn of sessionID to completed and
// drains the next queued entry in FIFO order if one exists.
func (d *SQLiteSessionDriver) CompleteActiveTurn(ctx context.Context, sessionID string) (*DeliveryResult, error) {
	if d == nil || d.db == nil {
		return nil, fmt.Errorf("%w: storage unavailable", ErrConflict)
	}
	tx, err := d.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	// R9-P0-2: Count active running turns and deliveries INSIDE tx and verify RowsAffected matches
	// so ignored/failed turn-status updates NEVER leave orphaned running turns authorizing DM memory!
	var runningTurns int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ? AND status = 'running'`, sessionID).Scan(&runningTurns); err != nil {
		return nil, err
	}
	if runningTurns > 0 {
		tRes, err := tx.ExecContext(ctx, `
			UPDATE turns SET status = 'completed', stop_reason = 'completed', completed_at = datetime('now')
			WHERE session_id = ? AND status = 'running'
		`, sessionID)
		if err != nil {
			return nil, err
		}
		if n, raErr := tRes.RowsAffected(); raErr != nil || n != int64(runningTurns) {
			return nil, fmt.Errorf("failed to complete running turns (expected=%d affected=%d)", runningTurns, n)
		}
	}
	var activeDelivs int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM tool_deliveries WHERE session_id = ? AND state IN ('started', 'steered')`, sessionID).Scan(&activeDelivs); err != nil {
		return nil, err
	}
	if activeDelivs > 0 {
		dRes, err := tx.ExecContext(ctx, `
			UPDATE tool_deliveries SET state = 'completed', updated_at = datetime('now')
			WHERE session_id = ? AND state IN ('started', 'steered')
		`, sessionID)
		if err != nil {
			return nil, err
		}
		if n, raErr := dRes.RowsAffected(); raErr != nil || n != int64(activeDelivs) {
			return nil, fmt.Errorf("failed to complete active deliveries (expected=%d affected=%d)", activeDelivs, n)
		}
	}

	// Pop oldest queued entry if present.
	var qID, qText string
	var itemsNull, ctxNull, docNull sql.NullString
	err = tx.QueryRowContext(ctx, `
		SELECT id, text, items_json, context_items_json, composer_document_json
		FROM queue_entries WHERE session_id = ? ORDER BY `+session.QueueOrderSQL+`, created_at ASC LIMIT 1
	`, sessionID).Scan(&qID, &qText, &itemsNull, &ctxNull, &docNull)
	if errors.Is(err, sql.ErrNoRows) {
		sRes, err := tx.ExecContext(ctx, `
			UPDATE sessions SET status = 'done', revision = revision + 1, updated_at = datetime('now')
			WHERE id = ?
		`, sessionID)
		if err != nil {
			return nil, err
		}
		if n, raErr := sRes.RowsAffected(); raErr != nil || n != 1 {
			return nil, fmt.Errorf("failed to mark session done on drain (affected=%d)", n)
		}
		// R8-P1-1 & R9-P0-2: Atomically clear/invalidate the completed turn's stored bot origin upon drain!
		var botID string
		if bErr := tx.QueryRowContext(ctx, `SELECT id FROM pa_bots WHERE session_id = ? AND deleted_at IS NULL`, sessionID).Scan(&botID); bErr == nil && botID != "" {
			var origCnt int
			if cErr := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = ?`, paOriginKeyPrefix+botID).Scan(&origCnt); cErr != nil {
				return nil, cErr
			}
			if origCnt > 0 {
				oRes, dErr := tx.ExecContext(ctx, `DELETE FROM config WHERE key = ?`, paOriginKeyPrefix+botID)
				if dErr != nil {
					return nil, dErr
				}
				if n, raErr := oRes.RowsAffected(); raErr != nil || n != int64(origCnt) {
					return nil, fmt.Errorf("failed to clear completed bot origin (expected=%d affected=%d)", origCnt, n)
				}
			}
		} else if bErr != nil && !errors.Is(bErr, sql.ErrNoRows) {
			return nil, bErr
		}
		return nil, tx.Commit()
	}
	if err != nil {
		return nil, err
	}

	// R10-P1-1: Verify BOTH err AND exact RowsAffected()==1 on EVERY mandatory queued-transition write
	// inside the transaction so ignored DELETE/UPDATE/INSERT triggers roll back cleanly!
	qDelRes, err := tx.ExecContext(ctx, `DELETE FROM queue_entries WHERE id = ?`, qID)
	if err != nil {
		return nil, err
	}
	if n, raErr := qDelRes.RowsAffected(); raErr != nil || n != 1 {
		return nil, fmt.Errorf("failed to delete dequeued entry %q (affected=%d)", qID, n)
	}

	var modelNull, effortNull sql.NullString
	if err := tx.QueryRowContext(ctx, `SELECT model, thinking_effort FROM sessions WHERE id = ?`, sessionID).Scan(&modelNull, &effortNull); err != nil {
		return nil, err
	}

	var delivID string
	var delivCfgNull sql.NullString
	if dQErr := tx.QueryRowContext(ctx, `SELECT id, config_snapshot_json FROM tool_deliveries WHERE queue_id = ?`, qID).Scan(&delivID, &delivCfgNull); dQErr != nil && !errors.Is(dQErr, sql.ErrNoRows) {
		return nil, dQErr
	}
	// R13-P0-1 & R13-P1-2: Strictly validate queued delivery origin JSON — NEVER silently discard malformed origin!
	var queuedOrigin *TurnOrigin
	var displayOrigin map[string]any
	var queuedTrigKind, queuedTrigMsgID string
	if delivCfgNull.Valid && strings.TrimSpace(delivCfgNull.String) != "" {
		parsedOrig, hasOrig, pErr := ExtractTurnOriginFromConfigStrict(delivCfgNull.String)
		if pErr != nil {
			return nil, fmt.Errorf("%w: malformed queued delivery origin: %v", ErrConflict, pErr)
		}
		if hasOrig && parsedOrig != nil {
			if parsedOrig.TurnID != "" {
				return nil, fmt.Errorf("%w: queued delivery origin carries unexpected turn_id %q", ErrConflict, parsedOrig.TurnID)
			}
			queuedOrigin = parsedOrig
		}
		var snapMeta struct {
			TriggerKind       string         `json:"trigger_kind"`
			TriggerMsgID      string         `json:"trigger_msg_id"`
			InternalEventKind string         `json:"internal_event_kind"`
			DisplayText       string         `json:"display_text"`
			DisplayOrigin     map[string]any `json:"display_origin"`
		}
		if json.Unmarshal([]byte(delivCfgNull.String), &snapMeta) == nil {
			displayOrigin = snapMeta.DisplayOrigin
			ctx = session.WithPADispatch(ctx, session.PADispatch{SessionID: sessionID, DisplayText: snapMeta.DisplayText})
			queuedTrigKind = resolveSQLiteDriverTriggerKind(snapMeta.TriggerKind, "", snapMeta.InternalEventKind, queuedOrigin, nil)
			queuedTrigMsgID = strings.TrimSpace(snapMeta.TriggerMsgID)
		}
	}
	if queuedTrigKind == "" {
		queuedTrigKind = resolveSQLiteDriverTriggerKind("", "", "", queuedOrigin, nil)
	}

	var nextTurn int
	if err := tx.QueryRowContext(ctx,
		`SELECT COALESCE(MAX(turn_number), 0) + 1 FROM turns WHERE session_id = ?`,
		sessionID,
	).Scan(&nextTurn); err != nil {
		return nil, err
	}
	turnID := uuid.NewString()
	items, ctxItems, doc := DecodeQueueStructuredColumns(itemsNull, ctxNull, docNull)
	inputJSON, cfgJSON := BuildTurnPayload(qText, items, ctxItems, doc, modelNull.String, effortNull.String, queuedOrigin)
	tInsRes, err := tx.ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json, trigger_kind, trigger_msg_id)
		VALUES (?, ?, ?, 'running', ?, ?, ?, ?)
	`, turnID, sessionID, nextTurn, inputJSON, cfgJSON, sqlNullTrimmed(queuedTrigKind), sqlNullTrimmed(queuedTrigMsgID))
	if err != nil {
		return nil, err
	}
	if n, raErr := tInsRes.RowsAffected(); raErr != nil || n != 1 {
		return nil, fmt.Errorf("failed to insert drained turn %q (affected=%d)", turnID, n)
	}

	if delivID == "" {
		delivID = uuid.NewString()
	}
	if err := d.appendOwnerEvent(ctx, tx, sessionID, turnID, qText, items, ctxItems, doc, false, delivID, displayOrigin); err != nil {
		return nil, err
	}
	var delivRes sql.Result
	var existingDelivCount int
	_ = tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM tool_deliveries WHERE id = ?`, delivID).Scan(&existingDelivCount)
	if existingDelivCount > 0 {
		delivRes, err = tx.ExecContext(ctx, `
			UPDATE tool_deliveries SET state = 'started', turn_id = ?, turn_number = ?, queue_id = NULL, config_snapshot_json = ?, updated_at = datetime('now')
			WHERE id = ?
		`, turnID, nextTurn, cfgJSON, delivID)
	} else {
		delivRes, err = tx.ExecContext(ctx, `
			INSERT INTO tool_deliveries (id, session_id, turn_id, turn_number, state, config_snapshot_json)
			VALUES (?, ?, ?, ?, 'started', ?)
		`, delivID, sessionID, turnID, nextTurn, cfgJSON)
	}
	if err != nil {
		return nil, err
	}
	if n, raErr := delivRes.RowsAffected(); raErr != nil || n != 1 {
		return nil, fmt.Errorf("failed to persist drained delivery %q (affected=%d)", delivID, n)
	}
	// R8-P1-1 & R10-P1-1: If this session is a bot session, atomically update pa.turn_origin.<botID> to the
	// newly started turn's origin (or clear stale origin if the drained turn carried none), verifying RowsAffected!
	var drainedBotID string
	if bErr := tx.QueryRowContext(ctx, `SELECT id FROM pa_bots WHERE session_id = ? AND deleted_at IS NULL`, sessionID).Scan(&drainedBotID); bErr == nil && drainedBotID != "" {
		if queuedOrigin != nil {
			o := *queuedOrigin
			o.TurnID = turnID
			b, mErr := json.Marshal(o)
			if mErr != nil {
				return nil, mErr
			}
			oRes, uErr := tx.ExecContext(ctx, `
				INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
				ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
			`, paOriginKeyPrefix+drainedBotID, string(b))
			if uErr != nil {
				return nil, uErr
			}
			if n, raErr := oRes.RowsAffected(); raErr != nil || n != 1 {
				return nil, fmt.Errorf("failed to persist drained bot origin (affected=%d)", n)
			}
		} else {
			var origCnt int
			if cErr := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = ?`, paOriginKeyPrefix+drainedBotID).Scan(&origCnt); cErr != nil {
				return nil, cErr
			}
			if origCnt > 0 {
				oRes, dErr := tx.ExecContext(ctx, `DELETE FROM config WHERE key = ?`, paOriginKeyPrefix+drainedBotID)
				if dErr != nil {
					return nil, dErr
				}
				if n, raErr := oRes.RowsAffected(); raErr != nil || n != int64(origCnt) {
					return nil, fmt.Errorf("failed to clear drained bot origin (expected=%d affected=%d)", origCnt, n)
				}
			}
		}
	} else if bErr != nil && !errors.Is(bErr, sql.ErrNoRows) {
		return nil, bErr
	}
	sUpdRes, err := tx.ExecContext(ctx, `
		UPDATE sessions SET status = 'running', revision = revision + 1, updated_at = datetime('now')
		WHERE id = ?
	`, sessionID)
	if err != nil {
		return nil, err
	}
	if n, raErr := sUpdRes.RowsAffected(); raErr != nil || n != 1 {
		return nil, fmt.Errorf("failed to transition drained session %q to running (affected=%d)", sessionID, n)
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &DeliveryResult{
		DeliveryID: delivID,
		State:      "started",
		SessionID:  sessionID,
		TurnID:     turnID,
		TurnNumber: nextTurn,
	}, nil
}

func (d *SQLiteSessionDriver) StopSession(ctx context.Context, sessionID string) (bool, error) {
	if d == nil || d.db == nil {
		return false, fmt.Errorf("%w: storage unavailable", ErrConflict)
	}
	tx, err := d.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback() }()

	var sessStatus string
	if err := tx.QueryRowContext(ctx, `SELECT status FROM sessions WHERE id = ?`, sessionID).Scan(&sessStatus); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return false, storage.ErrNotFound
		}
		return false, err
	}
	// R9-P0-2: Always inspect and reconcile any turns.status='running' rows atomically inside tx
	// even if sessions.status was already non-running, and verify RowsAffected on every transition!
	var runningTurns int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ? AND status = 'running'`, sessionID).Scan(&runningTurns); err != nil {
		return false, err
	}
	var stoppedTurnID string
	if runningTurns > 0 {
		_ = tx.QueryRowContext(ctx, `SELECT id FROM turns WHERE session_id = ? AND status = 'running' ORDER BY turn_number DESC LIMIT 1`, sessionID).Scan(&stoppedTurnID)
	}
	alreadyIdle := sessStatus != "running" && runningTurns == 0
	if !alreadyIdle {
		if runningTurns > 0 {
			tRes, err := tx.ExecContext(ctx, `
				UPDATE turns SET status = 'stopped', stop_reason = 'interrupted', completed_at = datetime('now')
				WHERE session_id = ? AND status = 'running'
			`, sessionID)
			if err != nil {
				return false, err
			}
			if n, raErr := tRes.RowsAffected(); raErr != nil || n != int64(runningTurns) {
				return false, fmt.Errorf("failed to stop running turns (expected=%d affected=%d)", runningTurns, n)
			}
		}
		var activeDelivs int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM tool_deliveries WHERE session_id = ? AND state IN ('started', 'steered')`, sessionID).Scan(&activeDelivs); err != nil {
			return false, err
		}
		if activeDelivs > 0 {
			dRes, err := tx.ExecContext(ctx, `
				UPDATE tool_deliveries SET state = 'stopped', updated_at = datetime('now')
				WHERE session_id = ? AND state IN ('started', 'steered')
			`, sessionID)
			if err != nil {
				return false, err
			}
			if n, raErr := dRes.RowsAffected(); raErr != nil || n != int64(activeDelivs) {
				return false, fmt.Errorf("failed to stop active deliveries (expected=%d affected=%d)", activeDelivs, n)
			}
		}
		sRes, err := tx.ExecContext(ctx, `
			UPDATE sessions SET status = 'done', revision = revision + 1, updated_at = datetime('now')
			WHERE id = ?
		`, sessionID)
		if err != nil {
			return false, err
		}
		if n, raErr := sRes.RowsAffected(); raErr != nil || n != 1 {
			return false, fmt.Errorf("failed to mark stopped session done (affected=%d)", n)
		}
		// R8-P1-1 & R9-P0-2: Atomically clear/invalidate stopped turn's stored bot origin!
		var stoppedBotID string
		if bErr := tx.QueryRowContext(ctx, `SELECT id FROM pa_bots WHERE session_id = ? AND deleted_at IS NULL`, sessionID).Scan(&stoppedBotID); bErr == nil && stoppedBotID != "" {
			var origCnt int
			if cErr := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = ?`, paOriginKeyPrefix+stoppedBotID).Scan(&origCnt); cErr != nil {
				return false, cErr
			}
			if origCnt > 0 {
				oRes, dErr := tx.ExecContext(ctx, `DELETE FROM config WHERE key = ?`, paOriginKeyPrefix+stoppedBotID)
				if dErr != nil {
					return false, dErr
				}
				if n, raErr := oRes.RowsAffected(); raErr != nil || n != int64(origCnt) {
					return false, fmt.Errorf("failed to clear stopped bot origin (expected=%d affected=%d)", origCnt, n)
				}
			}
		} else if bErr != nil && !errors.Is(bErr, sql.ErrNoRows) {
			return false, bErr
		}
		if err := tx.Commit(); err != nil {
			return false, err
		}
		if stoppedTurnID != "" {
			_ = d.db.RecordTurnFeedback(context.WithoutCancel(ctx), sqlite.TurnFeedbackEvent{
				Kind:      "stop",
				TurnID:    stoppedTurnID,
				SessionID: sessionID,
				ActorKind: session.FeedbackActorKindFromContext(ctx),
			})
		}
	}
	return alreadyIdle, nil
}

func (d *SQLiteSessionDriver) GetSession(ctx context.Context, sessionID string) (storage.Session, error) {
	if d == nil || d.db == nil {
		return storage.Session{}, fmt.Errorf("%w: storage unavailable", ErrConflict)
	}
	return d.db.Sessions().Get(ctx, sessionID)
}

func (d *SQLiteSessionDriver) ensureDefaultWorkspace(ctx context.Context) (string, error) {
	list, err := d.db.Workspaces().List(ctx)
	if err != nil {
		return "", err
	}
	if len(list) > 0 {
		return list[0].ID, nil
	}
	ws, err := d.db.Workspaces().Create(ctx, storage.Workspace{
		ID:   "ws-pa-default",
		Name: "PA Default",
		Path: "/tmp/gian-pa-default",
	})
	if err != nil {
		var id string
		if qErr := d.db.Reader().QueryRowContext(ctx, `SELECT id FROM workspaces ORDER BY sort_order ASC LIMIT 1`).Scan(&id); qErr == nil && id != "" {
			return id, nil
		}
		return "", err
	}
	return ws.ID, nil
}

func strPtr(s string) *string {
	t := strings.TrimSpace(s)
	if t == "" {
		return nil
	}
	return &t
}

func derefStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func nullString(s string) sql.NullString {
	if strings.TrimSpace(s) == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: s, Valid: true}
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// MergeComposerDocuments merges an ordered slice of composer_document maps without
// dropping earlier documents' segments or content (P1-3).
func MergeComposerDocuments(docs []any) map[string]any {
	if len(docs) == 0 {
		return nil
	}
	if len(docs) == 1 {
		if m, ok := docs[0].(map[string]any); ok {
			return m
		}
	}
	mergedSegments := make([]any, 0, len(docs)*2)
	version := any(1)
	for i, raw := range docs {
		m, ok := raw.(map[string]any)
		if !ok || m == nil {
			continue
		}
		if v, hasV := m["version"]; hasV && v != nil {
			version = v
		}
		if i > 0 && len(mergedSegments) > 0 {
			mergedSegments = append(mergedSegments, map[string]any{"type": "text", "text": "\n\n"})
		}
		if segs, ok := m["segments"].([]any); ok && len(segs) > 0 {
			mergedSegments = append(mergedSegments, segs...)
		} else if txt, ok := m["text"].(string); ok && txt != "" {
			mergedSegments = append(mergedSegments, map[string]any{"type": "text", "text": txt})
		} else {
			mergedSegments = append(mergedSegments, m)
		}
	}
	return map[string]any{
		"version":   version,
		"segments":  mergedSegments,
		"documents": docs,
	}
}
