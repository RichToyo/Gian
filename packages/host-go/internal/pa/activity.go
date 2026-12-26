package pa

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
)

const (
	scheduleDeadlineMetaPrefix = "schedule.deadline."
	doneHistoryWindow          = 7 * 24 * time.Hour
	doneHistoryMaxItems        = 10
)

func parseTimestampMs(raw string) int64 {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return 0
	}
	layouts := []string{
		time.RFC3339Nano,
		time.RFC3339,
		"2006-01-02 15:04:05.999999999",
		"2006-01-02 15:04:05",
	}
	for _, layout := range layouts {
		if t, err := time.Parse(layout, raw); err == nil {
			return t.UTC().UnixMilli()
		}
	}
	return 0
}

func optStrValue(s string) *string {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil
	}
	return &s
}

func optMsValue(raw string) *int64 {
	ms := parseTimestampMs(raw)
	if ms == 0 {
		return nil
	}
	return &ms
}

func (e *Engine) listBotWorkItems(ctx context.Context, bot Bot) []BotWorkItem {
	jobs, err := e.listJobs(ctx, bot.ID, "")
	if err != nil || len(jobs) == 0 {
		return []BotWorkItem{}
	}
	sessPtr := optStrValue(bot.SessionID)
	out := make([]BotWorkItem, 0, len(jobs))
	for _, j := range jobs {
		status := j.Status
		if status == "completed" {
			status = "done"
		}
		out = append(out, BotWorkItem{
			ID:        j.ID,
			BotID:     j.BotID,
			Title:     j.Title,
			Goal:      j.Goal,
			Status:    status,
			Outcome:   j.Outcome,
			Summary:   j.Summary,
			SessionID: sessPtr,
			CreatedAt: parseTimestampMs(j.CreatedAt),
			UpdatedAt: parseTimestampMs(j.UpdatedAt),
		})
	}
	return out
}

func (e *Engine) listBotFollowups(ctx context.Context, bot Bot) []BotFollowup {
	if e == nil || e.db == nil {
		return []BotFollowup{}
	}

	// Build note and assignment metadata from deadline.scheduled events when available.
	type deadlineMeta struct {
		note         string
		assignmentID string
		dueAt        string
	}
	metaByID := map[string]deadlineMeta{}
	if evRows, err := e.db.Reader().QueryContext(ctx, `
		SELECT COALESCE(assignment_id, ''), payload_json
		FROM pa_events
		WHERE bot_id = ? AND kind = 'deadline.scheduled'
		ORDER BY created_at DESC
	`, bot.ID); err == nil {
		for evRows.Next() {
			var assignID, payloadStr string
			if evRows.Scan(&assignID, &payloadStr) != nil {
				continue
			}
			var p map[string]any
			if json.Unmarshal([]byte(payloadStr), &p) != nil {
				continue
			}
			tid, _ := p["timer_id"].(string)
			if tid == "" {
				continue
			}
			if _, exists := metaByID[tid]; exists {
				continue
			}
			note, _ := p["note"].(string)
			dueAt, _ := p["due_at"].(string)
			metaByID[tid] = deadlineMeta{
				note:         strings.TrimSpace(note),
				assignmentID: strings.TrimSpace(assignID),
				dueAt:        strings.TrimSpace(dueAt),
			}
		}
		_ = evRows.Close()
	}

	rows, err := e.db.Reader().QueryContext(ctx, `
		SELECT s.id, s.name, s.trigger_json, s.status, COALESCE(s.next_run_at, '')
		FROM schedules s
		INNER JOIN config c
			ON c.key = ? || s.id AND c.value = 'true'
		WHERE ((s.target_kind IN ('bot', 'pa_bot') AND s.target_id = ?)
			OR (? <> '' AND s.control_session_id = ?))
		  AND s.status = 'active'
		ORDER BY COALESCE(s.next_run_at, s.created_at) ASC
	`, scheduleDeadlineMetaPrefix, bot.ID, bot.SessionID, bot.SessionID)
	if err != nil {
		return []BotFollowup{}
	}
	defer rows.Close()

	out := []BotFollowup{}
	for rows.Next() {
		var id, name, trigJSON, status, nextRun string
		if rows.Scan(&id, &name, &trigJSON, &status, &nextRun) != nil {
			continue
		}
		meta := metaByID[id]
		note := meta.note
		if note == "" {
			note = strings.TrimSpace(strings.TrimPrefix(name, "Deadline:"))
			if note == "" {
				note = name
			}
		}
		dueAtStr := meta.dueAt
		if dueAtStr == "" {
			var trig struct {
				At string `json:"at"`
			}
			if json.Unmarshal([]byte(trigJSON), &trig) == nil && strings.TrimSpace(trig.At) != "" {
				dueAtStr = trig.At
			}
		}
		if dueAtStr == "" {
			dueAtStr = nextRun
		}
		timerStatus := "scheduled"
		switch status {
		case "completed":
			timerStatus = "fired"
		case "archived":
			timerStatus = "cancelled"
		}
		out = append(out, BotFollowup{
			ID:           id,
			Key:          id,
			DueAt:        parseTimestampMs(dueAtStr),
			Note:         note,
			AssignmentID: optStrValue(meta.assignmentID),
			Status:       timerStatus,
		})
	}
	return out
}

