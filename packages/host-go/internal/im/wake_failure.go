package im

import (
	"context"
	"errors"
	"strings"
)

// Receipt details can reach other clients. Only publish known diagnostics,
// never arbitrary RPC payloads, credentials, or local paths.
func wakeFailure(err error) (DispatchState, string) {
	msg := strings.ToLower(strings.TrimSpace(err.Error()))
	switch msg {
	case "offline", "paused", "unreachable", "bot offline", "bot temporarily offline", "bot paused", "bot unreachable",
		"host offline", "host paused", "host unreachable", "bot is offline", "bot is paused", "host is offline", "host is unreachable",
		"bot_offline", "bot_paused", "host_offline", "host_unreachable":
		return DispatchOffline, ""
	}
	const hydration = "Antigravity session did not hydrate model configOptions."
	switch {
	case strings.Contains(msg, strings.ToLower(hydration)):
		return DispatchFailed, "RUNTIME_UNAVAILABLE: " + hydration
	case strings.Contains(msg, "runtime_unavailable"):
		return DispatchFailed, "RUNTIME_UNAVAILABLE: Bot runtime unavailable."
	case errors.Is(err, context.DeadlineExceeded):
		return DispatchFailed, "Bot wake timed out."
	case errors.Is(err, context.Canceled):
		return DispatchFailed, "Bot wake was cancelled."
	case strings.Contains(msg, "rpc"), strings.Contains(msg, "proxy"):
		return DispatchFailed, "Bot proxy request failed."
	default:
		return DispatchFailed, "Bot wake failed before pickup."
	}
}
