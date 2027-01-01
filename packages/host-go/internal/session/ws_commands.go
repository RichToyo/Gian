package session

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// RegisterWSCommands wires all Session/SideChat/Turn/Approval/Queue/Task WebSocket
// commands from 01-ui-desktop-contract.md Section 3.2 onto hub.
// Every mutating handler broadcasts canonical state frames synchronously BEFORE returning,
// preserving the Section 3.1.3 ordering invariant (broadcasts strictly precede operation:result),
// and returns strictly the narrow shared OperationResult union (P0-05, P1-21).
func (m *Manager) RegisterWSCommands(hub *ws.Hub) {
	if hub == nil {
		return
	}

	// ---- Sessions ----
	hub.RegisterCommand("session:create", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in CreateSessionInput
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		if in.Origin == "" {
			in.Origin = "interactive-create"
		}
		sess, err := m.CreateSession(ctx, in)
		if err != nil {
			return nil, mapWSError(err)
		}
		return map[string]any{"session_id": sess.ID, "origin": in.Origin}, nil
	})

	hub.RegisterCommand("session:rename", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SessionID        string `json:"session_id"`
			Name             string `json:"name"`
			ExpectedRevision *int   `json:"expected_session_revision"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		if _, err := m.RenameSession(ctx, in.SessionID, in.Name, in.ExpectedRevision); err != nil {
			return nil, mapWSError(err)
		}
		return nil, nil
	})

	hub.RegisterCommand("session:archive", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SessionID        string `json:"session_id"`
			Archived         bool   `json:"archived"`
			ExpectedRevision int    `json:"expected_session_revision"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		if _, err := m.ArchiveSession(ctx, in.SessionID, in.Archived, in.ExpectedRevision); err != nil {
			return nil, mapWSError(err)
		}
		return nil, nil
	})

	hub.RegisterCommand("session:assign_task", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SessionID        string  `json:"session_id"`
			TaskID           *string `json:"task_id"`
			ExpectedRevision *int    `json:"expected_session_revision"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		if _, err := m.PatchSession(ctx, in.SessionID, SessionPatch{
			TaskID:           &in.TaskID,
			ExpectedRevision: in.ExpectedRevision,
		}); err != nil {
			return nil, mapWSError(err)
		}
		return nil, nil
	})

	hub.RegisterCommand("session:pin", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SessionID        string `json:"session_id"`
			Pinned           bool   `json:"pinned"`
			ExpectedRevision *int   `json:"expected_session_revision"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		if _, err := m.PatchSession(ctx, in.SessionID, SessionPatch{
			Pinned:           &in.Pinned,
			ExpectedRevision: in.ExpectedRevision,
		}); err != nil {
			return nil, mapWSError(err)
		}
		return nil, nil
	})

	hub.RegisterCommand("session:delete", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SessionID            string   `json:"session_id"`
			ConfirmedSidechatIDs []string `json:"confirmed_sidechat_ids"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		if err := m.DeleteSession(ctx, in.SessionID, in.ConfirmedSidechatIDs); err != nil {
			return nil, mapWSError(err)
		}
		return nil, nil
	})

	hub.RegisterCommand("session:fork", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in ForkSessionInput
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		sess, originObj, err := m.ForkSession(ctx, in)
		if err != nil {
			return nil, mapWSError(err)
		}
		return map[string]any{"session_id": sess.ID, "origin": originObj}, nil
	})

	hub.RegisterControlCommand("session:stop", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SessionID        string `json:"session_id"`
			ExpectedRevision *int   `json:"expected_session_revision"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		if _, err := m.StopSession(ctx, in.SessionID, in.ExpectedRevision); err != nil {
			return nil, mapWSError(err)
		}
		return nil, nil
	})

	// P1-13: session:recover actually reconciles and reattaches the live proxy session.
	hub.RegisterCommand("session:recover", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SessionID string `json:"session_id"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		if _, err := m.recoverSession(ctx, in.SessionID, true); err != nil {
			return nil, mapWSError(err)
		}
		return nil, nil
	})

	hub.RegisterCommand("session:set_unread", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SessionID        string `json:"session_id"`
			Unread           bool   `json:"unread"`
			ExpectedRevision *int   `json:"expected_session_revision"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		if _, err := m.PatchSession(ctx, in.SessionID, SessionPatch{
			Unread:           &in.Unread,
			ExpectedRevision: in.ExpectedRevision,
		}); err != nil {
			return nil, mapWSError(err)
		}
		return nil, nil
	})

	hub.RegisterCommand("session:set_later", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SessionID        string  `json:"session_id"`
			Later            bool    `json:"later"`
			RemindAt         *string `json:"remind_at"`
			ExpectedRevision *int    `json:"expected_session_revision"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		if _, err := m.PatchSession(ctx, in.SessionID, SessionPatch{
			Later:            &in.Later,
			RemindAt:         &in.RemindAt,
			ExpectedRevision: in.ExpectedRevision,
		}); err != nil {
			return nil, mapWSError(err)
		}
		return nil, nil
	})

	hub.RegisterCommand("session:set_mode", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SessionID        string `json:"session_id"`
			ApprovalMode     string `json:"approval_mode"`
			ExpectedRevision *int   `json:"expected_session_revision"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		updated, err := m.PatchSession(ctx, in.SessionID, SessionPatch{
			ApprovalMode:     &in.ApprovalMode,
			ExpectedRevision: in.ExpectedRevision,
		})
		if err != nil {
			return nil, mapWSError(err)
		}
		m.syncLegacyTurnConfig(ctx, updated, "approval_mode", in.ApprovalMode)
		return nil, nil
	})

	hub.RegisterCommand("session:set_model", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SessionID        string `json:"session_id"`
			Model            string `json:"model"`
			ExpectedRevision *int   `json:"expected_session_revision"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		updated, err := m.PatchSession(ctx, in.SessionID, SessionPatch{
			Model:            &in.Model,
			ExpectedRevision: in.ExpectedRevision,
		})
		if err != nil {
			return nil, mapWSError(err)
		}
		m.syncLegacyTurnConfig(ctx, updated, "model", in.Model)
		return nil, nil
	})

	hub.RegisterCommand("session:set_effort", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SessionID        string  `json:"session_id"`
			Effort           *string `json:"effort"`
			ExpectedRevision *int    `json:"expected_session_revision"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		eff := ""
		if in.Effort != nil {
			eff = *in.Effort
		}
		updated, err := m.PatchSession(ctx, in.SessionID, SessionPatch{
			ThinkingEffort:   &eff,
			ExpectedRevision: in.ExpectedRevision,
		})
		if err != nil {
			return nil, mapWSError(err)
		}
		m.syncLegacyTurnConfig(ctx, updated, "thinking_effort", eff)
		return nil, nil
	})

	hub.RegisterCommand("session:set_service_tier", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SessionID        string  `json:"session_id"`
			ServiceTier      *string `json:"service_tier"`
			ExpectedRevision *int    `json:"expected_session_revision"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		tier := ""
		if in.ServiceTier != nil {
			tier = *in.ServiceTier
		}
		updated, err := m.PatchSession(ctx, in.SessionID, SessionPatch{
			ServiceTier:      &tier,
			ExpectedRevision: in.ExpectedRevision,
		})
		if err != nil {
			return nil, mapWSError(err)
		}
		m.syncLegacyTurnConfig(ctx, updated, "service_tier", tier)
		return nil, nil
	})

	// P1-12 + P1-14: atomic partial JSON merge + expectedRev CAS inside a single SQLite tx.
	hub.RegisterCommand("session:set_native_config", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SessionID        string `json:"session_id"`
			ConfigID         string `json:"config_id"`
			Value            any    `json:"value"`
			ExpectedRevision *int   `json:"expected_session_revision"`
		}
		if err := json.Unmarshal(raw, &in); err != nil || in.ConfigID == "" {
			return nil, wsErr("INVALID_ARGUMENT", errors.New("session_id and config_id are required"))
		}
		if err := m.mergeSessionJSONFields(ctx, in.SessionID, map[string]any{in.ConfigID: in.Value}, nil, nil, in.ExpectedRevision); err != nil {
			return nil, mapWSError(err)
		}
		sess, err := m.GetSession(ctx, in.SessionID)
		if err != nil {
			return nil, mapWSError(err)
		}
		m.emitSessionUpdated(ctx, sess)
		return nil, nil
	})

	hub.RegisterCommand("session:set_turn_config", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SessionID        string `json:"session_id"`
			OptionID         string `json:"option_id"`
			Value            any    `json:"value"`
			ExpectedRevision *int   `json:"expected_session_revision"`
		}
		if err := json.Unmarshal(raw, &in); err != nil || in.OptionID == "" {
			return nil, wsErr("INVALID_ARGUMENT", errors.New("session_id and option_id are required"))
		}
		if err := m.mergeSessionJSONFields(ctx, in.SessionID, nil, map[string]any{in.OptionID: in.Value}, nil, in.ExpectedRevision); err != nil {
			return nil, mapWSError(err)
		}
		sess, err := m.GetSession(ctx, in.SessionID)
		if err != nil {
			return nil, mapWSError(err)
		}
		m.emitSessionUpdated(ctx, sess)
		return nil, nil
	})

	// ---- Side Chats (P0-05: narrow union, zero resume_ref_id leakage) ----
	hub.RegisterCommand("sidechat:create", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			ParentSessionID string `json:"parent_session_id"`
			SidechatID      string `json:"sidechat_id"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		sc, err := m.CreateSidechat(ctx, in.ParentSessionID, in.SidechatID)
		if err != nil {
			return nil, mapWSError(err)
		}
		return map[string]any{"sidechat_id": sc.ID}, nil
	})

	hub.RegisterCommand("sidechat:resume", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SidechatID      string `json:"sidechat_id"`
			ParentSessionID string `json:"parent_session_id"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		sc, err := m.ResumeSidechat(ctx, in.SidechatID, in.ParentSessionID)
		if err != nil {
			return nil, mapWSError(err)
		}
		return map[string]any{"sidechat_id": sc.ID}, nil
	})

	hub.RegisterCommand("sidechat:close", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SidechatID string `json:"sidechat_id"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		parentID, deleted, err := m.CloseSidechat(ctx, in.SidechatID)
		if err != nil {
			return nil, mapWSError(err)
		}
		return map[string]any{
			"sidechat_id":           in.SidechatID,
			"parent_session_id":     parentID,
			"provider_data_deleted": deleted,
		}, nil
	})

	hub.RegisterCommand("sidechat:set_turn_config", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SidechatID string `json:"sidechat_id"`
			OptionID   string `json:"option_id"`
			Value      any    `json:"value"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		if _, err := m.SetSidechatTurnConfig(ctx, in.SidechatID, in.OptionID, in.Value); err != nil {
			return nil, mapWSError(err)
		}
		return nil, nil
	})

	// ---- Turns & Approvals (P0-04: expected_inbox occurrence identity validated) ----
	sendWithLazyRecover := func(ctx context.Context, in SendMessageInput) error {
		ctx = WithOwnerComposer(ctx)
		_, err := m.SendMessage(ctx, in)
		if errors.Is(err, ErrProxyNotReady) && m.proxySpawner != nil && in.SessionID != "" {
			if _, recErr := m.RecoverSession(ctx, in.SessionID); recErr == nil || errors.Is(recErr, ErrSessionBusy) {
				_, err = m.SendMessage(ctx, in)
			} else if errors.Is(recErr, ErrProxyNotReady) {
				return recErr
			}
		}
		return err
	}

	hub.RegisterDispatchCommand("message:send", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in SendMessageInput
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		if err := sendWithLazyRecover(ctx, in); err != nil {
			return nil, mapWSError(err)
		}
		return nil, nil
	})

	hub.RegisterDispatchCommand("message:steer", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in SendMessageInput
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		in.Busy = "steer"
		if err := sendWithLazyRecover(ctx, in); err != nil {
			return nil, mapWSError(err)
		}
		return nil, nil
	})

	hub.RegisterCommand("approval:resolve", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SessionID                   string                `json:"session_id"`
			ApprovalID                  string                `json:"approval_id"`
			InteractionID               string                `json:"interaction_id"`
			Decision                    string                `json:"decision"`
			Answers                     map[string]any        `json:"answers"`
			NativeOptionID              string                `json:"native_option_id"`
			ExpectedInteractionRevision *int                  `json:"expected_interaction_revision"`
			ExpectedInbox               *ws.AttentionInboxRef `json:"expected_inbox"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		interID := in.ApprovalID
		if interID == "" {
			interID = in.InteractionID
		}
		if _, err := m.RespondInteraction(ctx, RespondInteractionInput{
			SessionID:                   in.SessionID,
			InteractionID:               interID,
			Decision:                    in.Decision,
			Answers:                     in.Answers,
			NativeOptionID:              in.NativeOptionID,
			ExpectedInteractionRevision: in.ExpectedInteractionRevision,
			ExpectedInbox:               in.ExpectedInbox,
			ResolvedBy:                  "web",
		}); err != nil {
			return nil, mapWSError(err)
		}
		return nil, nil
	})

	// ---- Queue ----
	hub.RegisterCommand("queue:add", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SendID           string            `json:"send_id"`
			SessionID        string            `json:"session_id"`
			Text             string            `json:"text"`
			Items            []proxy.InputItem `json:"items"`
			ContextItems     []any             `json:"context_items"`
			ComposerDocument map[string]any    `json:"composer_document"`
			TranslationID    string            `json:"translation_id"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		if _, _, _, err := m.addQueueWithSendID(WithOwnerComposer(ctx), in.SessionID, in.Text, in.Items, in.ContextItems, in.ComposerDocument, in.TranslationID, in.SendID); err != nil {
			return nil, mapWSError(err)
		}
		m.queueHasNews(in.SessionID, false) // the turn may have ended while the owner was typing
		return nil, nil
	})

	hub.RegisterCommand("queue:update", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SessionID             string `json:"session_id"`
			QueueID               string `json:"queue_id"`
			Text                  string `json:"text"`
			ExpectedQueueRevision *int   `json:"expected_queue_revision"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		if _, _, _, err := m.UpdateQueue(ctx, in.SessionID, in.QueueID, in.Text, in.ExpectedQueueRevision); err != nil {
			return nil, mapWSError(err)
		}
		return nil, nil
	})

	hub.RegisterCommand("queue:remove", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SessionID             string `json:"session_id"`
			QueueID               string `json:"queue_id"`
			ExpectedQueueRevision *int   `json:"expected_queue_revision"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		if _, _, err := m.RemoveQueue(ctx, in.SessionID, in.QueueID, in.ExpectedQueueRevision); err != nil {
			return nil, mapWSError(err)
		}
		return nil, nil
	})

	hub.RegisterCommand("queue:clear", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SessionID             string `json:"session_id"`
			ExpectedQueueRevision *int   `json:"expected_queue_revision"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		if _, _, err := m.ClearQueue(ctx, in.SessionID, in.ExpectedQueueRevision); err != nil {
			return nil, mapWSError(err)
		}
		return nil, nil
	})

	hub.RegisterDispatchCommand("queue:send_now", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			SessionID             string `json:"session_id"`
			ExpectedQueueRevision *int   `json:"expected_queue_revision"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		if _, _, _, err := m.SendQueueNow(WithOwnerComposer(ctx), in.SessionID, in.ExpectedQueueRevision); err != nil {
			return nil, mapWSError(err)
		}
		return nil, nil
	})

	// ---- Tasks ----
	hub.RegisterCommand("task:create", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			Name        string  `json:"name"`
			Description *string `json:"description"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		if _, err := m.CreateTask(ctx, in.Name, in.Description); err != nil {
			return nil, mapWSError(err)
		}
		return nil, nil
	})

	hub.RegisterCommand("task:update", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(raw, &fields); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		var taskID string
		if v, ok := fields["task_id"]; ok {
			if err := json.Unmarshal(v, &taskID); err != nil {
				return nil, wsErr("INVALID_ARGUMENT", err)
			}
		}
		var namePtr *string
		if v, ok := fields["name"]; ok {
			var s string
			if err := json.Unmarshal(v, &s); err != nil {
				return nil, wsErr("INVALID_ARGUMENT", err)
			}
			namePtr = &s
		}
		var descPtr **string
		if v, ok := fields["description"]; ok {
			var s *string
			if err := json.Unmarshal(v, &s); err != nil {
				return nil, wsErr("INVALID_ARGUMENT", err)
			}
			descPtr = &s
		}
		var statusPtr *string
		if v, ok := fields["status"]; ok {
			var s string
			if err := json.Unmarshal(v, &s); err != nil {
				return nil, wsErr("INVALID_ARGUMENT", err)
			}
			statusPtr = &s
		}
		var pinnedPtr *bool
		if v, ok := fields["pinned"]; ok {
			var b bool
			if err := json.Unmarshal(v, &b); err != nil {
				return nil, wsErr("INVALID_ARGUMENT", err)
			}
			pinnedPtr = &b
		}
		if _, err := m.UpdateTask(ctx, taskID, namePtr, descPtr, statusPtr, pinnedPtr); err != nil {
			return nil, mapWSError(err)
		}
		return nil, nil
	})

	hub.RegisterCommand("task:delete", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var in struct {
			TaskID string `json:"task_id"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, wsErr("INVALID_ARGUMENT", err)
		}
		if err := m.DeleteTask(ctx, in.TaskID); err != nil {
			return nil, mapWSError(err)
		}
		return nil, nil
	})
}

func wsErr(code string, err error) *ws.CommandError {
	return &ws.CommandError{Code: code, Message: err.Error()}
}

func mapWSError(err error) *ws.CommandError {
	if code := connectorErrorCode(err); code != "" {
		return wsErr(code, err)
	}
	switch {
	case errors.Is(err, ErrNotFound), errors.Is(err, storage.ErrNotFound):
		return wsErr("NOT_FOUND", err)
	case errors.Is(err, ErrInvalidArgument), errors.Is(err, storage.ErrInvalid):
		return wsErr("INVALID_ARGUMENT", err)
	case errors.Is(err, ErrSessionBusy):
		return wsErr("SESSION_BUSY", err)
	case errors.Is(err, ErrRevisionMismatch):
		return wsErr("PRECONDITION_FAILED", err)
	case errors.Is(err, ErrAlreadyResolved):
		return wsErr("INTERACTION_ALREADY_RESOLVED", err)
	case errors.Is(err, ErrCapabilityUnsupported):
		return wsErr("CAPABILITY_NOT_SUPPORTED", err)
	case errors.Is(err, ErrProxyNotReady):
		return wsErr("PROXY_NOT_READY", err)
	case errors.Is(err, ErrConflict), errors.Is(err, storage.ErrConflict), errors.Is(err, ErrSidechatsUnconfirmed):
		return wsErr("CONFLICT", err)
	default:
		return wsErr("INTERNAL_ERROR", err)
	}
}