func (e *Engine) listBotAutomations(ctx context.Context, bot Bot) []BotAutomation {
	if e == nil || e.db == nil {
		return []BotAutomation{}
	}
	rows, err := e.db.Reader().QueryContext(ctx, `
		SELECT s.id, COALESCE(s.control_session_id, ''), s.target_kind, s.target_id,
		       s.name, s.prompt, s.trigger_json, s.timezone, s.misfire_policy,
		       s.status, s.revision, COALESCE(s.next_run_at, ''), COALESCE(s.last_run_at, ''),
		       s.created_at, s.updated_at,
		       (SELECT value FROM config WHERE key = 'import.legacy_meta.schedule.' || s.id)
		FROM schedules s
		LEFT JOIN config c
			ON c.key = ? || s.id AND c.value = 'true'
		WHERE c.key IS NULL
		  AND s.status <> 'archived'
		  AND ((s.target_kind IN ('bot', 'pa_bot') AND s.target_id = ?)
			OR (? <> '' AND s.control_session_id = ?))
		ORDER BY s.created_at DESC
	`, scheduleDeadlineMetaPrefix, bot.ID, bot.SessionID, bot.SessionID)
	if err != nil {
		return []BotAutomation{}
	}
	defer rows.Close()

	out := []BotAutomation{}
	for rows.Next() {
		var item BotAutomation
		var trigStr string
		var legacy sql.NullString
		if rows.Scan(
			&item.ID, &item.ControlSessionID, &item.TargetKind, &item.TargetID,
			&item.Name, &item.Prompt, &trigStr, &item.Timezone, &item.MisfirePolicy,
			&item.Status, &item.Revision, &item.NextRunAt, &item.LastRunAt,
			&item.CreatedAt, &item.UpdatedAt, &legacy,
		) != nil {
			continue
		}
		trigger, creator, reason := schedule.DecodeStoredTrigger(trigStr, legacy.String, item.Status)
		item.Trigger, _ = json.Marshal(trigger)
		item.CreatedBy, item.StatusReason = creator, reason
		item.OverlapPolicy = "skip"
		out = append(out, item)
	}
	return out
}

