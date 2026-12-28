package pa

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"slices"
)

type OwnerRoom struct {
	ID, Epoch, Title string
	DM               bool
	Generation       int
	BotIDs           []string
}

func directoryRooms(items []map[string]any) []OwnerRoom {
	var rooms []OwnerRoom
	for _, item := range items {
		id, _ := item["channelId"].(string)
		epoch, _ := item["epoch"].(string)
		title, _ := item["title"].(string)
		room := OwnerRoom{ID: id, Epoch: epoch, Title: title, DM: item["kind"] == "dm"}
		members, _ := item["members"].([]map[string]any)
		for _, m := range members {
			if bid, ok := m["id"].(string); ok && m["kind"] == "bot" && m["remote"] == nil {
				room.BotIDs = append(room.BotIDs, bid)
			}
		}
		rooms = append(rooms, room)
	}
	return rooms
}

func (e *Engine) ownerRooms(ctx context.Context) []OwnerRoom {
	var rooms []OwnerRoom
	b := e.UnifiedIMBridge()
	if source, ok := b.(interface {
		OwnerRooms(context.Context) []OwnerRoom
	}); ok {
		rooms = source.OwnerRooms(ctx)
	} else if b != nil {
		items, _ := b.ListDirectoryItems(ctx, 100)
		rooms = directoryRooms(items)
	} else {
		bots, _ := e.ListBots(ctx)
		for _, bot := range bots {
			rooms = append(rooms, OwnerRoom{ID: "dm:" + bot.ID, Epoch: bot.ID, Title: bot.Name, DM: true, BotIDs: []string{bot.ID}})
		}
	}
	for _, ch := range e.listLocalGroupChannels(ctx) {
		rooms = append(rooms, OwnerRoom{ID: ch.ChannelID, Epoch: ch.Epoch, Title: ch.Title, Generation: ch.Generation, BotIDs: ch.BotIDs})
	}
	return rooms
}

type chatOrigin struct {
	ChannelID            string `json:"channelId"`
	Epoch                string `json:"epoch"`
	RootID               string `json:"rootId"`
	TriggerID            string `json:"triggerId"`
	BotID                string `json:"botId"`
	MembershipGeneration int    `json:"membershipGeneration"`
	DispatchID           string `json:"dispatchId"`
}

// Resolve the original dispatch, never the bot's current turn. DM turn
// credentials deliberately contain no channel identifiers.
func (e *Engine) chatLocation(ctx context.Context, rooms []OwnerRoom, botID string, o TurnOrigin, ownTurn string) (OwnerRoom, *chatOrigin, error) {
	var trigger, dispatch, channel, root, cfg string
	if turn := cmp.Or(ownTurn, o.TurnID); turn != "" {
		err := e.db.Reader().QueryRowContext(ctx, `
   SELECT COALESCE(NULLIF(t.trigger_msg_id,''),w.message_id,''),COALESCE(d.id,t.id),
   COALESCE(w.conversation_id,''),COALESCE(w.root_id,''),COALESCE(t.config_json,'')
   FROM turns t JOIN pa_bots b ON b.id=? AND b.session_id=t.session_id
   LEFT JOIN tool_deliveries d ON d.turn_id=t.id AND d.session_id=t.session_id
   LEFT JOIN im_wakes w ON w.delivery_id=d.id AND w.bot_id=b.id
   WHERE t.id=? ORDER BY w.message_id=t.trigger_msg_id DESC,d.rowid LIMIT 1`, botID, turn).Scan(&trigger, &dispatch, &channel, &root, &cfg)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return OwnerRoom{}, nil, err
		}
		if ownTurn != "" {
			if orig, ok, err := ExtractTurnOriginFromConfigStrict(cfg); err != nil {
				return OwnerRoom{}, nil, err
			} else if ok {
				o = *orig
			}
		}
	}
	for _, room := range rooms {
		if !slices.Contains(room.BotIDs, botID) || (channel != "" && channel != room.ID) {
			continue
		}
		if o.Scope == SearchScopeChannel {
			if room.DM || room.ID != o.ChannelID || (o.Epoch != "" && o.Epoch != room.Epoch) || (room.Generation != 0 && room.Generation != o.MembershipGeneration) {
				continue
			}
		} else if !room.DM {
			continue
		}
		if trigger == "" || dispatch == "" {
			return room, nil, nil
		}
		return room, &chatOrigin{room.ID, room.Epoch, cmp.Or(root, o.RootID, trigger), trigger, botID, o.MembershipGeneration, dispatch}, nil
	}
	return OwnerRoom{}, nil, nil
}

