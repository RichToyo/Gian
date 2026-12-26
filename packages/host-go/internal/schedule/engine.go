package schedule

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

const (
	defaultConfirmationTimeout = 30 * time.Minute
	minConfirmationTimeout     = 5 * time.Second
	maxConfirmationTimeout     = 30 * time.Minute
	defaultMisfireGraceWindow  = 60 * time.Second
	defaultTickInterval        = time.Second
	httpScheduleCallerID       = "http-schedule-rest"
	deadlineMetaKeyPrefix      = "schedule.deadline."
	manualSlotPrefix           = "manual:"
	mcpConfirmationIDPrefix    = "mcpc-"
	fixedUTCFormat             = "2006-01-02T15:04:05.000000000Z"
	confirmationRiskNote       = "Runs automatically in this conversation using its configured agent permissions and model quota until paused or archived."
)

func formatFixedUTC(t time.Time) string {
	return t.UTC().Format(fixedUTCFormat)
}

// EngineOptions configures the Schedules & Confirmation Cards Engine.
type EngineOptions struct {
	DB                 *sqlite.DB
	Bus                *bus.Bus
	Dispatcher         TriggerDispatcher
	Clock              func() time.Time
	MisfireGraceWindow time.Duration
	TickInterval       time.Duration
}

// Engine manages cron/once/interval schedules, optimistic revision locking,
// bot confirmation cards, misfire policies, atomic slot claims, and crash-safe runs.
type Engine struct {
	db                 *sqlite.DB
	bus                *bus.Bus
	dispatcher         TriggerDispatcher
	clock              func() time.Time
	misfireGraceWindow time.Duration
	tickInterval       time.Duration

	writeMu sync.Mutex

	waitMu  sync.Mutex
	waiters map[string][]chan ScheduleConfirmation

	delayed sync.Map // schedule ID -> slot that was on time but its target was busy
}

// NewEngine creates a schedule Engine backed by M1 SQLite storage.
func NewEngine(opts EngineOptions) (*Engine, error) {
	if opts.DB == nil {
		return nil, fmt.Errorf("%w: sqlite db is required", ErrInvalidArgument)
	}
	clk := opts.Clock
	if clk == nil {
		clk = time.Now
	}
	grace := opts.MisfireGraceWindow
	if grace <= 0 {
		grace = defaultMisfireGraceWindow
	}
	tickInt := opts.TickInterval
	if tickInt <= 0 {
		tickInt = defaultTickInterval
	}
	return &Engine{
		db:                 opts.DB,
		bus:                opts.Bus,
		dispatcher:         opts.Dispatcher,
		clock:              clk,
		misfireGraceWindow: grace,
		tickInterval:       tickInt,
		waiters:            make(map[string][]chan ScheduleConfirmation),
	}, nil
}

// SetDispatcher attaches a TriggerDispatcher after construction.
func (e *Engine) SetDispatcher(d TriggerDispatcher) {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	e.dispatcher = d
}

func (e *Engine) nowUTC() time.Time {
	return e.clock().UTC()
}

func (e *Engine) publishChanged(reason, scheduleID string, revision int, runID string) {
	if e.bus == nil {
		return
	}
	payload := map[string]any{
		"type":        "schedule:changed",
		"reason":      reason,
		"schedule_id": scheduleID,
		"revision":    revision,
	}
	if runID != "" {
		payload["run_id"] = runID
	}
	e.bus.Publish(bus.Event{
		Topic:     "schedule:changed",
		Payload:   payload,
		Timestamp: e.nowUTC(),
	})
}

func (e *Engine) publishConfirmation(conf ScheduleConfirmation) {
	if e.bus == nil {
		return
	}
	e.bus.Publish(bus.Event{
		Topic: "schedule:confirmation",
		Payload: map[string]any{
			"type":         "schedule:confirmation",
			"confirmation": conf,
		},
		Timestamp: e.nowUTC(),
	})
}

// Preview evaluates the next `limit` (default 5, range 1..20) fire timestamps.
func (e *Engine) Preview(req PreviewRequest) (PreviewResponse, error) {
	cursor := e.nowUTC()
	if strings.TrimSpace(req.After) != "" {
		parsed, err := parseStrictRFC3339(req.After)
		if err != nil {
			return PreviewResponse{}, fmt.Errorf("%w: after %v", ErrInvalidArgument, err)
		}
		cursor = parsed
	}

	normTrig, err := ValidateTrigger(req.Trigger, req.Timezone, cursor)
	if err != nil {
		return PreviewResponse{}, err
	}
	loc, tzName, err := LoadTimezone(req.Timezone)
	if err != nil {
		return PreviewResponse{}, err
	}

	limit := req.Limit
	if limit <= 0 {
		limit = 5
	}
	if limit > 20 {
		limit = 20
	}

	runs := make([]string, 0, limit)
	for i := 0; i < limit; i++ {
		next, ok, err := NextFire(normTrig, tzName, cursor)
		if err != nil {
			return PreviewResponse{}, err
		}
		if !ok {
			break
		}
		runs = append(runs, next.In(loc).Format(time.RFC3339))
		cursor = next
		if normTrig.Kind == TriggerKindOnce {
			break
		}
	}
	return PreviewResponse{
		Trigger:     normTrig,
		Timezone:    tzName,
		Occurrences: runs,
	}, nil
}

// resolveControlSession resolves and validates both explicit controlSessionID and UI target (P1-12, P1-17).
func (e *Engine) resolveControlSession(ctx context.Context, controlSessionID string, target *ScheduleTarget) (string, string, string, error) {
	ctrl := strings.TrimSpace(controlSessionID)
	targetKind, targetID := resolveTarget(target, ctrl)

	// Always validate target when supplied — explicit control_session_id must NEVER bypass target validation (P1-12).
	if target != nil {
		switch target.Kind {
		case "session":
			tSess := strings.TrimSpace(target.SessionID)
			if tSess == "" {
				return "", "", "", fmt.Errorf("%w: target.session_id is required for session target", ErrInvalidArgument)
			}
			var archived int
			var status string
			err := e.db.Reader().QueryRowContext(ctx, `SELECT archived, status FROM sessions WHERE id = ?`, tSess).Scan(&archived, &status)
			if errors.Is(err, sql.ErrNoRows) {
				return "", "", "", fmt.Errorf("%w: target session %q not found", ErrNotFound, tSess)
			}
			if err != nil {
				return "", "", "", err
			}
			if archived != 0 || status == "closed" {
				return "", "", "", fmt.Errorf("%w: target session %q is archived or closed", ErrConflict, tSess)
			}
			if ctrl != "" && ctrl != tSess {
				return "", "", "", fmt.Errorf("%w: control_session_id %q does not match target session %q", ErrInvalidArgument, ctrl, tSess)
			}
			ctrl = tSess
		case "bot":
			botID := strings.TrimSpace(target.BotID)
			if botID == "" {
				return "", "", "", fmt.Errorf("%w: target.bot_id is required for bot target", ErrInvalidArgument)
			}
			var sessID sql.NullString
			err := e.db.Reader().QueryRowContext(ctx,
				`SELECT session_id FROM pa_bots WHERE id = ? AND deleted_at IS NULL`, botID,
			).Scan(&sessID)
			if errors.Is(err, sql.ErrNoRows) {
				return "", "", "", fmt.Errorf("%w: target bot %q not found", ErrNotFound, botID)
			}
			if err != nil {
				return "", "", "", err
			}
			if !sessID.Valid || sessID.String == "" {
				return "", "", "", fmt.Errorf("%w: target bot %q has no active session", ErrConflict, botID)
			}
			if ctrl != "" && ctrl != sessID.String {
				return "", "", "", fmt.Errorf("%w: control_session_id %q does not match bot %q session %q", ErrInvalidArgument, ctrl, botID, sessID.String)
			}
			ctrl = sessID.String
		default:
			return "", "", "", fmt.Errorf("%w: unsupported schedule target kind %q", ErrInvalidArgument, target.Kind)
		}
	}

	if ctrl != "" {
		var archived int
		var status string
		err := e.db.Reader().QueryRowContext(ctx, `SELECT archived, status FROM sessions WHERE id = ?`, ctrl).Scan(&archived, &status)
		if errors.Is(err, sql.ErrNoRows) {
			return "", "", "", fmt.Errorf("%w: control_session_id %q not found", ErrNotFound, ctrl)
		}
		if err != nil {
			return "", "", "", err
		}
		if archived != 0 || status == "closed" {
			return "", "", "", fmt.Errorf("%w: control_session_id %q is archived or closed", ErrConflict, ctrl)
		}
	}
	return ctrl, targetKind, targetID, nil
}

// Unlike a preview, an active schedule must retain a due or overdue one-shot
// until the tick can apply its misfire policy and record the outcome.
func activeNextRun(tr ScheduleTrigger, tz string, now time.Time) (sql.NullString, error) {
	next, ok, err := NextFire(tr, tz, now)
	if err != nil {
		return sql.NullString{}, err
	}
	if !ok {
		// NextFire returns no future occurrence only for a validated one-shot.
		next, err = parseStrictRFC3339(tr.At)
		if err != nil {
			return sql.NullString{}, fmt.Errorf("%w: once trigger at %v", ErrInvalidArgument, err)
		}
	}
	return nullStr(formatFixedUTC(next)), nil
}

// Create creates an active schedule immediately (used by HTTP POST /api/schedules and pa.deadline).
func (e *Engine) Create(ctx context.Context, req CreateScheduleRequest) (Schedule, error) {
	name := strings.TrimSpace(req.Name)
	// P1-13->P2: Validate non-blank prompt, but persist verbatim original req.Prompt!
	if name == "" || len(name) > 200 {
		return Schedule{}, fmt.Errorf("%w: name must be 1..200 chars", ErrInvalidArgument)
	}
	if strings.TrimSpace(req.Prompt) == "" {
		return Schedule{}, fmt.Errorf("%w: prompt is required", ErrInvalidArgument)
	}
	prompt := req.Prompt
	now := e.nowUTC()
	normTrig, err := ValidateTrigger(req.Trigger, req.Timezone, now)
	if err != nil {
		return Schedule{}, err
	}
	_, tzName, err := LoadTimezone(req.Timezone)
	if err != nil {
		return Schedule{}, err
	}
	misfire := normalizeMisfirePolicy(req.MisfirePolicy, req.MisfirePolicyAlt)
	if misfire == "" {
		return Schedule{}, fmt.Errorf("%w: misfire_policy must be skip or run_once", ErrInvalidArgument)
	}

	ctrlSess, targetKind, targetID, err := e.resolveControlSession(ctx, req.ControlSessionID, req.Target)
	if err != nil {
		return Schedule{}, err
	}

	nextRunStr, err := activeNextRun(normTrig, tzName, now)
	if err != nil {
		return Schedule{}, err
	}

	id := uuid.NewString()
	creator := strings.TrimSpace(req.CreatedBy)
	if creator == "" {
		creator = "owner"
	}
	trigJSON, _ := json.Marshal(storedTrigger{ScheduleTrigger: normTrig, CreatedBy: creator})
	nowStr := formatFixedUTC(now)

	e.writeMu.Lock()
	_, err = e.db.Writer().ExecContext(ctx, `
		INSERT INTO schedules (
			id, control_session_id, target_kind, target_id, name, prompt, trigger_json,
			timezone, misfire_policy, status, revision, next_run_at, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
	`, id, nullStr(ctrlSess), targetKind, targetID, name, prompt,
		string(trigJSON), tzName, misfire, StatusActive, nextRunStr, nowStr, nowStr)
	e.writeMu.Unlock()
	if err != nil {
		return Schedule{}, err
	}

	created, err := e.Get(ctx, id)
	if err != nil {
		return Schedule{}, err
	}
	e.publishChanged("created", created.ID, created.Revision, "")
	return created, nil
}

// IsDeadlineSchedule reports whether scheduleID was created as an unconfirmed one-shot
// pa.deadline timer (P0-8). Fails closed on DB lookup errors.
func (e *Engine) IsDeadlineSchedule(ctx context.Context, scheduleID string) (bool, error) {
	raw, ok, err := e.db.Settings().GetRaw(ctx, deadlineMetaKeyPrefix+scheduleID)
	if err != nil {
		return true, err // fail closed
	}
	return ok && strings.TrimSpace(raw) == "true", nil
}

