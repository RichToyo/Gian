package pa

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

// FrontSettings describes configuration, not proof of a running restricted
// session. The Host still checks the proxy's tool inventory at dispatch.
type FrontSettings struct {
	Mode        string `json:"mode"`
	AgentID     string `json:"agentId"`
	Model       string `json:"model"`
	Effort      string `json:"effort"`
	State       string `json:"state"`
	StateReason string `json:"stateReason"`
	Override    bool   `json:"override"`
	Provider    string `json:"provider"`
	Enforcement string `json:"enforcement"`
	Eligible    bool   `json:"eligible"`
	AgentReady  bool   `json:"-"`
}

type frontMode string

func (m *frontMode) UnmarshalJSON(raw []byte) error {
	var mode string
	if json.Unmarshal(raw, &mode) != nil || (mode != "off" && mode != "ack") {
		return fmt.Errorf("%w: pa_front_mode must be off or ack", ErrInvalidArgument)
	}
	*m = frontMode(mode)
	return nil
}

// FrontOptions accepts the short mode setting or the RFC bot object.
type FrontOptions struct {
	PAFrontMode   json.RawMessage `json:"pa_front_mode,omitempty"`
	Front         json.RawMessage `json:"front,omitempty"`
	mode          *frontMode      // nil leaves the setting alone, an empty mode removes it.
	model, effort *string
}