func (e *Engine) cards(ctx context.Context, rooms []OwnerRoom, botID string) ([]decisionEntry, error) {
	pending, err := e.pendingDecisions(ctx, botID)
	if err != nil {
		return nil, err
	}
	return e.bindCards(ctx, rooms, pending)
}

func (e *Engine) conversationEntries(ctx context.Context) ([]decisionEntry, error) {
	entries, err := e.loadDecisions(ctx, "", true)
	if err != nil || len(entries) == 0 {
		return nil, err
	}
	return e.bindCards(ctx, e.ownerRooms(ctx), entries)
}

func (e *Engine) bindCards(ctx context.Context, rooms []OwnerRoom, entries []decisionEntry) ([]decisionEntry, error) {
	var cards []decisionEntry
	for _, p := range entries {
		own := ""
		if p.Kind == "approval" && p.assignmentID == "" {
			own = p.turnID
		}
		room, o, err := e.chatLocation(ctx, rooms, p.botID, p.origin, own)
		if err != nil {
			return nil, err
		}
		if room.ID == "" {
			continue
		}
		id := p.card.OccurrenceID
		root := cmp.Or(p.origin.RootID, id)
		if o != nil {
			root = o.RootID
		}
		p.room = room
		p.card.Target = entryTarget{"channel_entry", room.ID, room.Epoch, root, id}
		cards = append(cards, p)
	}
	return cards, nil
}

// The Web jumps to the first waiting conversation or task in Host order.
// Reorder just those slots, using each row's oldest card once.
func orderWaiting[T any](items []T, key func(T) string, orderedIDs []string) {
	if len(orderedIDs) < 2 {
		return
	}
	index := make(map[string]int, len(items))
	for i, item := range items {
		index[key(item)] = i
	}
	var slots []int
	var waiting []T
	for _, id := range orderedIDs {
		if i, ok := index[id]; ok {
			slots = append(slots, i)
			waiting = append(waiting, items[i])
			delete(index, id)
		}
	}
	slices.Sort(slots)
	for i, pos := range slots {
		items[pos] = waiting[i]
	}
}

func (e *Engine) applyAttention(ctx context.Context, items []map[string]any) error {
	rooms := directoryRooms(items)
	cards, err := e.cards(ctx, rooms, "")
	if err != nil {
		return err
	}
	counts := map[string]int{}
	var waiting []string
	for _, p := range cards {
		id := p.card.Target.ChannelID
		if counts[id] == 0 {
			waiting = append(waiting, id)
		}
		counts[id]++
	}
	for i, room := range rooms {
		items[i]["needsYou"] = counts[room.ID]
	}
	orderWaiting(items, func(row map[string]any) string { return row["channelId"].(string) }, waiting)
	return nil
}

type chatWorker struct {
	AssignmentID   string      `json:"assignmentId"`
	SessionID      string      `json:"sessionId"`
	BotID          string      `json:"botId"`
	Origin         *chatOrigin `json:"origin"`
	DetailID       string      `json:"detailId"`
	Title          string      `json:"title"`
	Status         string      `json:"status"`
	ReadOnly       bool        `json:"readOnly"`
	LatestProgress *string     `json:"latestProgress"`
	ProgressAt     *int64      `json:"progressAt"`
}