// ScheduleOneShotDeadline implements pa.DeadlineScheduler by creating an active one-shot
// schedule and atomically persisting immutable deadline provenance so it can NEVER be
// mutated into a recurring schedule without owner confirmation (P0-8).
func (e *Engine) ScheduleOneShotDeadline(ctx context.Context, botID, controlSessionID, dueAt, note, assignmentID, jobID string) (string, string, error) {
	req := CreateScheduleRequest{
		ControlSessionID: controlSessionID,
		Target: &ScheduleTarget{
			Kind:  "bot",
			BotID: botID,
		},
		Name:   "Deadline: " + truncate(note, 80),
		Prompt: fmt.Sprintf("[Deadline] %s (job=%s assignment=%s)", note, jobID, assignmentID),
		Trigger: ScheduleTrigger{
			Kind: TriggerKindOnce,
			At:   dueAt,
		},
		Timezone:      "UTC",
		MisfirePolicy: MisfireRunOnce,
	}
	now := e.nowUTC()
	normTrig, err := ValidateTrigger(req.Trigger, req.Timezone, now)
	if err != nil {
		return "", "", err
	}
	ctrlSess, targetKind, targetID, err := e.resolveControlSession(ctx, req.ControlSessionID, req.Target)
	if err != nil {
		return "", "", err
	}
	nextRunStr, err := activeNextRun(normTrig, "UTC", now)
	if err != nil {
		return "", "", err
	}

	id := uuid.NewString()
	trigJSON, _ := json.Marshal(storedTrigger{ScheduleTrigger: normTrig, CreatedBy: botID})
	nowStr := formatFixedUTC(now)

	e.writeMu.Lock()
	tx, err := e.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		e.writeMu.Unlock()
		return "", "", err
	}
	_, err = tx.ExecContext(ctx, `
		INSERT INTO schedules (
			id, control_session_id, target_kind, target_id, name, prompt, trigger_json,
			timezone, misfire_policy, status, revision, next_run_at, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, 'UTC', ?, ?, 1, ?, ?, ?)
	`, id, nullStr(ctrlSess), targetKind, targetID, req.Name, req.Prompt,
		string(trigJSON), MisfireRunOnce, StatusActive, nextRunStr, nowStr, nowStr)
	if err == nil {
		_, err = tx.ExecContext(ctx, `
			INSERT INTO config (key, value, updated_at) VALUES (?, 'true', ?)
			ON CONFLICT(key) DO UPDATE SET value = 'true', updated_at = excluded.updated_at
		`, deadlineMetaKeyPrefix+id, nowStr)
	}
	if err == nil {
		err = tx.Commit()
	} else {
		_ = tx.Rollback()
	}
	e.writeMu.Unlock()
	if err != nil {
		return "", "", err
	}
	e.publishChanged("created", id, 1, "")
	return id, id, nil
}

// CancelDeadline implements pa.DeadlineScheduler by archiving an owned deadline schedule (P1-12).
func (e *Engine) CancelDeadline(ctx context.Context, controlSessionID, timerID string) error {
	sched, err := e.Get(ctx, timerID)
	if err != nil {
		return err
	}
	if controlSessionID != "" && sched.ControlSessionID != controlSessionID {
		return fmt.Errorf("%w: deadline %q does not belong to control session", ErrPermissionDenied, timerID)
	}
	_, err = e.Archive(ctx, timerID, nil)
	return err
}

// Get returns a schedule by ID.
func (e *Engine) Get(ctx context.Context, id string) (Schedule, error) {
	row := e.db.Reader().QueryRowContext(ctx, scheduleSelectSQL+` WHERE id = ?`, id)
	s, err := scanSchedule(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Schedule{}, ErrNotFound
	}
	return s, err
}

// List returns schedules matching the optional status/control_session filter.
func (e *Engine) List(ctx context.Context, filter ListFilter) ([]Schedule, string, error) {
	offset, err := parseStrictCursor(filter.Cursor)
	if err != nil {
		return nil, "", err
	}
	q := scheduleSelectSQL + ` WHERE 1=1`
	args := []any{}
	if filter.ControlSessionID != "" {
		q += ` AND control_session_id = ?`
		args = append(args, filter.ControlSessionID)
	}
	if len(filter.Statuses) > 0 {
		placeholders := make([]string, len(filter.Statuses))
		for i, st := range filter.Statuses {
			placeholders[i] = "?"
			args = append(args, st)
		}
		q += ` AND status IN (` + strings.Join(placeholders, ",") + `)`
	}
	limit := filter.Limit
	if limit <= 0 {
		limit = 200
	}
	if limit > 200 {
		limit = 200
	}
	q += ` ORDER BY created_at DESC, id ASC LIMIT ? OFFSET ?`
	args = append(args, limit+1, offset)

	rows, err := e.db.Reader().QueryContext(ctx, q, args...)
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()

	out := []Schedule{}
	for rows.Next() {
		s, err := scanSchedule(rows)
		if err != nil {
			return nil, "", err
		}
		out = append(out, s)
	}
	if err := rows.Err(); err != nil {
		return nil, "", err
	}
	var nextCursor string
	if len(out) > limit {
		out = out[:limit]
		nextCursor = strconv.Itoa(offset + limit)
	}
	return out, nextCursor, nil
}