func (e *Engine) listBotPendingInteractions(ctx context.Context, bot Bot, workers []Assignment) []map[string]any {
	if e == nil || e.db == nil {
		return []map[string]any{}
	}
	sessIDs := make([]string, 0, len(workers)+1)
	seenSess := map[string]bool{}
	if bot.SessionID != "" {
		sessIDs = append(sessIDs, bot.SessionID)
		seenSess[bot.SessionID] = true
	}
	for _, w := range workers {
		if w.SessionID != "" && !seenSess[w.SessionID] {
			sessIDs = append(sessIDs, w.SessionID)
			seenSess[w.SessionID] = true
		}
	}
	if len(sessIDs) == 0 {
		return []map[string]any{}
	}
	placeholders := strings.TrimRight(strings.Repeat("?,", len(sessIDs)), ",")
	args := make([]any, 0, len(sessIDs))
	for _, id := range sessIDs {
		args = append(args, id)
	}
	rows, err := e.db.Reader().QueryContext(ctx, fmt.Sprintf(`
		SELECT id, session_id, COALESCE(turn_id, ''), category, description,
		       COALESCE(subject_json, ''), COALESCE(native_options_json, ''), created_at
		FROM proxy_interactions
		WHERE session_id IN (%s) AND status = 'pending'
		ORDER BY created_at ASC
	`, placeholders), args...)
	if err != nil {
		return []map[string]any{}
	}
	defer rows.Close()

	out := []map[string]any{}
	for rows.Next() {
		var id, sessID, turnID, category, desc, subjJSON, optsJSON, createdAt string
		if rows.Scan(&id, &sessID, &turnID, &category, &desc, &subjJSON, &optsJSON, &createdAt) != nil {
			continue
		}
		rec := map[string]any{
			"id":          id,
			"sessionId":   sessID,
			"turnId":      turnID,
			"category":    category,
			"description": desc,
			"createdAt":   parseTimestampMs(createdAt),
		}
		if subjJSON != "" {
			rec["subject"] = subjJSON
		}
		if optsJSON != "" {
			var opts []any
			if json.Unmarshal([]byte(optsJSON), &opts) == nil {
				rec["nativeOptions"] = opts
			}
		}
		out = append(out, rec)
	}
	return out
}

func formatWatchTriggerDetail(raw json.RawMessage) string {
	var trig struct {
		Kind       string `json:"kind"`
		Expression string `json:"expression"`
		EveryMs    int64  `json:"every_ms"`
		At         string `json:"at"`
	}
	if json.Unmarshal(raw, &trig) != nil {
		return ""
	}
	switch trig.Kind {
	case "cron":
		return strings.TrimSpace(trig.Expression)
	case "interval":
		if trig.EveryMs > 0 {
			mins := trig.EveryMs / 60000
			if mins >= 60 && mins%60 == 0 {
				return fmt.Sprintf("Every %dh", mins/60)
			}
			return fmt.Sprintf("Every %dm", mins)
		}
	case "once":
		return strings.TrimSpace(trig.At)
	}
	return ""
}

