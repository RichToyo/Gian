package mcp

import (
	"context"
	"encoding/json"
	"path/filepath"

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
		d.StopComputerUse()
	}
	return d.db.Settings().SetRaw(ctx, ComputerUseEnabledConfigKey, value)
}

func (d *Dispatcher) SetComputerClient(client *desktop.ComputerBrokerClient) {
	d.computer = desktopComputerAdapter{client: client}
}

type computerLease struct {
	Enabled   bool   `json:"enabled"`
	Stopped   *bool  `json:"emergency_stopped"`
	Installed bool   `json:"installed"`
	Path      string `json:"path"`
	Epoch     string `json:"epoch"`
}

func (l computerLease) active() bool {
	return l.Enabled && l.Stopped != nil && !*l.Stopped && l.Epoch != ""
}

func (d *Dispatcher) computerState(ctx context.Context, session, method, epoch string) computerLease {
	var state computerLease
	raw, err := d.computer.CallComputer(ctx, method, map[string]any{"epoch": epoch}, "internal-session:"+session, session)
	if err != nil || json.Unmarshal(raw, &state) != nil {
		return computerLease{}
	}
	return state
}

func (d *Dispatcher) cuaLease(ctx context.Context, a Actor) (computerLease, bool) {
	if d.computer == nil || !a.HasGrant(cuaGrant) || a.Kind != ActorInternalSession || a.Role != RolePABot ||
		a.SessionID == "" || a.BotID == "" || a.SearchScope != pa.SearchScopeDM {
		return computerLease{}, false
	}
	// Providers may list tools during session creation before the lease
	// activates. Verify origin and worker status even on that path.
	worker, err := d.Credentials().lookupWorkerSessionDB(ctx, a.SessionID)
	if err != nil || worker {
		return computerLease{}, false
	}
	origin, err := pa.VerifyBotActiveTurnOriginDB(ctx, d.db, a.BotID)
	if err != nil || origin.Scope != pa.SearchScopeDM {
		return computerLease{}, false
	}
	if on, err := ComputerUseEnabled(ctx, d); err != nil || !on {
		return computerLease{}, false
	}
	state := d.computerState(ctx, a.SessionID, "computer.lease", "")
	return state, state.active() && state.Installed && filepath.IsAbs(state.Path)
}
