package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

const cuaGrant = "cua_*"

const ComputerUseEnabledConfigKey = "computer_use_enabled"

func ComputerUseEnabled(ctx context.Context, d *Dispatcher) (bool, error) {
	value, ok, err := d.db.Settings().GetRaw(ctx, ComputerUseEnabledConfigKey)
	if err != nil || !ok {
		return false, err
	}
	return value == "true", nil
}

func SetComputerUseEnabled(ctx context.Context, d *Dispatcher, enabled bool) error {
	value := "false"
	if enabled {
		value = "true"
	} else {
		// Revoke in-flight leases after closing admission, even on a failed write.
		defer d.StopComputerUse()
	}
	return d.db.Settings().SetRaw(ctx, ComputerUseEnabledConfigKey, value)
}

func (d *Dispatcher) SetComputerClient(client *desktop.ComputerBrokerClient) {
	d.computer = desktopComputerAdapter{client: client}
}

type computerPermissions struct {
	ScreenRecording string `json:"screen_recording"`
	Accessibility   *bool  `json:"accessibility"`
}

type computerLease struct {
	Enabled     bool                 `json:"enabled"`
	Stopped     *bool                `json:"emergency_stopped"`
	Installed   bool                 `json:"installed"`
	Path        string               `json:"path"`
	Epoch       string               `json:"epoch"`
	Platform    string               `json:"platform,omitempty"`
	Permissions *computerPermissions `json:"permissions,omitempty"`
}

func (l computerLease) active() bool {
	return l.Enabled && l.Stopped != nil && !*l.Stopped && l.Epoch != ""
}

func missingMacOSPermissions(p *computerPermissions, platform string) []string {
	if p == nil {
		return nil
	}
	if platform != "" && platform != "darwin" {
		return nil
	}
	var missing []string
	if strings.EqualFold(strings.TrimSpace(p.ScreenRecording), "denied") {
		missing = append(missing, "Screen Recording")
	}
	if p.Accessibility != nil && !*p.Accessibility {
		missing = append(missing, "Accessibility")
	}
	return missing
}

func (d *Dispatcher) computerState(ctx context.Context, session, method, epoch string) computerLease {
	var state computerLease
	raw, err := d.computer.CallComputer(ctx, method, map[string]any{"epoch": epoch}, "internal-session:"+session, session)
	if err != nil || json.Unmarshal(raw, &state) != nil {
		return computerLease{}
	}
	return state
}

// cuaAccessCheck validates the global Computer Use guardrails for any internal
// session (PA bots, delegated Workers, and normal coding/chat sessions, from
// both DMs and channels). On failure it returns a machine-readable denyReason
// for audit logs and a clear user-facing error.
func (d *Dispatcher) cuaAccessCheck(ctx context.Context, a Actor, checkPermissions bool) (computerLease, string, error) {
	if a.Kind != ActorInternalSession || a.SessionID == "" {
		return computerLease{}, "non_internal_session", errors.New("cua_* tools require an internal session caller")
	}
	if !a.HasGrant(cuaGrant) {
		return computerLease{}, "missing_grant", errors.New("caller is not granted cua_* tools")
	}
	if a.Role == RolePABot && a.SearchScope != pa.SearchScopeDM && a.SearchScope != pa.SearchScopeChannel {
		return computerLease{}, "external_group_denied", errors.New("cua_* tools are rejected for external_group turns")
	}
	if on, err := ComputerUseEnabled(ctx, d); err != nil || !on {
		return computerLease{}, "computer_use_disabled", errors.New("Computer Use is disabled in Gian settings")
	}
	if d.computer == nil {
		return computerLease{}, "desktop_lease_unavailable", errors.New("Desktop Computer Use lease is not available")
	}
	raw, err := d.computer.CallComputer(ctx, "computer.lease", map[string]any{"epoch": ""}, "internal-session:"+a.SessionID, a.SessionID)
	if err != nil {
		return computerLease{}, "desktop_lease_unavailable", errors.New("Desktop Computer Use lease is not available")
	}
	var state computerLease
	if json.Unmarshal(raw, &state) != nil {
		return computerLease{}, "desktop_lease_invalid", errors.New("Desktop Computer Use lease response is invalid")
	}
	if state.Stopped != nil && *state.Stopped {
		return computerLease{}, "emergency_stop_active", errors.New("Computer Use emergency stop is active")
	}
	if !state.active() {
		return computerLease{}, "desktop_lease_inactive", errors.New("Desktop Computer Use lease is not active")
	}
	if !state.Installed || !filepath.IsAbs(state.Path) {
		return computerLease{}, "driver_not_installed", errors.New("Cua Driver is not installed")
	}
	if checkPermissions {
		perms := state.Permissions
		platform := state.Platform
		if perms == nil {
			status := d.computerState(ctx, a.SessionID, "computer.status", "")
			perms = status.Permissions
			if status.Platform != "" {
				platform = status.Platform
			}
		}
		if missing := missingMacOSPermissions(perms, platform); len(missing) > 0 {
			return computerLease{}, "missing_macos_permission", errors.New("Computer Use denied: missing macOS permission(s): " + strings.Join(missing, ", "))
		}
	}
	return state, "", nil
}

func (d *Dispatcher) cuaLease(ctx context.Context, a Actor) (computerLease, bool) {
	state, _, err := d.cuaAccessCheck(ctx, a, false)
	return state, err == nil
}