// Update updates a schedule's mutable fields with strict optimistic revision CAS.
// Strictly prohibits converting an unconfirmed pa.deadline one-shot timer into a
// recurring schedule (P0-8).
func (e *Engine) Update(ctx context.Context, id string, req UpdateScheduleRequest) (Schedule, error) {
	if req.Name == nil && req.Prompt == nil && req.Trigger == nil && req.Timezone == nil && req.MisfirePolicy == nil {
		return Schedule{}, fmt.Errorf("%w: supply at least one field to update", ErrInvalidArgument)
	}
	curr, err := e.Get(ctx, id)
	if err != nil {
		return Schedule{}, err
	}
	if req.ExpectedRevision != nil && *req.ExpectedRevision != curr.Revision {
		return Schedule{}, fmt.Errorf("%w: expected revision %d, actual %d", ErrRevisionConflict, *req.ExpectedRevision, curr.Revision)
	}

	// P0-8: Block owner-confirmation bypass via mutating a pa.deadline into a recurring schedule!
	isDeadline, dErr := e.IsDeadlineSchedule(ctx, id)
	if dErr != nil {
		return Schedule{}, fmt.Errorf("%w: failed to verify schedule provenance: %v", ErrConflict, dErr)
	}
	if isDeadline && req.Trigger != nil && strings.TrimSpace(req.Trigger.Kind) != TriggerKindOnce {
		return Schedule{}, fmt.Errorf("%w: deadline one-shot timer cannot be converted into a recurring schedule without owner confirmation", ErrPermissionDenied)
	}

	if req.Name != nil {
		n := strings.TrimSpace(*req.Name)
		if n == "" || len(n) > 200 {
			return Schedule{}, fmt.Errorf("%w: name must be 1..200 chars", ErrInvalidArgument)
		}
		curr.Name = n
	}
	if req.Prompt != nil {
		if strings.TrimSpace(*req.Prompt) == "" {
			return Schedule{}, fmt.Errorf("%w: prompt cannot be empty", ErrInvalidArgument)
		}
		// P1-13->P2: Preserve verbatim original prompt whitespace.
		curr.Prompt = *req.Prompt
	}
	recomputeNext := false
	if req.Timezone != nil {
		_, tzName, err := LoadTimezone(*req.Timezone)
		if err != nil {
			return Schedule{}, err
		}
		curr.Timezone = tzName
		recomputeNext = true
	}
	if req.Trigger != nil {
		normTrig, err := ValidateTrigger(*req.Trigger, curr.Timezone, e.nowUTC())
		if err != nil {
			return Schedule{}, err
		}
		curr.Trigger = normTrig
		recomputeNext = true
	}
	if req.MisfirePolicy != nil {
		mp := normalizeMisfirePolicy(*req.MisfirePolicy, "")
		if mp == "" {
			return Schedule{}, fmt.Errorf("%w: misfire_policy must be skip or run_once", ErrInvalidArgument)
		}
		curr.MisfirePolicy = mp
	}

	nextRunStr := nullStr(curr.NextRunAt)
	if curr.Status == StatusActive && (recomputeNext || (curr.Trigger.Kind == TriggerKindOnce && !nextRunStr.Valid)) {
		nextRunStr, err = activeNextRun(curr.Trigger, curr.Timezone, e.nowUTC())
		if err != nil {
			return Schedule{}, err
		}
	}

	trigJSON, _ := json.Marshal(storedTrigger{
		ScheduleTrigger: curr.Trigger, CreatedBy: curr.CreatedBy, StatusReason: curr.StatusReason,
	})
	nowStr := formatFixedUTC(e.nowUTC())

	e.writeMu.Lock()
	res, err := e.db.Writer().ExecContext(ctx, `
		UPDATE schedules
		SET name = ?, prompt = ?, trigger_json = ?, timezone = ?, misfire_policy = ?,
			next_run_at = ?, revision = revision + 1, updated_at = ?
		WHERE id = ? AND revision = ?
	`, curr.Name, curr.Prompt, string(trigJSON), curr.Timezone, curr.MisfirePolicy,
		nextRunStr, nowStr, id, curr.Revision)
	e.writeMu.Unlock()
	if err != nil {
		return Schedule{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Schedule{}, ErrRevisionConflict
	}

	updated, err := e.Get(ctx, id)
	if err != nil {
		return Schedule{}, err
	}
	e.publishChanged("updated", updated.ID, updated.Revision, "")
	return updated, nil
}

// Pause transitions an active schedule to paused with optional expected_revision check.
func (e *Engine) Pause(ctx context.Context, id string, expectedRevision *int) (Schedule, error) {
	return e.transitionStatus(ctx, id, StatusPaused, expectedRevision, false)
}

// Resume transitions a paused schedule back to active and recomputes next_run_at.
func (e *Engine) Resume(ctx context.Context, id string, expectedRevision *int) (Schedule, error) {
	return e.transitionStatus(ctx, id, StatusActive, expectedRevision, true)
}

// Archive transitions a schedule to archived and clears next_run_at.
func (e *Engine) Archive(ctx context.Context, id string, expectedRevision *int) (Schedule, error) {
	return e.transitionStatus(ctx, id, StatusArchived, expectedRevision, false)
}

func (e *Engine) transitionStatus(ctx context.Context, id, targetStatus string, expectedRevision *int, recomputeNext bool) (Schedule, error) {
	curr, err := e.Get(ctx, id)
	if err != nil {
		return Schedule{}, err
	}
	if expectedRevision != nil && *expectedRevision != curr.Revision {
		return Schedule{}, fmt.Errorf("%w: expected revision %d, actual %d", ErrRevisionConflict, *expectedRevision, curr.Revision)
	}
	if curr.Status == StatusArchived && targetStatus != StatusArchived {
		return Schedule{}, fmt.Errorf("%w: archived schedule cannot transition to %s", ErrConflict, targetStatus)
	}

	var nextRunStr sql.NullString
	if recomputeNext {
		nextRunStr, err = activeNextRun(curr.Trigger, curr.Timezone, e.nowUTC())
		if err != nil {
			return Schedule{}, err
		}
	} else if targetStatus == StatusPaused {
		nextRunStr = nullStr(curr.NextRunAt)
	}

	nowStr := formatFixedUTC(e.nowUTC())
	e.writeMu.Lock()
	res, err := e.db.Writer().ExecContext(ctx, `
		UPDATE schedules
		SET status = ?, next_run_at = ?, revision = revision + 1, updated_at = ?,
		    trigger_json = json_set(trigger_json, '$.status_reason', CASE WHEN ? = 'paused' THEN 'manual' END)
		WHERE id = ? AND revision = ?
	`, targetStatus, nextRunStr, nowStr, targetStatus, id, curr.Revision)
	e.writeMu.Unlock()
	if err != nil {
		return Schedule{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Schedule{}, ErrRevisionConflict
	}

	updated, err := e.Get(ctx, id)
	if err != nil {
		return Schedule{}, err
	}
	e.publishChanged(targetStatus, updated.ID, updated.Revision, "")
	return updated, nil
}

// Delete removes a schedule and its run history (PR #24 DELETE /api/schedules/:id).
func (e *Engine) Delete(ctx context.Context, id string) error {
	curr, err := e.Get(ctx, id)
	if err != nil {
		return err
	}
	e.writeMu.Lock()
	res, err := e.db.Writer().ExecContext(ctx, `DELETE FROM schedules WHERE id = ?`, id)
	e.writeMu.Unlock()
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	e.publishChanged("deleted", id, curr.Revision+1, "")
	return nil
}

// RunNow triggers an immediate crash-safe run of the schedule without waiting for next_run_at.
func (e *Engine) RunNow(ctx context.Context, id string) (ScheduleRun, error) {
	sched, err := e.Get(ctx, id)
	if err != nil {
		return ScheduleRun{}, err
	}
	if sched.Status == StatusArchived {
		return ScheduleRun{}, fmt.Errorf("%w: cannot run archived schedule", ErrConflict)
	}
	run, claimed, err := e.claimRun(ctx, sched, e.nowUTC(), nil)
	if err != nil || !claimed {
		return run, err
	}
	return e.dispatchRun(ctx, sched, run)
}

// Propose creates a pending owner confirmation card for a bot-proposed schedule.
func (e *Engine) Propose(ctx context.Context, req ProposeScheduleRequest) (ScheduleConfirmation, error) {
	if strings.TrimSpace(req.Name) == "" || strings.TrimSpace(req.Prompt) == "" {
		return ScheduleConfirmation{}, fmt.Errorf("%w: name and prompt are required", ErrInvalidArgument)
	}
	now := e.nowUTC()
	normTrig, err := ValidateTrigger(req.Trigger, req.Timezone, now)
	if err != nil {
		return ScheduleConfirmation{}, err
	}
	_, tzName, err := LoadTimezone(req.Timezone)
	if err != nil {
		return ScheduleConfirmation{}, err
	}
	misfire := normalizeMisfirePolicy(req.MisfirePolicy, "")
	if misfire == "" {
		return ScheduleConfirmation{}, fmt.Errorf("%w: misfire_policy must be skip or run_once", ErrInvalidArgument)
	}

	timeout := defaultConfirmationTimeout
	if req.ConfirmationTimeoutMs > 0 {
		timeout = time.Duration(req.ConfirmationTimeoutMs) * time.Millisecond
		if timeout < minConfirmationTimeout || timeout > maxConfirmationTimeout {
			return ScheduleConfirmation{}, fmt.Errorf("%w: confirmation_timeout_ms must be between %d and %d",
				ErrInvalidArgument, minConfirmationTimeout.Milliseconds(), maxConfirmationTimeout.Milliseconds())
		}
	}

	req.Trigger = normTrig
	req.Timezone = tzName
	req.MisfirePolicy = misfire

	// Build complete TS ScheduleConfirmationPayload (P1-13, P1-13->P2 verbatim prompt).
	prev, err := e.Preview(PreviewRequest{
		Trigger:  normTrig,
		Timezone: tzName,
		After:    formatFixedUTC(now),
		Limit:    3,
	})
	if err != nil {
		return ScheduleConfirmation{}, err
	}
	if req.OriginLedger != nil {
		if req.OriginLedger.CallerID == "" || req.OriginLedger.IdempotencyKey == "" ||
			req.OriginLedger.InstanceID == "" || req.OriginLedger.LeaseToken == "" {
			return ScheduleConfirmation{}, fmt.Errorf("%w: incomplete origin ledger binding", ErrInvalidArgument)
		}
	}

	ctrlMeta := e.loadControlSessionDisplay(ctx, req.ControlSessionID)
	payloadObj := ScheduleConfirmationPayload{
		Name:            strings.TrimSpace(req.Name),
		Prompt:          req.Prompt,
		PromptSummary:   summarizePrompt(req.Prompt),
		Trigger:         normTrig,
		TriggerSummary:  describeTrigger(normTrig),
		Timezone:        tzName,
		MisfirePolicy:   misfire,
		NextOccurrences: prev.Occurrences,
		ControlSession:  ctrlMeta,
		RiskNote:        confirmationRiskNote,
		Target:          req.Target,
	}
	payloadBytes, err := json.Marshal(payloadObj)
	if err != nil {
		return ScheduleConfirmation{}, err
	}

	// R15-P1-5: Encode ledger-binding provenance directly in the immutable PRIMARY KEY `id`
	// (`mcpc-<uuid>`) rather than a mutable payload_json field so omitting, clearing, or
	// contradicting payload metadata can NEVER bypass ledger-binding enforcement!
	id := uuid.NewString()
	if req.OriginLedger != nil {
		id = mcpConfirmationIDPrefix + id
	}
	expiresAt := now.Add(timeout)
	targetKind, targetID := resolveTarget(req.Target, req.ControlSessionID)
	proposalDigest := computeProposalDigest(req.ControlSessionID, targetKind, targetID, strings.TrimSpace(req.Name), req.Prompt, normTrig, tzName, misfire)

	e.writeMu.Lock()
	tx, txErr := e.db.Writer().BeginTx(ctx, nil)
	if txErr != nil {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, txErr
	}
	insRes, err := tx.ExecContext(ctx, `
		INSERT INTO schedule_confirmations (
			id, control_session_id, payload_json, status, expires_at, created_at
		) VALUES (?, ?, ?, ?, ?, ?)
	`, id, nullStr(req.ControlSessionID), string(payloadBytes), ConfirmationPending,
		formatFixedUTC(expiresAt), formatFixedUTC(now))
	if err == nil {
		if n, raErr := insRes.RowsAffected(); raErr != nil || n != 1 {
			err = fmt.Errorf("insert schedule_confirmations affected %d rows", n)
		}
	}
	if err == nil && req.OriginLedger != nil {
		// R16-P1-4: Bidirectionally bind the originating `tool_requests` reservation row to BOTH
		// this exact confirmation ID AND the immutable canonical proposal digest + `tool_requests.input_hash`
		// inside the same BEGIN IMMEDIATE transaction (using INSERT-only reverse binding key
		// `schedule.ledger_conf.<sha256(caller\0idem)>` so a single reservation can NEVER be reused or
		// substituted across confirmations and NO `UPDATE tool_requests` is required during Propose)!
		var reqMethod, reqInputHash, reqStatus, reqErrJSON string
		rErr := tx.QueryRowContext(ctx, `
			SELECT method, input_hash, status, COALESCE(error_json, '') FROM tool_requests
			WHERE caller_id = ? AND idempotency_key = ?
		`, req.OriginLedger.CallerID, req.OriginLedger.IdempotencyKey).Scan(&reqMethod, &reqInputHash, &reqStatus, &reqErrJSON)
		if rErr != nil || reqMethod != "schedule.create" || reqStatus != "in_progress" {
			err = fmt.Errorf("%w: originating schedule.create ledger reservation is missing or inactive", ErrConfirmationExpired)
		} else {
			meta, mErr := parseStrictStringJSONObject(reqErrJSON)
			if mErr != nil || meta["instance_id"] != req.OriginLedger.InstanceID || meta["lease_token"] != req.OriginLedger.LeaseToken {
				err = fmt.Errorf("%w: originating schedule.create ledger ownership mismatch", ErrConfirmationExpired)
			} else if leaseExp, pErr := time.Parse("2006-01-02T15:04:05.000000000Z", meta["lease_expires_at"]); pErr != nil || !leaseExp.After(now) {
				err = fmt.Errorf("%w: originating schedule.create ledger lease expired", ErrConfirmationExpired)
			} else {
				revKey := scheduleLedgerReverseKey(req.OriginLedger.CallerID, req.OriginLedger.IdempotencyKey)
				revBytes, jErr := json.Marshal(map[string]string{
					"caller_id":       req.OriginLedger.CallerID,
					"idempotency_key": req.OriginLedger.IdempotencyKey,
					"instance_id":     req.OriginLedger.InstanceID,
					"lease_token":     req.OriginLedger.LeaseToken,
					"confirmation_id": id,
					"proposal_digest": proposalDigest,
					"input_hash":      reqInputHash,
				})
				if jErr != nil {
					err = jErr
				} else {
					revRes, revErr := tx.ExecContext(ctx, `
						INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
					`, revKey, string(revBytes))
					if revErr != nil {
						err = fmt.Errorf("%w: originating schedule.create ledger already bound to another confirmation: %v", ErrConflict, revErr)
					} else if n, raErr := revRes.RowsAffected(); raErr != nil || n != 1 {
						err = fmt.Errorf("persist reverse schedule ledger binding affected %d rows", n)
					}
				}
				if err == nil {
					fwdBytes, mErr := json.Marshal(map[string]string{
						"caller_id":       req.OriginLedger.CallerID,
						"idempotency_key": req.OriginLedger.IdempotencyKey,
						"instance_id":     req.OriginLedger.InstanceID,
						"lease_token":     req.OriginLedger.LeaseToken,
						"confirmation_id": id,
						"proposal_digest": proposalDigest,
						"input_hash":      reqInputHash,
					})
					if mErr != nil {
						err = mErr
					} else {
						cRes, cErr := tx.ExecContext(ctx, `
							INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
						`, "schedule.conf_ledger."+id, string(fwdBytes))
						if cErr != nil {
							err = cErr
						} else if n, raErr := cRes.RowsAffected(); raErr != nil || n != 1 {
							err = fmt.Errorf("persist schedule confirmation ledger binding affected %d rows", n)
						}
					}
				}
			}
		}
	}
	if err == nil {
		err = tx.Commit()
	} else {
		_ = tx.Rollback()
	}
	e.writeMu.Unlock()
	if err != nil {
		return ScheduleConfirmation{}, err
	}

	conf, err := e.GetConfirmation(ctx, id)
	if err != nil {
		return ScheduleConfirmation{}, err
	}
	e.publishConfirmation(conf)
	return conf, nil
}

func (e *Engine) loadControlSessionDisplay(ctx context.Context, sessionID string) ScheduleConfirmationControlSession {
	out := ScheduleConfirmationControlSession{ID: sessionID}
	if strings.TrimSpace(sessionID) == "" {
		return out
	}
	var sessName, agentName, wsName sql.NullString
	_ = e.db.Reader().QueryRowContext(ctx, `
		SELECT s.name, a.name, w.name
		FROM sessions s
		LEFT JOIN agents a ON a.id = s.agent_id
		LEFT JOIN workspaces w ON w.id = s.workspace_id
		WHERE s.id = ?
	`, sessionID).Scan(&sessName, &agentName, &wsName)
	if sessName.Valid {
		s := sessName.String
		out.Title = &s
	}
	if agentName.Valid {
		s := agentName.String
		out.AgentName = &s
	}
	if wsName.Valid {
		s := wsName.String
		out.WorkspaceName = &s
	}
	return out
}

func summarizePrompt(prompt string) string {
	collapsed := strings.Join(strings.Fields(strings.TrimSpace(prompt)), " ")
	runes := []rune(collapsed)
	if len(runes) <= 160 {
		return collapsed
	}
	return string(runes[:157]) + "..."
}

func describeTrigger(tr ScheduleTrigger) string {
	switch tr.Kind {
	case TriggerKindOnce:
		return "Once at " + tr.At
	case TriggerKindCron:
		return "Cron: " + tr.Expression
	case TriggerKindInterval:
		mins := tr.EveryMs / 60000
		return fmt.Sprintf("Every %d minutes (anchor %s)", mins, tr.AnchorAt)
	default:
		return tr.Kind
	}
}

// GetConfirmation returns a single confirmation card by ID.
func (e *Engine) GetConfirmation(ctx context.Context, id string) (ScheduleConfirmation, error) {
	row := e.db.Reader().QueryRowContext(ctx, confirmationSelectSQL+` WHERE id = ?`, id)
	c, err := scanConfirmation(row)
	if errors.Is(err, sql.ErrNoRows) {
		return ScheduleConfirmation{}, ErrNotFound
	}
	return c, err
}

// ListConfirmations lists pending or all schedule confirmation cards.
func (e *Engine) ListConfirmations(ctx context.Context, status string) ([]ScheduleConfirmation, error) {
	_, _ = e.ExpireConfirmations(ctx)
	q := confirmationSelectSQL
	args := []any{}
	if status != "" && status != "all" {
		q += ` WHERE status = ?`
		args = append(args, status)
	}
	q += ` ORDER BY created_at DESC`
	rows, err := e.db.Reader().QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []ScheduleConfirmation{}
	for rows.Next() {
		c, err := scanConfirmation(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// ResolveConfirmation approves or rejects a pending schedule confirmation card.
// Validates optional expectedInbox (kind == schedule_confirmation AND target matches
// this confirmation ID), samples `now` AFTER acquiring the SQLite write lock so a
// delayed writer can NEVER approve after expiry, enforces `expires_at > now` in the
// CAS SQL predicate, and atomically claims confirmation + schedule + inbox close in
// a single transaction (P0-5, P0-7).
func (e *Engine) ResolveConfirmation(ctx context.Context, id, decision string, expectedInbox *AttentionInboxRef) (ScheduleConfirmation, *Schedule, error) {
	if decision != "approve" && decision != "reject" {
		return ScheduleConfirmation{}, nil, fmt.Errorf("%w: decision must be approve or reject", ErrInvalidArgument)
	}

	e.writeMu.Lock()
	tx, err := e.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, nil, err
	}
	defer func() { _ = tx.Rollback() }()

	// Acquire the SQLite write lock BEFORE sampling now (P0-7): a no-op write on this row
	// forces RESERVED lock acquisition if another writer holds the DB.
	if _, err := tx.ExecContext(ctx, `UPDATE schedule_confirmations SET status = status WHERE id = ?`, id); err != nil {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, nil, err
	}
	now := e.nowUTC()
	nowStr := formatFixedUTC(now)

	// Validate expected_inbox kind, target confirmation_id, status, and generation (P0-5, P0-7).
	if expectedInbox != nil {
		if strings.TrimSpace(expectedInbox.ID) == "" || expectedInbox.Generation < 1 {
			e.writeMu.Unlock()
			return ScheduleConfirmation{}, nil, fmt.Errorf("%w: expected_inbox requires id and generation >= 1", ErrInvalidArgument)
		}
		var inboxKind, inboxStatus, inboxTargetJSON string
		var inboxGen int
		err := tx.QueryRowContext(ctx,
			`SELECT source_kind, generation, status, target_json FROM inbox_items WHERE id = ?`, expectedInbox.ID,
		).Scan(&inboxKind, &inboxGen, &inboxStatus, &inboxTargetJSON)
		if errors.Is(err, sql.ErrNoRows) {
			e.writeMu.Unlock()
			return ScheduleConfirmation{}, nil, fmt.Errorf("%w: expected_inbox %q not found", ErrNotFound, expectedInbox.ID)
		}
		if err != nil {
			e.writeMu.Unlock()
			return ScheduleConfirmation{}, nil, err
		}
		if inboxKind != "schedule.confirmation" && inboxKind != "schedule_confirmation" {
			e.writeMu.Unlock()
			return ScheduleConfirmation{}, nil, fmt.Errorf("%w: expected_inbox %q has wrong source_kind %q (expected schedule.confirmation)", ErrConflict, expectedInbox.ID, inboxKind)
		}
		if !inboxTargetMatchesConfirmation(inboxTargetJSON, id) {
			e.writeMu.Unlock()
			return ScheduleConfirmation{}, nil, fmt.Errorf("%w: expected_inbox %q does not target confirmation %q", ErrConflict, expectedInbox.ID, id)
		}
		if inboxGen != expectedInbox.Generation || inboxStatus != "pending" {
			e.writeMu.Unlock()
			return ScheduleConfirmation{}, nil, fmt.Errorf("%w: expected_inbox %q is stale (gen=%d status=%s)", ErrConflict, expectedInbox.ID, inboxGen, inboxStatus)
		}
	}

	// Load confirmation row inside the write transaction.
	conf, err := scanConfirmation(tx.QueryRowContext(ctx, confirmationSelectSQL+` WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, nil, ErrNotFound
	}
	if err != nil {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, nil, err
	}
	if conf.Status == ConfirmationExpired {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, nil, ErrConfirmationExpired
	}
	if conf.Status != ConfirmationPending {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, nil, fmt.Errorf("%w: confirmation %q is already %s", ErrConflict, id, conf.Status)
	}
	if exp, err := time.Parse(time.RFC3339Nano, conf.ExpiresAt); err != nil || !now.Before(exp) {
		_, _ = tx.ExecContext(ctx, `UPDATE schedule_confirmations SET status = ?, resolved_at = ? WHERE id = ? AND status = ?`, ConfirmationExpired, nowStr, id, ConfirmationPending)
		if expectedInbox != nil {
			_, _ = tx.ExecContext(ctx, `
				UPDATE inbox_items
				SET status = 'expired', unread = 0, read_at = COALESCE(read_at, ?), read_generation = generation, closed_at = COALESCE(closed_at, ?), revision = revision + 1, updated_at = ?
				WHERE id = ? AND source_kind IN ('schedule.confirmation', 'schedule_confirmation') AND generation = ? AND status = 'pending'
			`, nowStr, nowStr, nowStr, expectedInbox.ID, expectedInbox.Generation)
		}
		_ = tx.Commit()
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, nil, ErrConfirmationExpired
	}

	closeInboxTx := func(closeStatus string) error {
		if expectedInbox == nil {
			return nil
		}
		ires, iErr := tx.ExecContext(ctx, `
			UPDATE inbox_items
			SET status = ?, unread = 0, read_at = COALESCE(read_at, ?), read_generation = generation, closed_at = COALESCE(closed_at, ?), revision = revision + 1, updated_at = ?
			WHERE id = ? AND source_kind IN ('schedule.confirmation', 'schedule_confirmation') AND generation = ? AND status = 'pending'
		`, closeStatus, nowStr, nowStr, nowStr, expectedInbox.ID, expectedInbox.Generation)
		if iErr != nil {
			return iErr
		}
		n, raErr := ires.RowsAffected()
		if raErr != nil || n != 1 {
			return fmt.Errorf("%w: expected_inbox %q could not be closed atomically", ErrConflict, expectedInbox.ID)
		}
		return nil
	}

	if decision == "reject" {
		res, err := tx.ExecContext(ctx, `
			UPDATE schedule_confirmations
			SET status = ?, decision = 'reject', resolved_at = ?
			WHERE id = ? AND status = ? AND expires_at = ? AND expires_at > ?
		`, ConfirmationRejected, nowStr, id, ConfirmationPending, conf.ExpiresAt, nowStr)
		if err != nil {
			e.writeMu.Unlock()
			return ScheduleConfirmation{}, nil, err
		}
		if n, _ := res.RowsAffected(); n != 1 {
			e.writeMu.Unlock()
			return ScheduleConfirmation{}, nil, ErrConfirmationExpired
		}
		if err := closeInboxTx("rejected"); err != nil {
			e.writeMu.Unlock()
			return ScheduleConfirmation{}, nil, err
		}
		if err := tx.Commit(); err != nil {
			e.writeMu.Unlock()
			return ScheduleConfirmation{}, nil, err
		}
		e.writeMu.Unlock()

		updated, err := e.GetConfirmation(ctx, id)
		if err != nil {
			return ScheduleConfirmation{}, nil, err
		}
		e.notifyConfirmationWaiters(updated)
		e.publishConfirmation(updated)
		return updated, nil, nil
	}

	// Approve: strictly validate payload JSON (rejecting duplicate/case-variant keys & trailing
	// tokens!), decode payload, enforce authoritative ledger binding, create schedule, claim
	// unexpired confirmation, and close inbox ATOMICALLY (P0-5, P0-7, R15-P1-5).
	topPayloadMap, strictErr := parseStrictConfirmationPayloadObject(conf.Payload)
	if strictErr != nil {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, nil, fmt.Errorf("%w: malformed or contradictory confirmation payload: %v", ErrInvalidArgument, strictErr)
	}
	// R15-P1-5: Reject any tampered/contradictory `origin_ledger_required` field in payload_json;
	// binding requirement is determined authoritatively from the immutable confirmation ID prefix!
	hasTamperedOriginFlag := false
	for k, v := range topPayloadMap {
		if strings.ReplaceAll(strings.ToLower(k), "_", "") == "originledgerrequired" {
			hasTamperedOriginFlag = true
			if b, ok := v.(bool); !ok || !b {
				e.writeMu.Unlock()
				return ScheduleConfirmation{}, nil, fmt.Errorf("%w: invalid or downgraded confirmation origin_ledger_required metadata", ErrConfirmationExpired)
			}
		}
	}
	var payloadObj ScheduleConfirmationPayload
	if err := json.Unmarshal(conf.Payload, &payloadObj); err != nil {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, nil, fmt.Errorf("%w: corrupted confirmation payload: %v", ErrInvalidArgument, err)
	}
	ctrlSessID := conf.ControlSessionID
	if ctrlSessID == "" {
		ctrlSessID = payloadObj.ControlSession.ID
	}
	normTrig, err := ValidateTrigger(payloadObj.Trigger, payloadObj.Timezone, now)
	if err != nil {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, nil, err
	}
	_, tzName, err := LoadTimezone(payloadObj.Timezone)
	if err != nil {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, nil, err
	}
	misfire := normalizeMisfirePolicy(payloadObj.MisfirePolicy, "")
	if misfire == "" {
		misfire = MisfireSkip
	}
	nextRunStr, err := activeNextRun(normTrig, tzName, now)
	if err != nil {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, nil, err
	}

	if strings.TrimSpace(payloadObj.Prompt) == "" {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, nil, fmt.Errorf("%w: confirmation prompt cannot be empty", ErrInvalidArgument)
	}
	targetKind, targetID := resolveTarget(payloadObj.Target, ctrlSessID)
	schedID := uuid.NewString()
	trigJSON, _ := json.Marshal(storedTrigger{ScheduleTrigger: normTrig, CreatedBy: ctrlSessID})

	// R13-P1-9, R14-P1-8, R15-P1-5 & R16-P1-4: Determine ledger-binding requirement AUTHORITATIVELY
	// from the immutable primary key prefix (`mcpc-`) and verify BOTH exact confirmation ID binding
	// AND canonical proposal digest against the originating `tool_requests` row so neither binding
	// substitution nor persisted proposal tampering can bypass confirmation invariants!
	var rawLedgerBind string
	lbErr := tx.QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, "schedule.conf_ledger."+id).Scan(&rawLedgerBind)
	if lbErr != nil && !errors.Is(lbErr, sql.ErrNoRows) {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, nil, lbErr
	}
	requiresLedgerBinding := strings.HasPrefix(id, mcpConfirmationIDPrefix) || !errors.Is(lbErr, sql.ErrNoRows) || hasTamperedOriginFlag
	if requiresLedgerBinding {
		if errors.Is(lbErr, sql.ErrNoRows) {
			e.writeMu.Unlock()
			return ScheduleConfirmation{}, nil, fmt.Errorf("%w: missing required confirmation ledger binding", ErrConfirmationExpired)
		}
		expectedDigest := computeProposalDigest(ctrlSessID, targetKind, targetID, strings.TrimSpace(payloadObj.Name), payloadObj.Prompt, normTrig, tzName, misfire)
		bindMap, bErr := parseStrictStringJSONObject(rawLedgerBind)
		if bErr != nil || len(bindMap) != 7 ||
			bindMap["caller_id"] == "" || bindMap["idempotency_key"] == "" ||
			bindMap["instance_id"] == "" || bindMap["lease_token"] == "" ||
			bindMap["confirmation_id"] != id || bindMap["proposal_digest"] != expectedDigest ||
			bindMap["input_hash"] == "" {
			e.writeMu.Unlock()
			return ScheduleConfirmation{}, nil, fmt.Errorf("%w: corrupted, substituted, or mismatched confirmation ledger binding", ErrConfirmationExpired)
		}
		// R16-P1-4: Verify the reverse 1:1 binding `schedule.ledger_conf.<sha256(caller\0idem)>`
		// so substituting another live `schedule.create` reservation into `schedule.conf_ledger.<id>`
		// ALWAYS fails closed!
		revKey := scheduleLedgerReverseKey(bindMap["caller_id"], bindMap["idempotency_key"])
		var rawRevBind string
		revErr := tx.QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, revKey).Scan(&rawRevBind)
		if revErr != nil {
			e.writeMu.Unlock()
			return ScheduleConfirmation{}, nil, fmt.Errorf("%w: missing reverse schedule ledger binding", ErrConfirmationExpired)
		}
		revMap, rbErr := parseStrictStringJSONObject(rawRevBind)
		if rbErr != nil || len(revMap) != 7 ||
			revMap["caller_id"] != bindMap["caller_id"] ||
			revMap["idempotency_key"] != bindMap["idempotency_key"] ||
			revMap["instance_id"] != bindMap["instance_id"] ||
			revMap["lease_token"] != bindMap["lease_token"] ||
			revMap["confirmation_id"] != id ||
			revMap["proposal_digest"] != expectedDigest ||
			revMap["input_hash"] != bindMap["input_hash"] {
			e.writeMu.Unlock()
			return ScheduleConfirmation{}, nil, fmt.Errorf("%w: reverse schedule ledger binding mismatch or substitution detected", ErrConfirmationExpired)
		}
		var reqMethod, reqInputHash, reqStatus, reqErrJSON string
		rErr := tx.QueryRowContext(ctx, `
			SELECT method, input_hash, status, COALESCE(error_json, '') FROM tool_requests
			WHERE caller_id = ? AND idempotency_key = ?
		`, bindMap["caller_id"], bindMap["idempotency_key"]).Scan(&reqMethod, &reqInputHash, &reqStatus, &reqErrJSON)
		if rErr != nil || reqMethod != "schedule.create" || reqStatus != "in_progress" || reqInputHash != bindMap["input_hash"] {
			e.writeMu.Unlock()
			return ScheduleConfirmation{}, nil, fmt.Errorf("%w: originating schedule.create ledger reservation is no longer active or input_hash mismatched", ErrConfirmationExpired)
		}
		meta, mErr := parseStrictStringJSONObject(reqErrJSON)
		if mErr != nil ||
			meta["instance_id"] != bindMap["instance_id"] ||
			meta["lease_token"] != bindMap["lease_token"] {
			e.writeMu.Unlock()
			return ScheduleConfirmation{}, nil, fmt.Errorf("%w: originating schedule.create ledger ownership changed or malformed", ErrConfirmationExpired)
		}
		leaseExp, pErr := time.Parse("2006-01-02T15:04:05.000000000Z", meta["lease_expires_at"])
		if pErr != nil || !leaseExp.After(now) {
			e.writeMu.Unlock()
			return ScheduleConfirmation{}, nil, fmt.Errorf("%w: originating schedule.create ledger lease expired", ErrConfirmationExpired)
		}
	}

	sInsRes, err := tx.ExecContext(ctx, `
		INSERT INTO schedules (
			id, control_session_id, target_kind, target_id, name, prompt, trigger_json,
			timezone, misfire_policy, status, revision, next_run_at, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
	`, schedID, nullStr(ctrlSessID), targetKind, targetID,
		strings.TrimSpace(payloadObj.Name), payloadObj.Prompt,
		string(trigJSON), tzName, misfire, StatusActive, nextRunStr, nowStr, nowStr)
	if err != nil {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, nil, err
	}
	if n, raErr := sInsRes.RowsAffected(); raErr != nil || n != 1 {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, nil, fmt.Errorf("insert schedule affected %d rows", n)
	}

	res, err := tx.ExecContext(ctx, `
		UPDATE schedule_confirmations
		SET status = ?, decision = 'approve', schedule_id = ?, resolved_at = ?
		WHERE id = ? AND status = ? AND expires_at = ? AND expires_at > ?
	`, ConfirmationApproved, schedID, nowStr, id, ConfirmationPending, conf.ExpiresAt, nowStr)
	if err != nil {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, nil, err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		// Rolling back tx automatically rolls back the inserted schedule as well!
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, nil, ErrConfirmationExpired
	}
	if err := closeInboxTx("resolved"); err != nil {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, nil, err
	}

	if err := tx.Commit(); err != nil {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, nil, err
	}
	e.writeMu.Unlock()

	updated, err := e.GetConfirmation(ctx, id)
	if err != nil {
		return ScheduleConfirmation{}, nil, err
	}
	created, err := e.Get(ctx, schedID)
	if err != nil {
		return ScheduleConfirmation{}, nil, err
	}
	e.notifyConfirmationWaiters(updated)
	e.publishConfirmation(updated)
	e.publishChanged("created", created.ID, created.Revision, "")
	return updated, &created, nil
}

// inboxTargetMatchesConfirmation requires one unambiguous canonical confirmation target
// and rejects contradictory confirmation_id vs confirmationId values (P0-7).
func inboxTargetMatchesConfirmation(targetJSON, confirmationID string) bool {
	var t map[string]any
	if err := json.Unmarshal([]byte(targetJSON), &t); err != nil || t == nil {
		return false
	}
	if rawType, hasType := t["type"]; hasType {
		tType, ok := rawType.(string)
		if !ok || (tType != "" && tType != "schedule_confirmation") {
			return false
		}
	}
	rawSnake, hasSnake := t["confirmation_id"]
	rawCamel, hasCamel := t["confirmationId"]
	if !hasSnake && !hasCamel {
		return false
	}
	var snakeID, camelID string
	if hasSnake {
		s, ok := rawSnake.(string)
		if !ok || strings.TrimSpace(s) == "" {
			return false
		}
		snakeID = s
	}
	if hasCamel {
		s, ok := rawCamel.(string)
		if !ok || strings.TrimSpace(s) == "" {
			return false
		}
		camelID = s
	}
	if hasSnake && hasCamel && snakeID != camelID {
		return false
	}
	if hasSnake {
		return snakeID == confirmationID
	}
	return camelID == confirmationID
}

// CancelConfirmation atomically invalidates a pending schedule confirmation card when its
// originating caller wait or ledger reservation is lost/cancelled, preventing late owner
// approvals from creating orphan schedules (R13-P1-9).
func (e *Engine) CancelConfirmation(ctx context.Context, id, reason string) error {
	_, _, err := e.CancelOrGetConfirmation(ctx, id, reason)
	return err
}

// CancelOrGetConfirmation atomically arbitrates caller cancellation/timeout against concurrent
// peer approval at the SQLite BEGIN IMMEDIATE transaction boundary (R16-P1-3):
//   - If cancellation wins (`RowsAffected()==1`), marks the confirmation `rejected` (`cancelled`),
//     closes matching pending inbox items, commits, and returns `(cancelledConf, true, nil)`.
//   - If a concurrent approval/rejection/expiry already committed before this BEGIN IMMEDIATE tx
//     acquired the writer lock (`RowsAffected()==0`), reads and returns the authoritative committed
//     confirmation `(authoritativeConf, false, nil)` so the caller reconciles instead of split-braining!
func (e *Engine) CancelOrGetConfirmation(ctx context.Context, id, reason string) (ScheduleConfirmation, bool, error) {
	e.writeMu.Lock()
	tx, err := e.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, false, err
	}
	defer func() { _ = tx.Rollback() }()

	now := e.nowUTC()
	nowStr := formatFixedUTC(now)

	res, err := tx.ExecContext(ctx, `
		UPDATE schedule_confirmations
		SET status = ?, decision = 'cancelled', resolved_at = ?
		WHERE id = ? AND status = ?
	`, ConfirmationRejected, nowStr, id, ConfirmationPending)
	if err != nil {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, false, err
	}
	n, raErr := res.RowsAffected()
	if raErr != nil {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, false, raErr
	}
	if n == 1 {
		rows, qErr := tx.QueryContext(ctx, `
			SELECT id, target_json FROM inbox_items WHERE source_kind IN ('schedule.confirmation', 'schedule_confirmation') AND status = 'pending'
		`)
		if qErr == nil {
			var closeIDs []string
			for rows.Next() {
				var iid, tjson string
				if rows.Scan(&iid, &tjson) == nil && inboxTargetMatchesConfirmation(tjson, id) {
					closeIDs = append(closeIDs, iid)
				}
			}
			_ = rows.Close()
			for _, iid := range closeIDs {
				_, _ = tx.ExecContext(ctx, `
					UPDATE inbox_items
					SET status = 'rejected', unread = 0, read_at = COALESCE(read_at, ?), read_generation = generation, closed_at = COALESCE(closed_at, ?), revision = revision + 1, updated_at = ?
					WHERE id = ? AND status = 'pending'
				`, nowStr, nowStr, nowStr, iid)
			}
		}
	}
	current, gErr := scanConfirmation(tx.QueryRowContext(ctx, confirmationSelectSQL+` WHERE id = ?`, id))
	if gErr != nil {
		e.writeMu.Unlock()
		if errors.Is(gErr, sql.ErrNoRows) {
			return ScheduleConfirmation{}, false, ErrNotFound
		}
		return ScheduleConfirmation{}, false, gErr
	}
	if err := tx.Commit(); err != nil {
		e.writeMu.Unlock()
		return ScheduleConfirmation{}, false, err
	}
	e.writeMu.Unlock()
	if n == 1 {
		e.notifyConfirmationWaiters(current)
		e.publishConfirmation(current)
	}
	_ = reason
	return current, n == 1, nil
}

// WaitConfirmation blocks until the confirmation card is resolved, expires, or ctx is cancelled.
func (e *Engine) WaitConfirmation(ctx context.Context, id string) (ScheduleConfirmation, error) {
	ch := make(chan ScheduleConfirmation, 1)
	e.waitMu.Lock()
	e.waiters[id] = append(e.waiters[id], ch)
	e.waitMu.Unlock()

	defer func() {
		e.waitMu.Lock()
		list := e.waiters[id]
		filtered := list[:0]
		for _, w := range list {
			if w != ch {
				filtered = append(filtered, w)
			}
		}
		if len(filtered) == 0 {
			delete(e.waiters, id)
		} else {
			e.waiters[id] = filtered
		}
		e.waitMu.Unlock()
	}()

	curr, err := e.GetConfirmation(ctx, id)
	if err != nil {
		return ScheduleConfirmation{}, err
	}
	if curr.Status != ConfirmationPending {
		return curr, nil
	}

	// R14-P1-9: Poll SQLite periodically alongside local waiter channel AND perform a final durable
	// SQLite check on ctx.Done() so approvals resolved by another Engine instance sharing the same DB
	// are ALWAYS observed cleanly without false timeouts!
	tk := time.NewTicker(50 * time.Millisecond)
	defer tk.Stop()
	for {
		select {
		case resolved := <-ch:
			return resolved, nil
		case <-tk.C:
			curr, gErr := e.GetConfirmation(ctx, id)
			if gErr != nil {
				if ctx.Err() != nil {
					checkCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
					durable, dErr := e.GetConfirmation(checkCtx, id)
					cancel()
					if dErr == nil && durable.Status != ConfirmationPending {
						return durable, nil
					}
				}
				return ScheduleConfirmation{}, gErr
			}
			if curr.Status != ConfirmationPending {
				return curr, nil
			}
		case <-ctx.Done():
			checkCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
			curr, gErr := e.GetConfirmation(checkCtx, id)
			cancel()
			if gErr == nil && curr.Status != ConfirmationPending {
				return curr, nil
			}
			return ScheduleConfirmation{}, ctx.Err()
		}
	}
}

// parseStrictStringJSONObject strictly decodes a flat JSON object of string values while
// rejecting duplicate keys, case-folded key collisions, non-string values, and trailing tokens (R14-P1-8).
func parseStrictStringJSONObject(raw string) (map[string]string, error) {
	if strings.TrimSpace(raw) == "" || !json.Valid([]byte(raw)) {
		return nil, errors.New("empty or invalid json object")
	}
	dec := json.NewDecoder(strings.NewReader(raw))
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	if d, ok := tok.(json.Delim); !ok || d != '{' {
		return nil, errors.New("expected json object")
	}
	out := map[string]string{}
	seenFold := map[string]string{}
	for dec.More() {
		kTok, kErr := dec.Token()
		if kErr != nil {
			return nil, kErr
		}
		k, ok := kTok.(string)
		if !ok {
			return nil, errors.New("expected string key")
		}
		if _, dup := out[k]; dup {
			return nil, fmt.Errorf("duplicate json key %q", k)
		}
		folded := strings.ToLower(k)
		if prev, dupFold := seenFold[folded]; dupFold {
			return nil, fmt.Errorf("conflicting case-variant json keys %q and %q", prev, k)
		}
		seenFold[folded] = k
		vTok, vErr := dec.Token()
		if vErr != nil {
			return nil, vErr
		}
		vStr, ok := vTok.(string)
		if !ok {
			return nil, fmt.Errorf("expected string value for key %q", k)
		}
		out[k] = vStr
	}
	endTok, eErr := dec.Token()
	if eErr != nil {
		return nil, eErr
	}
	if d, ok := endTok.(json.Delim); !ok || d != '}' {
		return nil, errors.New("expected closing brace")
	}
	if _, trailErr := dec.Token(); !errors.Is(trailErr, io.EOF) {
		return nil, errors.New("unexpected trailing json token")
	}
	return out, nil
}

func parseStrictJSONValueRec(dec *json.Decoder, depth int) (any, error) {
	if depth > 64 {
		return nil, errors.New("json nesting depth exceeded")
	}
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	switch tv := tok.(type) {
	case json.Delim:
		switch tv {
		case '{':
			obj := map[string]any{}
			seenFold := map[string]string{}
			for dec.More() {
				kTok, kErr := dec.Token()
				if kErr != nil {
					return nil, kErr
				}
				k, ok := kTok.(string)
				if !ok {
					return nil, errors.New("expected string key")
				}
				if _, dup := obj[k]; dup {
					return nil, fmt.Errorf("duplicate json key %q", k)
				}
				folded := strings.ToLower(k)
				if prev, dupFold := seenFold[folded]; dupFold {
					return nil, fmt.Errorf("conflicting case-variant json keys %q and %q", prev, k)
				}
				seenFold[folded] = k
				v, vErr := parseStrictJSONValueRec(dec, depth+1)
				if vErr != nil {
					return nil, vErr
				}
				obj[k] = v
			}
			endTok, eErr := dec.Token()
			if eErr != nil {
				return nil, eErr
			}
			if d, ok := endTok.(json.Delim); !ok || d != '}' {
				return nil, errors.New("expected closing brace")
			}
			return obj, nil
		case '[':
			arr := []any{}
			for dec.More() {
				v, vErr := parseStrictJSONValueRec(dec, depth+1)
				if vErr != nil {
					return nil, vErr
				}
				arr = append(arr, v)
			}
			endTok, eErr := dec.Token()
			if eErr != nil {
				return nil, eErr
			}
			if d, ok := endTok.(json.Delim); !ok || d != ']' {
				return nil, errors.New("expected closing bracket")
			}
			return arr, nil
		default:
			return nil, fmt.Errorf("unexpected delimiter %q", tv)
		}
	default:
		return tv, nil
	}
}

func parseStrictConfirmationPayloadObject(raw []byte) (map[string]any, error) {
	if len(raw) == 0 || !json.Valid(raw) {
		return nil, errors.New("invalid json payload")
	}
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.UseNumber()
	val, err := parseStrictJSONValueRec(dec, 0)
	if err != nil {
		return nil, err
	}
	obj, ok := val.(map[string]any)
	if !ok {
		return nil, errors.New("payload root must be json object")
	}
	if _, trailErr := dec.Token(); !errors.Is(trailErr, io.EOF) {
		return nil, errors.New("unexpected trailing json token")
	}
	return obj, nil
}

// computeProposalDigest produces a deterministic SHA-256 hex digest over all canonicalized
// security-relevant fields of a proposed schedule confirmation (R16-P1-4).
func computeProposalDigest(controlSessionID, targetKind, targetID, name, prompt string, normTrig ScheduleTrigger, tzName, misfire string) string {
	canon, _ := json.Marshal(struct {
		ControlSessionID string          `json:"control_session_id"`
		TargetKind       string          `json:"target_kind"`
		TargetID         string          `json:"target_id"`
		Name             string          `json:"name"`
		Prompt           string          `json:"prompt"`
		Trigger          ScheduleTrigger `json:"trigger"`
		Timezone         string          `json:"timezone"`
		MisfirePolicy    string          `json:"misfire_policy"`
	}{
		ControlSessionID: controlSessionID,
		TargetKind:       targetKind,
		TargetID:         targetID,
		Name:             name,
		Prompt:           prompt,
		Trigger:          normTrig,
		Timezone:         tzName,
		MisfirePolicy:    misfire,
	})
	sum := sha256.Sum256(canon)
	return hex.EncodeToString(sum[:])
}

func scheduleLedgerReverseKey(callerID, idempotencyKey string) string {
	sum := sha256.Sum256([]byte(callerID + "\x00" + idempotencyKey))
	return "schedule.ledger_conf." + hex.EncodeToString(sum[:])
}

func (e *Engine) notifyConfirmationWaiters(conf ScheduleConfirmation) {
	e.waitMu.Lock()
	list := e.waiters[conf.ID]
	delete(e.waiters, conf.ID)
	e.waitMu.Unlock()
	for _, ch := range list {
		select {
		case ch <- conf:
		default:
		}
	}
}

// ExpireConfirmations transitions any pending confirmation whose expires_at <= now to expired.
func (e *Engine) ExpireConfirmations(ctx context.Context) (int, error) {
	now := e.nowUTC()
	rows, err := e.db.Reader().QueryContext(ctx, confirmationSelectSQL+` WHERE status = ?`, ConfirmationPending)
	if err != nil {
		return 0, err
	}
	var toExpire []ScheduleConfirmation
	for rows.Next() {
		c, err := scanConfirmation(rows)
		if err != nil {
			_ = rows.Close()
			return 0, err
		}
		exp, err := time.Parse(time.RFC3339Nano, c.ExpiresAt)
		if err == nil && !now.Before(exp) {
			toExpire = append(toExpire, c)
		}
	}
	_ = rows.Close()

	expiredCount := 0
	nowStr := formatFixedUTC(now)
	for _, c := range toExpire {
		e.writeMu.Lock()
		res, err := e.db.Writer().ExecContext(ctx, `
			UPDATE schedule_confirmations SET status = ?, resolved_at = ? WHERE id = ? AND status = ?
		`, ConfirmationExpired, nowStr, c.ID, ConfirmationPending)
		e.writeMu.Unlock()
		if err != nil {
			return expiredCount, err
		}
		if n, _ := res.RowsAffected(); n > 0 {
			expiredCount++
			c.Status = ConfirmationExpired
			resStr := nowStr
			c.ResolvedAt = &resStr
			c.UpdatedAt = nowStr
			e.notifyConfirmationWaiters(c)
			e.publishConfirmation(c)
		}
	}
	return expiredCount, nil
}

// RecoverInterruptedRuns reconciles schedule_runs left in "running" state from a
// prior crash against tool_deliveries evidence instead of blindly marking all failed (P1-16).
func (e *Engine) RecoverInterruptedRuns(ctx context.Context) (int, error) {
	nowStr := formatFixedUTC(e.nowUTC())
	rows, err := e.db.Reader().QueryContext(ctx, runSelectSQL+` WHERE status = 'running'`)
	if err != nil {
		return 0, err
	}
	var running []ScheduleRun
	for rows.Next() {
		r, err := scanRun(rows)
		if err != nil {
			_ = rows.Close()
			return 0, err
		}
		running = append(running, r)
	}
	_ = rows.Close()

	reconciled := 0
	for _, r := range running {
		newStatus := "failed"
		errMsg := "host_restarted_during_execution"

		if r.DeliveryID != "" {
			var dState string
			qErr := e.db.Reader().QueryRowContext(ctx,
				`SELECT state FROM tool_deliveries WHERE id = ?`, r.DeliveryID,
			).Scan(&dState)
			if qErr == nil {
				switch dState {
				case "completed":
					newStatus = "succeeded"
					errMsg = ""
				case "started", "queued", "steered", "unknown":
					newStatus = "unknown"
					errMsg = "delivery_outcome_uncertain_after_restart"
				}
			}
		}

		changed, pausedRev, uErr := e.finishRun(ctx, r, newStatus, nowStr, r.DeliveryID, errMsg, 0)
		if uErr != nil {
			return reconciled, uErr
		}
		if changed {
			reconciled++
		}
		if pausedRev != 0 {
			e.publishChanged(StatusPaused, r.ScheduleID, pausedRev, r.ID)
		}
	}
	return reconciled, nil
}

// ListRuns lists execution runs for a schedule ordered newest-first.
func (e *Engine) ListRuns(ctx context.Context, scheduleID, cursor string, limit int) ([]ScheduleRun, string, error) {
	if _, err := e.Get(ctx, scheduleID); err != nil {
		return nil, "", err
	}
	offset, err := parseStrictCursor(cursor)
	if err != nil {
		return nil, "", err
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}

	rows, err := e.db.Reader().QueryContext(ctx, runSelectSQL+`
		WHERE schedule_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?
	`, scheduleID, limit+1, offset)
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()

	out := []ScheduleRun{}
	for rows.Next() {
		r, err := scanRun(rows)
		if err != nil {
			return nil, "", err
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, "", err
	}
	_ = rows.Close()
	for i := range out {
		e.hydrateRunLegacyMeta(ctx, &out[i])
	}
	var nextCursor string
	if len(out) > limit {
		out = out[:limit]
		nextCursor = strconv.Itoa(offset + limit)
	}
	return out, nextCursor, nil
}

// GetRun returns a single schedule run by ID.
func (e *Engine) GetRun(ctx context.Context, runID string) (ScheduleRun, error) {
	row := e.db.Reader().QueryRowContext(ctx, runSelectSQL+` WHERE id = ?`, runID)
	r, err := scanRun(row)
	if errors.Is(err, sql.ErrNoRows) {
		return ScheduleRun{}, ErrNotFound
	}
	if err == nil {
		e.hydrateRunLegacyMeta(ctx, &r)
	}
	return r, err
}

func (e *Engine) hydrateRunLegacyMeta(ctx context.Context, r *ScheduleRun) {
	if r == nil || e.db == nil {
		return
	}
	if strings.TrimSpace(r.DeliveryID) != "" && (r.TargetSessionID == nil || r.TurnID == nil) {
		var sessID, turnID sql.NullString
		if qErr := e.db.Reader().QueryRowContext(ctx, `
			SELECT session_id, turn_id FROM tool_deliveries WHERE id = ?
		`, r.DeliveryID).Scan(&sessID, &turnID); qErr == nil {
			if r.TargetSessionID == nil && sessID.Valid && strings.TrimSpace(sessID.String) != "" {
				v := strings.TrimSpace(sessID.String)
				r.TargetSessionID = &v
			}
			if r.TurnID == nil && turnID.Valid && strings.TrimSpace(turnID.String) != "" {
				v := strings.TrimSpace(turnID.String)
				r.TurnID = &v
			}
		}
	}
	raw, ok, err := e.db.Settings().GetRaw(ctx, "import.legacy_meta.schedule_run."+r.ID)
	if err != nil || !ok || strings.TrimSpace(raw) == "" {
		return
	}
	var meta map[string]any
	if json.Unmarshal([]byte(raw), &meta) != nil || meta == nil {
		return
	}
	if tk, ok := meta["trigger_kind"].(string); ok && strings.TrimSpace(tk) != "" {
		r.TriggerKind = strings.TrimSpace(tk)
	}
	if em, ok := meta["execution_mode"].(string); ok && strings.TrimSpace(em) != "" {
		r.ExecutionMode = strings.TrimSpace(em)
	}
	if ts, ok := meta["target_session_id"].(string); ok && strings.TrimSpace(ts) != "" {
		v := strings.TrimSpace(ts)
		r.TargetSessionID = &v
	}
	if sm, ok := meta["summary"].(string); ok && strings.TrimSpace(sm) != "" {
		v := strings.TrimSpace(sm)
		r.Summary = &v
	}
	if ec, ok := meta["error_code"].(string); ok && strings.TrimSpace(ec) != "" {
		v := strings.TrimSpace(ec)
		r.ErrorCode = &v
	}
}

// Tick performs a single deterministic scheduler evaluation at e.nowUTC().
// Safe for concurrent ticks: atomic SQL CAS + slot deduplication prevent duplicate runs (P1-15).
func (e *Engine) Tick(ctx context.Context) (TickSummary, error) {
	return e.tick(ctx, nil)
}

// tick waits for each run, or hands them to background, which counts them as fired. Then each
// target runs one schedule at a time, and a target that hangs only delays its own.
func (e *Engine) tick(ctx context.Context, background func(func())) (TickSummary, error) {
	var summary TickSummary
	expired, err := e.ExpireConfirmations(ctx)
	if err != nil {
		return summary, err
	}
	summary.ExpiredConfirmations = expired

	now := e.nowUTC()
	rows, err := e.db.Reader().QueryContext(ctx, scheduleSelectSQL+` WHERE status = ? AND next_run_at IS NOT NULL ORDER BY next_run_at`, StatusActive)
	if err != nil {
		return summary, err
	}
	var due []Schedule
	for rows.Next() {
		s, err := scanSchedule(rows)
		if err != nil {
			_ = rows.Close()
			return summary, err
		}
		nextAt, err := time.Parse(time.RFC3339Nano, s.NextRunAt)
		if err != nil {
			continue
		}
		if !nextAt.After(now) {
			due = append(due, s)
		}
	}
	_ = rows.Close()

	for _, sched := range due {
		// A synchronous dispatch earlier in this tick may have taken time.
		now := e.nowUTC()
		slot, err := sched.dueSlot(now)
		if err != nil {
			return summary, err
		}
		if slot.at.After(now) {
			continue
		}
		delayed, _ := e.delayed.Load(sched.ID)
		if now.Sub(slot.at) > e.misfireGraceWindow && sched.MisfirePolicy == MisfireSkip && delayed != slot.at {
			claimed, err := e.recordSkippedMisfire(ctx, sched, slot, now)
			if err != nil {
				return summary, err
			}
			if claimed {
				e.delayed.CompareAndDelete(sched.ID, delayed)
				summary.SkippedRuns++
			}
			continue
		}

		run, claimed, err := e.claimRun(ctx, sched, now, &slot)
		if err != nil {
			return summary, err
		}
		if !claimed {
			// The target is busy, or another writer won the slot.
			continue
		}
		e.delayed.CompareAndDelete(sched.ID, delayed)
		if background != nil {
			background(func() {
				_, _ = e.dispatchRun(ctx, sched, run)
			})
			summary.FiredRuns++
			continue
		}
		if run, err = e.dispatchRun(ctx, sched, run); err != nil {
			return summary, err
		}
		if run.Status == "failed" {
			summary.FailedRuns++
		} else {
			summary.FiredRuns++
		}
	}
	return summary, nil
}

// Run executes the scheduler tick loop until ctx is cancelled.
func (e *Engine) Run(ctx context.Context) error {
	_, _ = e.RecoverInterruptedRuns(ctx)
	var runs sync.WaitGroup
	defer runs.Wait()
	ticker := time.NewTicker(e.tickInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
			_, _ = e.tick(ctx, runs.Go)
		}
	}
}

type dueSlot struct {
	at         time.Time
	nextRun    sql.NullString
	nextStatus string
}

// Decide which slot to audit or dispatch and where to advance in one clock
// snapshot. The original next_run_at remains the CAS key in both paths.
func (s Schedule) dueSlot(now time.Time) (dueSlot, error) {
	at, err := time.Parse(time.RFC3339Nano, s.NextRunAt)
	if err != nil {
		return dueSlot{}, err
	}
	if s.Trigger.Kind == TriggerKindOnce {
		return dueSlot{at: at, nextStatus: StatusCompleted}, nil
	}
	next, _, err := NextFire(s.Trigger, s.Timezone, now)
	if err != nil {
		return dueSlot{}, err
	}
	if s.Trigger.Kind == TriggerKindInterval {
		// Collapse missed intervals to the latest due slot, including one
		// that is still inside grace even when the oldest slot is stale.
		if latest := next.Add(-time.Duration(s.Trigger.EveryMs) * time.Millisecond); latest.After(at) {
			at = latest
		}
	}
	return dueSlot{at: at, nextRun: nullStr(formatFixedUTC(next)), nextStatus: StatusActive}, nil
}

func (e *Engine) recordSkippedMisfire(ctx context.Context, sched Schedule, slot dueSlot, now time.Time) (bool, error) {
	runID := uuid.NewString()
	nowStr := formatFixedUTC(now)
	schedStr := formatFixedUTC(slot.at)

	e.writeMu.Lock()
	tx, err := e.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		e.writeMu.Unlock()
		return false, err
	}
	// Atomic CAS checking observed revision, status='active', and next_run_at (P1-15).
	res, err := tx.ExecContext(ctx, `
		UPDATE schedules SET status = ?, next_run_at = ?, revision = revision + 1, updated_at = ?
		WHERE id = ? AND revision = ? AND status = ? AND next_run_at = ?
	`, slot.nextStatus, slot.nextRun, nowStr, sched.ID, sched.Revision, StatusActive, sched.NextRunAt)
	if err != nil {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return false, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return false, nil
	}
	existing, err := slotRecorded(ctx, tx, sched.ID, schedStr)
	if err != nil {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return false, err
	}
	if existing {
		// Slot already recorded; STILL commit the next_run_at advancement so scheduler never stalls (P1-10)!
		err = tx.Commit()
		e.writeMu.Unlock()
		return false, err
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO schedule_runs (id, schedule_id, status, scheduled_for, started_at, finished_at, error, created_at)
		VALUES (?, ?, 'skipped', ?, ?, ?, 'misfire_skipped', ?)
	`, runID, sched.ID, schedStr, nowStr, nowStr, nowStr); err != nil {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return false, err
	}
	err = tx.Commit()
	e.writeMu.Unlock()
	if err != nil {
		return false, err
	}
	e.publishChanged("skipped", sched.ID, sched.Revision+1, runID)
	return true, nil
}

func slotRecorded(ctx context.Context, tx *sql.Tx, id, scheduledFor string) (bool, error) {
	var exists bool
	err := tx.QueryRowContext(ctx, `
		SELECT EXISTS (SELECT 1 FROM schedule_runs WHERE schedule_id = ? AND scheduled_for = ?)
	`, id, scheduledFor).Scan(&exists)
	return exists, err
}

// A nil slot denotes RunNow, which never consumes a scheduled occurrence.
func (e *Engine) claimRun(ctx context.Context, sched Schedule, now time.Time, slot *dueSlot) (ScheduleRun, bool, error) {
	runID := uuid.NewString()
	// Pre-allocate durable delivery_id linkage BEFORE triggering dispatch side effects (P1-11).
	preDeliveryID := "sched-deliv-" + runID
	nowStr := formatFixedUTC(now)
	rawSchedStr := nowStr
	var storedSchedFor string
	triggerKind := "scheduled"
	if slot != nil {
		rawSchedStr = formatFixedUTC(slot.at)
		storedSchedFor = rawSchedStr
	} else {
		// Separate manual run_now identity from scheduled slot timestamps so manual fire at exact due time
		// NEVER collides with or stalls the scheduled slot (P1-10).
		storedSchedFor = manualSlotPrefix + rawSchedStr + "#" + runID[:8]
		triggerKind = "manual"
	}

	// Crash-safe atomic CAS claim (P1-10, P1-11, P1-15): verify observed revision, active status,
	// next_run_at (for ticked runs), and separate manual vs scheduled slot identity.
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	tx, err := e.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return ScheduleRun{}, false, err
	}
	defer tx.Rollback()
	// The writer uses BEGIN IMMEDIATE. Check the target inside the same
	// transaction as the running row insert, across all engines and entry points.
	var busy bool
	err = tx.QueryRowContext(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM schedules s
			WHERE s.target_kind = ? AND s.target_id = ? AND COALESCE(s.control_session_id, '') = ?
			  AND EXISTS (SELECT 1 FROM schedule_runs r WHERE r.schedule_id = s.id AND r.status = 'running')
		)
	`, sched.TargetKind, sched.TargetID, sched.ControlSessionID).Scan(&busy)
	if err != nil {
		return ScheduleRun{}, false, err
	}
	if busy {
		if slot == nil {
			return ScheduleRun{}, false, fmt.Errorf("%w: schedule target is busy", ErrConflict)
		}
		// Intervals always re-evaluate grace against the latest due slot.
		if sched.Trigger.Kind != TriggerKindInterval && now.Sub(slot.at) <= e.misfireGraceWindow {
			e.delayed.Store(sched.ID, slot.at)
		}
		return ScheduleRun{}, false, nil
	}
	var res sql.Result
	if slot != nil {
		res, err = tx.ExecContext(ctx, `
			UPDATE schedules
			SET status = ?, last_run_at = ?, next_run_at = ?, revision = revision + 1, updated_at = ?
			WHERE id = ? AND revision = ? AND status = ? AND next_run_at = ?
		`, slot.nextStatus, nowStr, slot.nextRun, nowStr, sched.ID, sched.Revision, StatusActive, sched.NextRunAt)
	} else {
		res, err = tx.ExecContext(ctx, `
			UPDATE schedules
			SET last_run_at = ?, revision = revision + 1, updated_at = ?
			WHERE id = ? AND revision = ? AND status <> ?
		`, nowStr, nowStr, sched.ID, sched.Revision, StatusArchived)
	}
	if err != nil {
		return ScheduleRun{}, false, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		if slot == nil {
			return ScheduleRun{}, false, ErrRevisionConflict
		}
		return ScheduleRun{}, false, nil
	}
	if slot != nil {
		existing, err := slotRecorded(ctx, tx, sched.ID, storedSchedFor)
		if err != nil {
			return ScheduleRun{}, false, err
		}
		if existing {
			// Slot already claimed previously; commit next_run_at advancement so subsequent slots proceed (P1-10)!
			return ScheduleRun{}, false, tx.Commit()
		}
	}
	// Persist stable pre-allocated delivery_id BEFORE dispatch side effects (P1-11).
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO schedule_runs (id, schedule_id, status, scheduled_for, started_at, delivery_id, created_at)
		VALUES (?, ?, 'running', ?, ?, ?, ?)
	`, runID, sched.ID, storedSchedFor, nowStr, preDeliveryID, nowStr); err != nil {
		return ScheduleRun{}, false, err
	}
	if err := tx.Commit(); err != nil {
		return ScheduleRun{}, false, err
	}

	return ScheduleRun{
		ID:           runID,
		ScheduleID:   sched.ID,
		TriggerKind:  triggerKind,
		Status:       "running",
		ScheduledFor: rawSchedStr,
		StartedAt:    nowStr,
		DeliveryID:   preDeliveryID,
		CreatedAt:    nowStr,
	}, true, nil
}

// Keep the original slot and delivery ID. A missing receipt alone is not
// evidence of rejection: the dispatcher could have lost the response.
func (e *Engine) dispatchClaim(ctx context.Context, disp TriggerDispatcher, sched Schedule, run ScheduleRun) (string, error) {
	id, err := disp.DispatchSchedule(ctx, sched, run)
	if err == nil || sched.Trigger.Kind != TriggerKindOnce || run.TriggerKind != "scheduled" {
		return id, err
	}
	due, parseErr := time.Parse(time.RFC3339Nano, run.ScheduledFor)
	if parseErr != nil {
		return id, err
	}
	deadline := due.Add(e.misfireGraceWindow)
	for _, delay := range []time.Duration{250 * time.Millisecond, time.Second, 4 * time.Second} {
		var committed interface{ DeliveryCommitted() bool }
		if err == nil || id != "" || ctx.Err() != nil || !e.nowUTC().Add(delay).Before(deadline) ||
			(errors.As(err, &committed) && committed.DeliveryCommitted()) {
			break
		}
		var state string
		qErr := e.db.Reader().QueryRowContext(ctx, "SELECT state FROM tool_deliveries WHERE id = ?", run.DeliveryID).Scan(&state)
		rejected := qErr == nil && state == "pre_dispatch_failed"
		notReady := errors.Is(qErr, sql.ErrNoRows) && errors.Is(err, session.ErrProxyNotReady)
		if !rejected && !notReady {
			break
		}
		select {
		case <-ctx.Done():
			return id, err
		case <-time.After(delay):
		}
		if ctx.Err() != nil || !e.nowUTC().Before(deadline) {
			break
		}
		id, err = disp.DispatchSchedule(ctx, sched, run)
	}
	return id, err
}

func (e *Engine) dispatchRun(ctx context.Context, sched Schedule, run ScheduleRun) (ScheduleRun, error) {
	e.writeMu.Lock()
	disp := e.dispatcher
	e.writeMu.Unlock()
	runID, preDeliveryID := run.ID, run.DeliveryID

	// Fail closed when dispatcher is nil, returns empty deliveryID, or fails to honor
	// the pre-allocated run.DeliveryID end-to-end (P1-2, P1-3, P1-11, P1-16).
	// Check explicit non-empty deliveryID mismatch UNCONDITIONALLY (even when dispatchErr != nil,
	// e.g. context.Canceled) so a mismatched ID NEVER silently reconciles to succeeded!
	var deliveryID string
	var dispatchErr error
	contractViolation := false
	if disp == nil {
		dispatchErr = errors.New("dispatcher_unavailable")
		contractViolation = true
	} else {
		deliveryID, dispatchErr = e.dispatchClaim(ctx, disp, sched, run)
		deliveryID = strings.TrimSpace(deliveryID)
		if deliveryID != "" && deliveryID != preDeliveryID {
			if dispatchErr != nil {
				dispatchErr = fmt.Errorf("delivery_id_mismatch: dispatcher returned %q instead of reserved %q: %w", deliveryID, preDeliveryID, dispatchErr)
			} else {
				dispatchErr = fmt.Errorf("delivery_id_mismatch: dispatcher returned %q instead of reserved %q", deliveryID, preDeliveryID)
			}
			contractViolation = true
		} else if dispatchErr == nil && deliveryID == "" {
			dispatchErr = errors.New("empty_delivery_id")
			contractViolation = true
		}
	}

	finCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()

	finishedStr := formatFixedUTC(e.nowUTC())
	finalStatus := "succeeded"
	var errMsg string
	if dispatchErr != nil {
		if contractViolation {
			// P1-2/P1-3: Explicit contract violation MUST ALWAYS fail the run — NEVER silently reconcile to succeeded!
			finalStatus = "failed"
			errMsg = dispatchErr.Error()
			deliveryID = ""
		} else {
			// Reconcile against tool_deliveries using the reserved preDeliveryID ONLY when
			// an interruption/transport error occurred (not a contract violation) (P1-11).
			var dState string
			if qErr := e.db.Reader().QueryRowContext(finCtx, `SELECT state FROM tool_deliveries WHERE id = ?`, preDeliveryID).Scan(&dState); qErr == nil {
				switch dState {
				case "completed":
					finalStatus = "succeeded"
					deliveryID = preDeliveryID
				case "started", "queued", "steered", "unknown":
					finalStatus = "unknown"
					deliveryID = preDeliveryID
					errMsg = dispatchErr.Error()
				default:
					finalStatus = "failed"
					deliveryID = preDeliveryID
					errMsg = dispatchErr.Error()
				}
			} else {
				finalStatus = "failed"
				errMsg = dispatchErr.Error()
				deliveryID = ""
			}
		}
	}

	revision := sched.Revision + 1
	changed, pausedRev, err := e.finishRun(finCtx, run, finalStatus, finishedStr, deliveryID, errMsg, revision)
	if err != nil {
		return ScheduleRun{}, err
	}
	// P1-3 (R5): Require RowsAffected == 1 on finalization UPDATE so SQLite RAISE(IGNORE) never returns running, nil!
	if !changed {
		return ScheduleRun{}, fmt.Errorf("%w: failed to finalize schedule run %q (rows_affected=0)", ErrConflict, runID)
	}

	e.publishChanged("run_"+finalStatus, sched.ID, revision, runID)
	if pausedRev != 0 {
		e.publishChanged(StatusPaused, sched.ID, pausedRev, runID)
	}
	finalRun, err := e.GetRun(finCtx, runID)
	return finalRun, err
}

// Settle the run and any safety pause atomically. Live dispatches must still
// own the claimed revision; startup recovery has no in-memory claim (zero).
func (e *Engine) finishRun(ctx context.Context, run ScheduleRun, status, finished, deliveryID, message string, claimRevision int) (bool, int, error) {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	tx, err := e.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return false, 0, err
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx, `
		UPDATE schedule_runs SET status = ?, finished_at = ?, delivery_id = ?, error = ?
		WHERE id = ? AND status = 'running'
	`, status, finished, nullStr(deliveryID), nullStr(message), run.ID)
	if err != nil {
		return false, 0, err
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		return false, 0, err
	}

	// Do not pause on transient dispatch failures or reopen completed one-shots.
	var pausedRev int
	if status == "unknown" || status == "failed" {
		err = tx.QueryRowContext(ctx, `
			UPDATE schedules
			SET status = 'paused', next_run_at = NULL, revision = revision + 1, updated_at = ?,
			    trigger_json = json_set(trigger_json, '$.status_reason',
			        CASE WHEN ? = 'unknown' THEN 'unknown_run' ELSE 'lifecycle_blocked' END)
			WHERE id = ? AND status = 'active' AND (? = 0 OR revision = ?)
			  AND (? = 'unknown' OR (target_id <> '' AND (
			    (target_kind = 'session' AND NOT EXISTS (
			      SELECT 1 FROM sessions WHERE id = schedules.target_id AND archived = 0 AND status <> 'closed'
			    )) OR (target_kind IN ('bot', 'pa_bot') AND NOT EXISTS (
			      SELECT 1 FROM pa_bots b JOIN sessions s ON b.session_id = s.id
			      WHERE b.id = schedules.target_id AND b.deleted_at IS NULL AND s.archived = 0 AND s.status <> 'closed'
			    ))
			  )))
			RETURNING revision
		`, finished, status, run.ScheduleID, claimRevision, claimRevision, status).Scan(&pausedRev)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return false, 0, err
		}
	}
	if err := tx.Commit(); err != nil {
		return false, 0, err
	}
	return true, pausedRev, nil
}

// runRestIdempotent deduplicates mutating REST schedule commands via tool_requests
// with non-cancellable checked completion (P1-12, P1-17).
func (e *Engine) runRestIdempotent(ctx context.Context, key, method string, payload any, fn func() (int, any)) (int, any) {
	key = strings.TrimSpace(key)
	if key == "" {
		return fn()
	}
	rawIn, _ := json.Marshal(payload)
	h := sha256.Sum256(append([]byte(method+"\x00"), rawIn...))
	inHash := hex.EncodeToString(h[:])

	e.writeMu.Lock()
	var storedMethod, storedHash, status string
	var resJSON sql.NullString
	err := e.db.Reader().QueryRowContext(ctx, `
		SELECT method, input_hash, status, result_json FROM tool_requests
		WHERE caller_id = ? AND idempotency_key = ?
	`, httpScheduleCallerID, key).Scan(&storedMethod, &storedHash, &status, &resJSON)
	if err == nil {
		e.writeMu.Unlock()
		if storedMethod != method || storedHash != inHash {
			return 409, map[string]string{"error": "idempotency_conflict"}
		}
		if resJSON.Valid {
			var envelope struct {
				Status int             `json:"status"`
				Body   json.RawMessage `json:"body"`
			}
			if uErr := json.Unmarshal([]byte(resJSON.String), &envelope); uErr == nil {
				return envelope.Status, envelope.Body
			}
		}
		return 409, map[string]string{"error": "idempotent_request_in_progress"}
	}
	nowStr := formatFixedUTC(e.nowUTC())
	// P1-2: Tag REST schedule reservations with explicit namespace metadata so sibling MCP
	// startup reconciliation NEVER mistakes live REST schedule reservations for orphaned MCP rows!
	ownerMeta := `{"namespace":"http-schedule-rest"}`
	_, err = e.db.Writer().ExecContext(ctx, `
		INSERT INTO tool_requests (caller_id, idempotency_key, method, input_hash, status, error_json, created_at, updated_at)
		VALUES (?, ?, ?, ?, 'in_progress', ?, ?, ?)
	`, httpScheduleCallerID, key, method, inHash, ownerMeta, nowStr, nowStr)
	e.writeMu.Unlock()
	if err != nil {
		return 409, map[string]string{"error": "idempotency_reservation_failed"}
	}

	httpStatus, body := fn()
	bodyBytes, _ := json.Marshal(body)
	stored, _ := json.Marshal(map[string]any{"status": httpStatus, "body": json.RawMessage(bodyBytes)})
	doneStatus := "succeeded"
	if httpStatus >= 400 {
		doneStatus = "failed"
	}
	// P1-12: Finalize ledger with non-cancellable bounded context and require RowsAffected == 1!
	finCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	e.writeMu.Lock()
	res, uErr := e.db.Writer().ExecContext(finCtx, `
		UPDATE tool_requests SET status = ?, result_json = ?, updated_at = ?
		WHERE caller_id = ? AND idempotency_key = ? AND status = 'in_progress'
	`, doneStatus, string(stored), formatFixedUTC(e.nowUTC()), httpScheduleCallerID, key)
	e.writeMu.Unlock()
	if uErr != nil {
		return 500, map[string]string{"error": "idempotency_finalization_failed"}
	}
	if n, raErr := res.RowsAffected(); raErr != nil || n != 1 {
		return 500, map[string]string{"error": "idempotency_finalization_unknown_outcome"}
	}
	return httpStatus, body
}

func normalizeMisfirePolicy(primary, alt string) string {
	val := strings.TrimSpace(primary)
	if val == "" {
		val = strings.TrimSpace(alt)
	}
	if val == "" {
		return MisfireSkip
	}
	if val == MisfireSkip || val == MisfireRunOnce {
		return val
	}
	return ""
}

func resolveTarget(target *ScheduleTarget, controlSessionID string) (string, string) {
	if target != nil {
		switch target.Kind {
		case "bot":
			return "bot", strings.TrimSpace(target.BotID)
		case "session":
			return "session", strings.TrimSpace(target.SessionID)
		}
	}
	return "session", strings.TrimSpace(controlSessionID)
}

func truncate(s string, maxLen int) string {
	r := []rune(s)
	if len(r) <= maxLen {
		return s
	}
	return string(r[:maxLen])
}

func nullStr(s string) sql.NullString {
	if strings.TrimSpace(s) == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: s, Valid: true}
}

func parseStrictCursor(cursor string) (int, error) {
	trimmed := strings.TrimSpace(cursor)
	if trimmed == "" {
		return 0, nil
	}
	n, err := strconv.Atoi(trimmed)
	if err != nil || n < 0 {
		return 0, fmt.Errorf("%w: invalid cursor %q", ErrInvalidArgument, cursor)
	}
	return n, nil
}

// Keep private metadata in the existing JSON column, never in the wire trigger.
type storedTrigger struct {
	ScheduleTrigger
	CreatedBy    string  `json:"created_by,omitempty"`
	StatusReason *string `json:"status_reason,omitempty"`
}

const scheduleSelectSQL = `
	SELECT id, control_session_id, target_kind, target_id, name, prompt, trigger_json,
		timezone, misfire_policy, status, revision, next_run_at, last_run_at, created_at, updated_at,
		(SELECT value FROM config WHERE key = 'import.legacy_meta.schedule.' || schedules.id)
	FROM schedules
`

const runSelectSQL = `
	SELECT id, schedule_id, status, scheduled_for, started_at, finished_at, delivery_id, error, created_at
	FROM schedule_runs
`

const confirmationSelectSQL = `
	SELECT id, schedule_id, control_session_id, payload_json, status, decision, resolved_at, expires_at, created_at
	FROM schedule_confirmations
`

type rowScanner interface {
	Scan(dest ...any) error
}

func scanSchedule(row rowScanner) (Schedule, error) {
	var s Schedule
	var controlSess, trigJSON, nextRun, lastRun, legacyJSON sql.NullString
	err := row.Scan(
		&s.ID, &controlSess, &s.TargetKind, &s.TargetID, &s.Name, &s.Prompt, &trigJSON,
		&s.Timezone, &s.MisfirePolicy, &s.Status, &s.Revision, &nextRun, &lastRun, &s.CreatedAt, &s.UpdatedAt,
		&legacyJSON,
	)
	if err != nil {
		return Schedule{}, err
	}
	if controlSess.Valid {
		s.ControlSessionID = controlSess.String
	}
	s.Trigger, s.CreatedBy, s.StatusReason = DecodeStoredTrigger(trigJSON.String, legacyJSON.String, s.Status)
	if nextRun.Valid {
		s.NextRunAt = storage.NormalizeTimestamp(nextRun.String)
	}
	if lastRun.Valid {
		s.LastRunAt = storage.NormalizeTimestamp(lastRun.String)
	}
	s.OverlapPolicy = "skip"
	s.CreatedAt = storage.NormalizeTimestamp(s.CreatedAt)
	s.UpdatedAt = storage.NormalizeTimestamp(s.UpdatedAt)
	return s, nil
}

// DecodeStoredTrigger keeps schedule and bot-detail projections consistent.
func DecodeStoredTrigger(raw, legacyJSON, status string) (ScheduleTrigger, string, *string) {
	var stored storedTrigger
	_ = json.Unmarshal([]byte(raw), &stored)
	if legacyJSON != "" {
		var legacy struct {
			ActorID string  `json:"creator_actor_id"`
			Reason  *string `json:"status_reason"`
		}
		if json.Unmarshal([]byte(legacyJSON), &legacy) == nil {
			if stored.CreatedBy == "" {
				stored.CreatedBy = legacy.ActorID
			}
			if stored.StatusReason == nil {
				stored.StatusReason = legacy.Reason
			}
		}
	}
	if stored.CreatedBy == "" {
		stored.CreatedBy = "unknown"
	}
	if status != StatusPaused {
		stored.StatusReason = nil
	} else if stored.StatusReason == nil || *stored.StatusReason == "" {
		// Only explicit pauses existed before metadata was persisted.
		reason := "manual"
		stored.StatusReason = &reason
	}
	return stored.ScheduleTrigger, stored.CreatedBy, stored.StatusReason
}

func scanRun(row rowScanner) (ScheduleRun, error) {
	var r ScheduleRun
	var startedAt, finishedAt, deliveryID, errStr sql.NullString
	err := row.Scan(
		&r.ID, &r.ScheduleID, &r.Status, &r.ScheduledFor, &startedAt, &finishedAt, &deliveryID, &errStr, &r.CreatedAt,
	)
	if err != nil {
		return ScheduleRun{}, err
	}
	if strings.HasPrefix(r.ScheduledFor, manualSlotPrefix) {
		r.TriggerKind = "manual"
		trimmed := strings.TrimPrefix(r.ScheduledFor, manualSlotPrefix)
		if idx := strings.IndexByte(trimmed, '#'); idx >= 0 {
			trimmed = trimmed[:idx]
		}
		r.ScheduledFor = storage.NormalizeTimestamp(trimmed)
	} else {
		r.TriggerKind = "scheduled"
		r.ScheduledFor = storage.NormalizeTimestamp(r.ScheduledFor)
	}
	r.ExecutionMode = "bound_session"
	r.Revision = 1
	r.CreatedAt = storage.NormalizeTimestamp(r.CreatedAt)
	r.UpdatedAt = r.CreatedAt
	if startedAt.Valid {
		r.StartedAt = storage.NormalizeTimestamp(startedAt.String)
	}
	if finishedAt.Valid {
		r.FinishedAt = storage.NormalizeTimestamp(finishedAt.String)
		r.UpdatedAt = r.FinishedAt
	}
	if deliveryID.Valid {
		r.DeliveryID = deliveryID.String
		if deliveryID.String != "" {
			v := deliveryID.String
			r.TurnID = &v
		}
	}
	if errStr.Valid {
		r.Error = errStr.String
		if errStr.String != "" {
			v := errStr.String
			r.ErrorMessage = &v
		}
	}
	return r, nil
}

func scanConfirmation(row rowScanner) (ScheduleConfirmation, error) {
	var c ScheduleConfirmation
	var schedID, controlSess, payloadStr, decision, resolvedAt sql.NullString
	err := row.Scan(
		&c.ID, &schedID, &controlSess, &payloadStr, &c.Status, &decision, &resolvedAt, &c.ExpiresAt, &c.CreatedAt,
	)
	if err != nil {
		return ScheduleConfirmation{}, err
	}
	if schedID.Valid {
		s := schedID.String
		c.ScheduleID = &s
	}
	if controlSess.Valid {
		c.ControlSessionID = controlSess.String
	}
	if payloadStr.Valid {
		c.Payload = json.RawMessage(payloadStr.String)
	}
	if decision.Valid {
		c.Decision = decision.String
	}
	c.UpdatedAt = c.CreatedAt
	if resolvedAt.Valid {
		s := resolvedAt.String
		c.ResolvedAt = &s
		c.UpdatedAt = s
	}
	return c, nil
}
