package mcp

import (
	"context"
	"fmt"
	"maps"
	"slices"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/paprompt"
)

// These are session-local views of the canonical methods. They never become
// new credential grants or change the portable connector schema.
type paAction struct{ action, method string }
type paTool struct {
	name, description string
	routes            []paAction
}

var paTools = []paTool{
	{"im_send", "Send a message. Use root_id for a reply, or top_level for a new topic.", []paAction{{"", "im.messages.send"}}},
	{"im_read", "Read messages newest-first. Pass next_cursor as cursor with the same conversation_id and root_id to read older messages.", []paAction{{"", "im.messages.read"}}},
	{"im_find", "Search messages in conversations accessible to this bot.", []paAction{{"", "im.messages.search"}}},
	{"worker_routes", "List eligible worker routes. Difficulty defaults to standard.", []paAction{{"", "pa.routes"}}},
	{"worker_delegate", "Delegate a concrete task with difficulty, title, spec and reason. Link related work with job_id.", []paAction{{"", "pa.delegate"}}},
	{"worker_status", "Read worker status. Use detail_id with detail mode for evidence.", []paAction{{"", "pa.status"}}},
	{"worker_control", "Control a worker session. Send requires text. Stop ends the active turn. Archive requires archived (true to archive, false to restore).", []paAction{
		{"send", "session.send"}, {"stop", "session.stop"}, {"update", "session.update"}, {"archive", "session.archive"},
	}},
	{"work_manage", "Create with title, record progress with note, finish with summary, or cancel with job_id. Specify job_id for progress or finish when multiple items are open.", []paAction{
		{"create", "pa.work"}, {"progress", "pa.progress"}, {"finish", "pa.finish"}, {"cancel", "pa.job.cancel"},
	}},
	{"owner_ask", "Ask the owner a question with optional choices and related work.", []paAction{{"", "pa.ask"}}},
	{"timer_set", "Set a one-time deadline with due_at and note. Link a job or assignment if relevant.", []paAction{{"", "pa.deadline"}}},
	{"schedule_manage", "Preview with trigger and timezone. Create also needs name and prompt. List accepts filters. Other actions need schedule_id. Update requires expected_revision.", []paAction{
		{"preview", "schedule.preview"}, {"create", "schedule.create"}, {"list", "schedule.list"}, {"get", "schedule.get"}, {"update", "schedule.update"}, {"pause", "schedule.pause"}, {"resume", "schedule.resume"}, {"run_now", "schedule.run_now"}, {"archive", "schedule.archive"},
	}},
	{"memory_list", "List this bot's memory files, optionally under a relative prefix.", []paAction{{"", "pa.memory.list"}}},
	{"memory_read", "Read this bot's memory starting at line 1 by default. Follow next for more.", []paAction{{"", "pa.memory.read"}}},
	{"memory_write", "Write a memory file. Mode defaults to overwrite. Use append to add a note.", []paAction{{"", "pa.memory.write"}}},
	{"memory_claim_record", "Record a structured memory claim, optionally superseding an existing active claim atomically.", []paAction{{"", "pa.memory.claims.record"}}},
	{"memory_claim_search", "Search this bot's structured memory claims via FTS5. Returns only active claims by default.", []paAction{{"", "pa.memory.claims.search"}}},
	{"memory_claim_forget", "Actively forget a memory claim and its entire supersession lineage by claim_id or subject and scope.", []paAction{{"", "pa.memory.claims.forget"}}},
}

func lookupPATool(name string) (paTool, bool) {
	for _, t := range paTools {
		if t.name == name {
			return t, true
		}
	}
	return paTool{}, false
}