type taskDecision struct {
	OccurrenceID  string           `json:"occurrenceId"`
	SessionID     string           `json:"sessionId"`
	InteractionID string           `json:"interactionId"`
	Response      questionResponse `json:"response"`
}

type TaskProjection struct {
	TaskID          string         `json:"taskId"`
	Title           string         `json:"title"`
	Status          string         `json:"status"`
	Origin          *chatOrigin    `json:"origin"`
	Workers         []chatWorker   `json:"workers"`
	Decision        *taskDecision  `json:"decision"`
	OwnerDecision   *ownerDecision `json:"ownerDecision,omitempty"`
	OwnerResolution *string        `json:"ownerResolution"`
}

// Activity retains its legacy job aggregates; only the two chat routes use
// this public projection. They share the same cards as history and thread.
func (e *Engine) chatTasks(ctx context.Context, botID string, jobs []Job, start, end int) ([]TaskProjection, error) {
	result := make([]TaskProjection, 0, end-start)
	if start == end {
		return result, nil
	}
	rooms := e.ownerRooms(ctx)
	cards, err := e.cards(ctx, rooms, botID)
	if err != nil {
		return nil, err
	}
	var waiting []string
	first := make(map[string]*decisionEntry)
	for i := range cards {
		id := cards[i].jobID
		if id != "" && first[id] == nil {
			first[id] = &cards[i]
			waiting = append(waiting, id)
		}
	}
	orderWaiting(jobs, func(job Job) string { return job.ID }, waiting)
	for _, job := range jobs[start:end] {
		assignments, err := e.listAssignments(ctx, botID, job.ID)
		if err != nil {
			return nil, err
		}
		task := TaskProjection{TaskID: job.ID, Title: wireText(cmp.Or(job.Title, job.ID), 512), Status: job.Status, Workers: []chatWorker{}}
		location := func(key string) (*chatOrigin, error) {
			origin, ok, err := e.loadStoredOrigin(ctx, key)
			if err != nil || !ok {
				return nil, err
			}
			room, o, err := e.chatLocation(ctx, rooms, botID, origin, "")
			if origin.Scope == SearchScopeChannel && room.ID == "" {
				task.OwnerResolution = optStrValue("cancel_or_reassign")
			}
			return o, err
		}
		task.Origin, err = location(paJobOriginPrefix + job.ID)
		if err != nil {
			return nil, err
		}
		for _, a := range assignments {
			w := chatWorker{AssignmentID: a.ID, DetailID: a.ID, SessionID: a.SessionID, BotID: botID, Title: wireText(cmp.Or(a.Title, a.ID), 512), Status: a.Status, ReadOnly: true}
			w.Origin, err = location(paAssignOriginPrefix + a.ID)
			if err != nil {
				return nil, err
			}
			if task.Origin == nil {
				task.Origin = w.Origin
			}
			if task.OwnerResolution == nil {
				var note, created string
				err = e.db.Reader().QueryRowContext(ctx, `SELECT COALESCE(json_extract(payload_json,'$.note'),''),created_at FROM pa_events
    WHERE bot_id=? AND assignment_id=? AND kind='worker.progress' ORDER BY created_at DESC,rowid DESC LIMIT 1`, botID, a.ID).Scan(&note, &created)
				if err != nil && !errors.Is(err, sql.ErrNoRows) {
					return nil, err
				}
				if note != "" {
					ms := parseTimestampMs(created)
					w.LatestProgress = optStrValue(wireText(note, 262144))
					w.ProgressAt = &ms
				}
			}
			task.Workers = append(task.Workers, w)
		}
		// Both fields describe the same occurrence, never a later approval
		// alongside an earlier ask.
		if p := first[job.ID]; p != nil {
			task.OwnerDecision = &p.card
			if p.Kind == "approval" {
				task.Decision = &taskDecision{p.card.OccurrenceID, *p.SessionID, p.ID, p.card.Response}
			}
		}
		result = append(result, task)
	}
	return result, nil
}
