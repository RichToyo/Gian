package pa

import "context"

// Use the same revision clock as ordinary IM changes. The web store refreshes
// the directory, task list and open message pages independently.
func (e *Engine) notifyChat(ctx context.Context, botID string, o TurnOrigin, turn string, attention bool) {
	bridge, ok := e.UnifiedIMBridge().(interface{ NotifyOwnerChange(string, string) })
	if !ok {
		return
	}
	room, _, err := e.chatLocation(ctx, e.ownerRooms(ctx), botID, o, turn)
	if err != nil || room.ID == "" {
		return
	}
	if attention {
		bridge.NotifyOwnerChange("pa_attention", room.ID)
	}
	bridge.NotifyOwnerChange("pa_tasks", room.ID)
	if attention {
		bridge.NotifyOwnerChange("message", room.ID)
	}
}

func (e *Engine) taskChanged(ctx context.Context, botID, key string) {
	if e.UnifiedIMBridge() == nil {
		return
	}
	if o, ok, err := e.loadStoredOrigin(ctx, key); err == nil && ok {
		e.notifyChat(ctx, botID, o, "", false)
	}
}

func (e *Engine) askChanged(ctx context.Context, botID, id string) {
	if e.UnifiedIMBridge() == nil {
		return
	}
	if o, err := askOrigin(ctx, e.db.Reader(), botID, id); err == nil {
		e.notifyChat(ctx, botID, o, "", true)
	}
}

// ApprovalChanged also runs for a delayed handoff to the owner's inbox and
// for terminal updates (where the pending card is no longer queryable).
func (e *Engine) ApprovalChanged(ctx context.Context, sid, id string) {
	var botID, assignment, turn string
	err := e.db.Reader().QueryRowContext(ctx, `SELECT b.id,COALESCE(a.id,''),COALESCE(i.turn_id,'')
 FROM proxy_interactions i LEFT JOIN pa_assignments a ON a.session_id=i.session_id
 LEFT JOIN tool_deliveries d ON d.id=a.delivery_id
 JOIN pa_bots b ON b.session_id=i.session_id OR b.id=a.bot_id
 WHERE i.session_id=? AND i.id=? AND b.deleted_at IS NULL AND
 (b.session_id=i.session_id OR EXISTS(SELECT 1 FROM inbox_items WHERE id='approval:'||i.id))
 ORDER BY d.turn_id=i.turn_id DESC,a.rowid DESC LIMIT 1`, sid, id).Scan(&botID, &assignment, &turn)
	if err != nil {
		return
	}
	e.publishChanged(botID)
	if assignment != "" {
		if o, ok, err := e.loadStoredOrigin(ctx, paAssignOriginPrefix+assignment); err == nil && ok {
			e.notifyChat(ctx, botID, o, "", true)
		}
	} else {
		e.notifyChat(ctx, botID, TurnOrigin{Scope: SearchScopeDM}, turn, true)
	}
}