// Portable schemas cannot use conditional requirements at the root. Expose
// common required fields and enforce each action's exact schema at dispatch.
func (t paTool) definition(actor Actor) (ToolDefinition, bool) {
	props := map[string]any{}
	var actions []any
	var required []string
	var granted bool
	def := ToolDefinition{
		Name: t.name, Description: t.description, Kind: KindRead,
		Annotations: paToolAnnotations(),
	}
	for _, route := range t.routes {
		if !actor.HasGrant(route.method) {
			continue
		}
		method, ok := LookupTool(route.method)
		if !ok || !regularPAMethod(method) {
			continue
		}
		if route.action != "" {
			actions = append(actions, route.action)
		}
		fields := schemaStrSlice(method.InputSchema["required"])
		if !granted {
			granted = true
			required = slices.Clone(fields)
		} else {
			required = slices.DeleteFunc(required, func(k string) bool { return !slices.Contains(fields, k) })
		}
		maps.Copy(props, method.InputSchema["properties"].(map[string]any))
		if method.Kind == KindWrite {
			def.Kind = KindWrite
			props["idempotency_key"] = map[string]any{"type": "string", "maxLength": 256, "description": paprompt.PAWriteRule}
		}
		def.Annotations.ReadOnlyHint = def.Annotations.ReadOnlyHint && method.Annotations.ReadOnlyHint
		def.Annotations.IdempotentHint = def.Annotations.IdempotentHint && method.Annotations.IdempotentHint
	}
	if !granted {
		return ToolDefinition{}, false
	}
	if len(actions) > 0 {
		props["action"] = map[string]any{"type": "string", "enum": actions, "description": "Operation to perform."}
		required = append(required, "action")
	}
	switch t.name {
	case "worker_routes":
		required = slices.DeleteFunc(required, func(k string) bool { return k == "difficulty" })
	case "memory_read":
		required = slices.DeleteFunc(required, func(k string) bool { return k == "line" })
	case "memory_list":
		props["prefix"] = map[string]any{"type": "string", "maxLength": 1024, "description": "Relative file or directory, for example notes/."}
		props["path"] = map[string]any{"type": "string", "maxLength": 1024, "description": "Alias for prefix. If both are set they must agree."}
	case "schedule_manage":
		if actor.HasGrant("schedule.preview") && actor.HasGrant("schedule.list") {
			props["limit"] = map[string]any{"type": "integer", "minimum": 1, "maximum": 200, "description": "Preview accepts 3-10 (default 5). List accepts 1-200."}
		}
	case "work_manage":
		if actor.HasGrant("pa.progress") || actor.HasGrant("pa.finish") || actor.HasGrant("pa.job.cancel") {
			props["job_id"] = jobIDSchema()
		}
	}
	required = slices.DeleteFunc(required, func(k string) bool { return k == "idempotency_key" })
	def.InputSchema = map[string]any{"type": "object", "properties": props, "additionalProperties": false}
	if len(required) > 0 {
		def.InputSchema["required"] = required
	}
	return def, true
}

func jobIDSchema() map[string]any {
	return map[string]any{"type": "string", "minLength": 1, "description": "Work item ID. Required for cancel. Omit for create."}
}

func (t paTool) target(args map[string]any) (string, error) {
	if t.routes[0].action == "" {
		return t.routes[0].method, nil
	}
	var allowed []string
	for _, route := range t.routes {
		if route.action == args["action"] {
			return route.method, nil
		}
		allowed = append(allowed, route.action)
	}
	return "", fmt.Errorf("%s requires action from %s", t.name, strings.Join(allowed, ", "))
}

func (d *Dispatcher) callTypedPA(ctx context.Context, actor Actor, reqID string, t paTool, args map[string]any) (string, ToolResult) {
	method, err := t.target(args)
	if err != nil {
		return "", errResult(reqID, ErrCodeInvalidArgument, err.Error())
	}
	if !actor.HasGrant(method) {
		return method, errResult(reqID, ErrCodePermissionDenied, "PA method is not granted")
	}
	params := make(map[string]any, len(args))
	maps.Copy(params, args)
	if t.routes[0].action != "" {
		delete(params, "action")
	}
	envelope := map[string]any{"method": method, "params": params}
	if key, ok := params["idempotency_key"]; ok {
		def, _ := LookupTool(method)
		if def.Kind != KindWrite {
			return method, errResult(reqID, ErrCodeInvalidArgument, "omit idempotency_key for reads")
		}
		if _, valid := key.(string); !valid {
			return method, errResult(reqID, ErrCodeInvalidArgument, "idempotency_key must be a string")
		}
		envelope["idempotency_key"] = key
		delete(params, "idempotency_key")
	}
	res := d.dispatchPACall(ctx, actor, reqID, method, envelope)
	if res.OK && t.name == "im_read" {
		// Both IM drivers compute the older-page cursor before returning a
		// chronological page. Keep that cursor and any separate thread root.
		if page, ok := res.Data.(im.BotChannelHistoryResponse); ok {
			page.Messages = slices.Clone(page.Messages)
			slices.Reverse(page.Messages)
			res.Data = page
		}
	}
	return method, res
}

// Only the supervisor action takes job_id. The canonical worker contract
// must continue to infer the assignment from the authenticated session.
func workProgressDefinition(def ToolDefinition) ToolDefinition {
	def.InputSchema = maps.Clone(def.InputSchema)
	props := maps.Clone(def.InputSchema["properties"].(map[string]any))
	props["job_id"] = jobIDSchema()
	def.InputSchema["properties"] = props
	def.Signature = "work_manage {action=progress, note*, job_id}"
	return def
}