var frontModel = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_./:@+-]{0,127}$`)

func ValidFrontModel(model string) bool { return frontModel.MatchString(model) }

func ValidFrontEffort(effort string) bool {
	switch effort {
	case "low", "medium", "high", "xhigh", "max":
		return true
	}
	return false
}

// Decode both spellings before merging them. JSON null and "" are equivalent
// only on PATCH. The global setting and bot creation still require off or ack.
func botFrontMode(raw json.RawMessage, patch bool) (*frontMode, error) {
	if raw == nil {
		return nil, nil
	}
	var mode frontMode
	if patch && (string(raw) == "null" || string(raw) == `""`) {
		return &mode, nil
	}
	if err := json.Unmarshal(raw, &mode); err != nil {
		return nil, err
	}
	return &mode, nil
}

func (e *Engine) validateFront(ctx context.Context, agentID string, opts *FrontOptions, patch bool) error {
	front := &struct {
		Mode    json.RawMessage `json:"mode"`
		AgentID string          `json:"agentId"`
		Model   *string         `json:"model"`
		Effort  *string         `json:"effort"`
	}{}
	if opts.Front != nil {
		dec := json.NewDecoder(bytes.NewReader(opts.Front))
		dec.DisallowUnknownFields()
		if dec.Decode(&front) != nil || front == nil || (!patch && front.Mode == nil) {
			return fmt.Errorf("%w: invalid front settings", ErrInvalidArgument)
		}
	}
	mode, err := botFrontMode(opts.PAFrontMode, patch)
	if err != nil {
		return err
	}
	nested, err := botFrontMode(front.Mode, patch)
	if err != nil {
		return err
	}
	if nested != nil {
		if mode != nil && *mode != *nested {
			return fmt.Errorf("%w: conflicting front modes", ErrInvalidArgument)
		}
		mode = nested
	}
	opts.mode = mode
	if front.AgentID != "" && front.AgentID != agentID {
		return fmt.Errorf("%w: quick replies must use the assistant's agent", ErrConflict)
	}
	if front.Effort != nil && *front.Effort != "" && !ValidFrontEffort(*front.Effort) {
		return fmt.Errorf("%w: invalid effort", ErrInvalidArgument)
	}
	if (mode != nil && *mode == "ack") || (front.Model != nil && *front.Model != "") {
		ag, err := e.db.Agents().Get(ctx, agentID)
		if err != nil || !frontAgent(ag) {
			return fmt.Errorf("%w: unsupported quick reply agent", ErrConflict)
		}
		if front.Model != nil && *front.Model != "" && !frontModelAllowed(ag, *front.Model) {
			return fmt.Errorf("%w: unknown quick reply model", ErrConflict)
		}
		if proxy.FrontTier(ag.Executor) == "best_effort" && front.Effort != nil && *front.Effort != "" && *front.Effort != "low" {
			return fmt.Errorf("%w: quick replies require low effort", ErrInvalidArgument)
		}
	}
	opts.model, opts.effort = front.Model, front.Effort
	return nil
}

func writeSetting(ctx context.Context, tx *sql.Tx, key, value string) error {
	if value == "" {
		_, err := tx.ExecContext(ctx, "DELETE FROM config WHERE key = ?", key)
		return err
	}
	_, err := tx.ExecContext(ctx, `INSERT INTO config(key,value,updated_at) VALUES (?,?,datetime('now'))
		ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`, key, value)
	return err
}

func (o FrontOptions) save(ctx context.Context, tx *sql.Tx, bot string) error {
	for key, val := range map[string]*string{"pa_front_model:": o.model, "pa_front_effort:": o.effort} {
		if val != nil {
			if err := writeSetting(ctx, tx, key+bot, *val); err != nil {
				return err
			}
		}
	}
	if o.mode != nil {
		return writeSetting(ctx, tx, "pa_front_mode:"+bot, string(*o.mode))
	}
	return nil
}

func (e *Engine) updateSettings(ctx context.Context, minutes *int, mode frontMode) (PASettings, error) {
	if minutes == nil && mode == "" || minutes != nil && (*minutes < 1 || *minutes > 1440) {
		return PASettings{}, fmt.Errorf("%w: workerStallMinutes must be between 1 and 1440", ErrInvalidArgument)
	}
	if mode != "" && mode != "ack" && mode != "off" {
		return PASettings{}, ErrInvalidArgument
	}
	tx, err := e.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return PASettings{}, err
	}
	defer tx.Rollback()
	if minutes != nil {
		if err := writeSetting(ctx, tx, paSettingsStallKey, strconv.Itoa(*minutes)); err != nil {
			return PASettings{}, err
		}
	}
	if mode != "" {
		if err := writeSetting(ctx, tx, "pa_front_mode", string(mode)); err != nil {
			return PASettings{}, err
		}
	}
	if err := tx.Commit(); err != nil {
		return PASettings{}, err
	}
	if mode != "" {
		if err := e.frontChanged(ctx, "", mode); err != nil {
			return PASettings{}, err
		}
		e.publishChanged("")
	}
	return e.GetSettings(ctx)
}

func (e *Engine) OnFrontOff(fn func(context.Context, string) error) {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	e.onFrontOff = fn
	e.requestPath.Store(fn != nil)
}

func (e *Engine) frontChanged(ctx context.Context, bot string, mode frontMode) error {
	// A cleared override can inherit off. The request store rechecks the
	// effective setting before closing any open acknowledgment slots.
	if mode == "ack" {
		return nil
	}
	e.writeMu.Lock()
	fn := e.onFrontOff
	e.writeMu.Unlock()
	if fn == nil {
		return nil
	}
	return fn(context.WithoutCancel(ctx), bot)
}

func frontAgent(a storage.Agent) bool {
	return a.Enabled && proxy.FrontTier(a.Executor) != "" &&
		proxy.CanonicalProviderID(a.Executor) == proxy.CanonicalProviderID(a.PluginID)
}

// Select only from this exact agent's model list. A provider with no
// lightweight variant uses low effort without borrowing another agent's model.
func lightModel(provider, model string) bool {
	name := strings.ToLower(model)
	switch provider {
	case "codex":
		return strings.HasPrefix(name, "gpt-") && (strings.Contains(name, "mini") || strings.Contains(name, "nano") || strings.Contains(name, "spark"))
	case "io.gian.antigravity":
		return strings.HasPrefix(name, "gemini-") && strings.Contains(name, "flash")
	case "kimi":
		return strings.HasPrefix(name, "kimi-") && (strings.Contains(name, "turbo") || strings.Contains(name, "instant") || strings.Contains(name, "flash"))
	}
	return false
}

func frontModelAllowed(a storage.Agent, model string) bool {
	if !ValidFrontModel(model) {
		return false
	}
	provider := proxy.CanonicalProviderID(a.Executor)
	if provider != "claude" && !lightModel(provider, model) {
		return false
	}
	if provider == "claude" && model == "haiku" {
		return true
	}
	var cfg struct {
		Model  string
		Models []string
	}
	return json.Unmarshal([]byte(a.ConfigJSON), &cfg) == nil &&
		(model == cfg.Model || slices.Contains(cfg.Models, model))
}

// Remember only negotiated metadata. The next isolated turn must prove its
// own capabilities, even if this agent was eligible one request ago.
func (e *Engine) RecordFrontCapability(agent, provider string, c proxy.FrontCapability) {
	e.frontReports.Store([2]string{agent, provider}, c)
}

func (e *Engine) describeFront(ctx context.Context, b *Bot, agent storage.Agent, sessionExecutor string) {
	f := &b.Front
	f.Mode, f.AgentID, f.Provider = b.PAFrontMode, b.AgentID, proxy.CanonicalProviderID(agent.Executor)
	var c proxy.FrontCapability
	if e.frontCapabilities != nil && b.AgentID != "" {
		c = proxy.InspectFront(f.Provider, e.frontCapabilities(ctx, b.AgentID))
	}
	if last, ok := e.frontReports.Load([2]string{b.AgentID, f.Provider}); ok {
		c = last.(proxy.FrontCapability)
	}
	f.Enforcement = c.Enforcement
	f.AgentReady = b.AgentID != "" && frontAgent(agent) && b.PendingAgentID == "" && !b.Paused &&
		(sessionExecutor == "" || proxy.CanonicalProviderID(sessionExecutor) == f.Provider)
	switch {
	case !e.requestPath.Load():
		f.StateReason = "request_path_disabled"
	case b.AgentID == "" || !frontAgent(agent):
		f.StateReason = "unsupported_agent"
	case b.Paused:
		f.StateReason = "paused"
	case !f.AgentReady:
		f.StateReason = "agent_mismatch"
	case f.Model != "" && !frontModelAllowed(agent, f.Model) || f.Effort != "" && !ValidFrontEffort(f.Effort):
		f.StateReason = "invalid_settings"
	case c.Enforcement == "":
		f.StateReason = "unverified"
	case !c.Eligible:
		f.StateReason = "ineligible_proxy"
	default:
		f.Eligible = true
	}
	if proxy.FrontTier(f.Provider) == "best_effort" {
		f.Effort = "low"
		if f.Model == "" {
			var cfg struct {
				Model  string
				Models []string
			}
			if json.Unmarshal([]byte(agent.ConfigJSON), &cfg) == nil {
				for _, model := range append(cfg.Models, cfg.Model) {
					if ValidFrontModel(model) && lightModel(f.Provider, model) {
						f.Model = model
						break
					}
				}
			}
		}
	}
	f.State = "off"
	if f.Mode == "ack" {
		f.State = "configured"
		if f.Eligible {
			f.State = "ready"
		}
	}
}

// CanProbe only permits an isolated handshake. Never use cached capability
// metadata to authorize a tool call.
func (f FrontSettings) CanProbe() bool {
	return f.Mode == "ack" && (f.Eligible || f.StateReason == "unverified" || f.StateReason == "ineligible_proxy")
}