// GetBotActivityView builds the canonical @gian/shared PaBotActivityView payload
// consumed by BotPane (Now, Upcoming, History) while preserving non-conflicting
// legacy fields (tasks, events, nextCursor).
func (e *Engine) GetBotActivityView(ctx context.Context, botID, cursor string, limit int) (BotActivityView, error) {
	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return BotActivityView{}, err
	}
	if limit <= 0 {
		limit = defaultPageSize
	}
	if limit > maxPageSize {
		limit = maxPageSize
	}

	tasks, _, err := e.ListTaskProjections(ctx, botID, "", maxPageSize)
	if err != nil {
		return BotActivityView{}, err
	}
	events, nextCursor, err := e.ListEvents(ctx, botID, cursor, limit)
	if err != nil {
		return BotActivityView{}, err
	}
	asks, err := e.listAsks(ctx, botID, "")
	if err != nil {
		return BotActivityView{}, err
	}
	assignments, err := e.listAssignments(ctx, botID, "")
	if err != nil {
		return BotActivityView{}, err
	}

	jobTitleByID := make(map[string]string, len(tasks))
	for _, tp := range tasks {
		jobTitleByID[tp.Job.ID] = tp.Job.Title
	}

	// 1. NeedsYou: pending pa.ask items + pending approvals on the bot's own session, and those
	// of its Workers that the bot could not take and the owner was given instead.
	needsYou := []BotNeedsYouItem{}
	linkedInteractions := map[string]bool{}
	for _, a := range asks {
		if a.Status != "pending" && a.Status != "open" {
			continue
		}
		opts := a.Options
		if opts == nil {
			opts = []string{}
		}
		detail := ""
		if a.JobID != "" {
			detail = jobTitleByID[a.JobID]
		}
		if a.InteractionID != "" {
			linkedInteractions[a.InteractionID] = true
		}
		needsYou = append(needsYou, BotNeedsYouItem{
			Kind:          "ask",
			ID:            a.ID,
			Title:         a.Question,
			Detail:        detail,
			Options:       opts,
			At:            parseTimestampMs(a.CreatedAt),
			TaskID:        optStrValue(a.JobID),
			SessionID:     optStrValue(a.SessionID),
			InteractionID: optStrValue(a.InteractionID),
		})
	}

	if bot.SessionID != "" {
		if rows, qErr := e.db.Reader().QueryContext(ctx, `
			SELECT i.id, i.session_id, i.category, i.description, i.created_at, COALESCE((
				SELECT title FROM pa_assignments WHERE session_id = i.session_id AND bot_id = ?2 ORDER BY rowid DESC LIMIT 1
			), '')
			FROM proxy_interactions i
			WHERE i.status = 'pending' AND (i.session_id = ?1 OR (
				i.session_id IN (SELECT session_id FROM pa_assignments WHERE bot_id = ?2)
				AND EXISTS (SELECT 1 FROM inbox_items WHERE id = 'approval:' || i.id AND status = 'pending')
			))
			ORDER BY i.created_at ASC
		`, bot.SessionID, bot.ID); qErr == nil {
			for rows.Next() {
				var iid, sessID, cat, desc, createdAt, workerTitle string
				if rows.Scan(&iid, &sessID, &cat, &desc, &createdAt, &workerTitle) != nil {
					continue
				}
				if sessID != bot.SessionID {
					cat = "Worker: " + workerTitle
				}
				if linkedInteractions[iid] {
					continue
				}
				title := strings.TrimSpace(desc)
				if title == "" {
					title = "Approval required"
				}
				interID := iid
				needsYou = append(needsYou, BotNeedsYouItem{
					Kind:          "approval",
					ID:            iid,
					Title:         title,
					Detail:        cat,
					Options:       []string{},
					At:            parseTimestampMs(createdAt),
					TaskID:        nil,
					SessionID:     &sessID,
					InteractionID: &interID,
				})
			}
			_ = rows.Close()
		}
	}

	// 2. Working & Done task summaries from pa_jobs projections.
	now := e.clock().UTC()
	cutoffMs := now.Add(-doneHistoryWindow).UnixMilli()
	working := []BotTaskSummary{}
	done := []BotTaskSummary{}

	for _, tp := range tasks {
		j := tp.Job
		startedMs := parseTimestampMs(j.CreatedAt)
		updatedMs := parseTimestampMs(j.UpdatedAt)
		if updatedMs == 0 {
			updatedMs = startedMs
		}

		activeWorkers := 0
		for _, a := range tp.Assignments {
			if a.working() {
				activeWorkers++
			}
		}
		openAsks := 0
		for _, a := range tp.Asks {
			if a.Status == "pending" || a.Status == "open" {
				openAsks++
			}
		}

		summary := BotTaskSummary{
			ID:        j.ID,
			BotID:     j.BotID,
			Title:     j.Title,
			Goal:      j.Goal,
			StartedAt: startedMs,
			UpdatedAt: updatedMs,
			StartedBy: "owner",
			Workers: BotTaskWorkersCount{
				Active: activeWorkers,
				Total:  len(tp.Assignments),
			},
			OpenAsks: openAsks,
		}

		switch j.Status {
		case "done", "completed", "failed", "cancelled":
			state := "done"
			if j.Status == "failed" || j.Outcome == "failed" {
				state = "failed"
			} else if j.Status == "cancelled" || j.Outcome == "cancelled" {
				state = "cancelled"
			}
			finMs := updatedMs
			summary.State = state
			summary.FinishedAt = &finMs
			if j.Summary != "" || state != "" {
				summary.Outcome = &BotTaskOutcome{
					Summary: j.Summary,
					Artifacts: BotTaskArtifacts{
						FilesChanged: nil,
						Checks:       []any{},
						Links:        []any{},
					},
				}
			}
			if finMs >= cutoffMs || finMs == 0 {
				done = append(done, summary)
			}
		default:
			state := "working"
			if openAsks > 0 {
				state = "needs_you"
			} else if j.Status == "waiting" {
				state = "waiting"
			}
			summary.State = state
			working = append(working, summary)
		}
	}

	sort.SliceStable(working, func(i, j int) bool {
		return working[i].UpdatedAt > working[j].UpdatedAt
	})
	sort.SliceStable(done, func(i, j int) bool {
		ai := done[i].UpdatedAt
		if done[i].FinishedAt != nil {
			ai = *done[i].FinishedAt
		}
		aj := done[j].UpdatedAt
		if done[j].FinishedAt != nil {
			aj = *done[j].FinishedAt
		}
		return ai > aj
	})
	if len(done) > doneHistoryMaxItems {
		done = done[:doneHistoryMaxItems]
	}

	// 3. Watching: non-deadline active/paused automations + active connectors.
	watching := []BotWatchItem{}
	for _, auto := range e.listBotAutomations(ctx, bot) {
		if auto.Status != "active" && auto.Status != "paused" {
			continue
		}
		watching = append(watching, BotWatchItem{
			Kind:        "automation",
			ID:          auto.ID,
			Title:       auto.Name,
			Detail:      formatWatchTriggerDetail(auto.Trigger),
			Status:      auto.Status,
			LastFiredAt: optMsValue(auto.LastRunAt),
			NextRunAt:   optMsValue(auto.NextRunAt),
		})
	}
	if cRows, cErr := e.db.Reader().QueryContext(ctx, `
		SELECT c.id, c.name, c.wake,
		       COALESCE((SELECT MAX(a.created_at) FROM pa_connector_audit a WHERE a.connector_id = c.id), '')
		FROM pa_connectors c
		WHERE c.bot_id = ? AND c.revoked_at IS NULL
		ORDER BY c.created_at ASC
	`, bot.ID); cErr == nil {
		for cRows.Next() {
			var cid, cname, lastEv string
			var wake int
			if cRows.Scan(&cid, &cname, &wake, &lastEv) != nil {
				continue
			}
			detail := "Records facts"
			if wake != 0 {
				detail = "Wakes the bot"
			}
			watching = append(watching, BotWatchItem{
				Kind:        "connector",
				ID:          cid,
				Title:       cname,
				Detail:      detail,
				Status:      "active",
				LastFiredAt: optMsValue(lastEv),
				NextRunAt:   nil,
			})
		}
		_ = cRows.Close()
	}

	// 4. Activity status.
	hasActiveWorker := false
	for _, a := range assignments {
		if a.working() {
			hasActiveWorker = true
			break
		}
	}
	botRunning := false
	if bot.SessionID != "" {
		var sessStatus sql.NullString
		if e.db.Reader().QueryRowContext(ctx, `SELECT status FROM sessions WHERE id = ?`, bot.SessionID).Scan(&sessStatus) == nil && sessStatus.String == "running" {
			botRunning = true
		}
	}
	activityState := "idle"
	switch {
	case bot.Paused:
		activityState = "paused"
	case len(needsYou) > 0:
		activityState = "needs_you"
	case len(working) > 0 || hasActiveWorker || botRunning:
		activityState = "working"
	}

	// 5. Latest memory modification timestamp.
	var memoryUpdatedAt *int64
	if entries, mErr := e.ListBotMemory(ctx, botID); mErr == nil {
		var latest int64
		for _, ent := range entries {
			if ent.ModifiedAt > latest {
				latest = ent.ModifiedAt
			}
		}
		if latest > 0 {
			memoryUpdatedAt = &latest
		}
	}

	var nc any
	if nextCursor != "" {
		nc = nextCursor
	}
	return BotActivityView{
		BotID:    botID,
		Activity: activityState,
		Counts: BotActivityCounts{
			Working:  len(working),
			NeedsYou: len(needsYou),
			Watching: len(watching),
		},
		NeedsYou:        needsYou,
		Working:         working,
		Watching:        watching,
		Done:            done,
		MemoryUpdatedAt: memoryUpdatedAt,
		Context:         nil,
		Tasks:           tasks,
		Events:          events,
		NextCursor:      nc,
	}, nil
}
