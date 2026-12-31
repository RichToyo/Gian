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
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

const frontCatalogResolveTimeout = 500 * time.Millisecond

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

var frontModel = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_./:@+\[\]-]{0,127}$`)

func ValidFrontModel(model string) bool {
	if !frontModel.MatchString(model) {
		return false
	}
	if strings.Contains(model, "..") || strings.Contains(model, "//") || strings.HasSuffix(model, "/") {
		return false
	}
	inBracket := false
	bracketLen := 0
	for i := 0; i < len(model); i++ {
		switch model[i] {
		case '[':
			if inBracket {
				return false
			}
			inBracket = true
			bracketLen = 0
		case ']':
			if !inBracket || bracketLen == 0 {
				return false
			}
			inBracket = false
		default:
			if inBracket {
				bracketLen++
			}
		}
	}
	return !inBracket
}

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

func (e *Engine) validateFront(ctx context.Context, agentID, existingModel string, opts *FrontOptions, patch bool) error {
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
	var ag storage.Agent
	var hasAgent bool
	loadAgent := func() (storage.Agent, error) {
		if hasAgent {
			return ag, nil
		}
		var gErr error
		ag, gErr = e.db.Agents().Get(ctx, agentID)
		if gErr == nil {
			hasAgent = true
		}
		return ag, gErr
	}
	var liveOpts []proxy.ConfigOption
	var liveLoaded bool
	loadLiveOpts := func(a storage.Agent) []proxy.ConfigOption {
		if !liveLoaded {
			if frontAgent(a) {
				liveOpts = e.frontCatalogOptions(ctx, a.ID, a.Executor)
			}
			liveLoaded = true
		}
		return liveOpts
	}
	if (mode != nil && *mode == "ack") || (front.Model != nil && *front.Model != "") {
		a, err := loadAgent()
		if err != nil || !frontAgent(a) {
			return fmt.Errorf("%w: unsupported quick reply agent", ErrConflict)
		}
		if front.Model != nil && *front.Model != "" && !frontModelAllowed(a, *front.Model, loadLiveOpts(a)) {
			return fmt.Errorf("%w: unknown quick reply model", ErrConflict)
		}
	}
	if front.Effort != nil && *front.Effort != "" {
		a, _ := loadAgent()
		effectiveModel := existingModel
		if front.Model != nil {
			effectiveModel = *front.Model
		}
		var optsForEffort []proxy.ConfigOption
		resolvedForModel := false
		resolveFailed := false
		if hasAgent {
			optsForEffort = loadLiveOpts(a)
			if effectiveModel != "" && len(optsForEffort) > 0 {
				if resolved, ok, failed := e.frontResolvedCatalogOptions(ctx, a.ID, a.Executor, effectiveModel); ok {
					optsForEffort = resolved
					resolvedForModel = true
				} else if failed {
					resolveFailed = true
				}
			}
		}
		if allowed, _ := frontEffortAllowedForModel(a, effectiveModel, *front.Effort, optsForEffort, resolvedForModel, resolveFailed); !allowed {
			return fmt.Errorf("%w: invalid effort", ErrInvalidArgument)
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

func (e *Engine) frontCatalogOptions(ctx context.Context, agentID, executor string) []proxy.ConfigOption {
	if e == nil || e.catalogOptionsProvider == nil || agentID == "" {
		return nil
	}
	opts, err := e.catalogOptionsProvider(ctx, agentID, executor)
	if err != nil {
		return nil
	}
	return opts
}

func (e *Engine) frontResolvedCatalogOptions(ctx context.Context, agentID, executor, model string) (opts []proxy.ConfigOption, resolved bool, failed bool) {
	if e == nil || e.catalogResolveProvider == nil || agentID == "" || model == "" {
		return nil, false, false
	}
	if proxy.CanonicalProviderID(executor) == "codex" {
		return nil, false, false
	}
	rCtx, cancel := context.WithTimeout(ctx, frontCatalogResolveTimeout)
	defer cancel()
	opts, ok, err := e.catalogResolveProvider(rCtx, agentID, executor, model)
	if err != nil {
		return nil, false, true
	}
	if !ok {
		return nil, false, false
	}
	return opts, true, false
}

func isFrontModelOption(opt proxy.ConfigOption) bool {
	return opt.Role == "model" || opt.ID == "model"
}

func findFrontModelOpt(opts []proxy.ConfigOption) *proxy.ConfigOption {
	for i := range opts {
		if opts[i].Role == "model" && opts[i].ID != "" {
			return &opts[i]
		}
	}
	for i := range opts {
		if opts[i].ID == "model" {
			return &opts[i]
		}
	}
	return nil
}

func isFrontEffortOption(opt proxy.ConfigOption) bool {
	switch opt.Role {
	case "effort", "thinking", "reasoning_effort", "thought_level", "thinking_level":
		return true
	}
	switch opt.ID {
	case "effort", "thinking", "thinkingEffort", "reasoning_effort", "thought_level", "thinking_level":
		return true
	}
	return false
}

func findFrontEffortOpt(opts []proxy.ConfigOption) *proxy.ConfigOption {
	for i := range opts {
		if isFrontEffortOption(opts[i]) && opts[i].ID != "" {
			return &opts[i]
		}
	}
	return nil
}

func hasLiveModelCatalog(opts []proxy.ConfigOption) bool {
	opt := findFrontModelOpt(opts)
	if opt == nil {
		return false
	}
	if len(opt.Choices) > 0 {
		return true
	}
	def, ok := opt.DefaultValue.(string)
	return ok && strings.TrimSpace(def) != ""
}

func hasAntigravityModelVariantSuffix(model string) bool {
	for _, suffix := range []string{"-low", "-medium", "-high", "-xhigh", "-max"} {
		if strings.HasSuffix(model, suffix) {
			return true
		}
	}
	return false
}

func frontEnabledWhenAllowsModel(conditions []proxy.ConfigCondition, modelKey, model string) bool {
	if len(conditions) == 0 || model == "" {
		return true
	}
	for _, cond := range conditions {
		if cond.OptionID != modelKey && cond.OptionID != "model" {
			continue
		}
		if len(cond.OneOf) > 0 {
			matched := false
			for _, candidate := range cond.OneOf {
				if frontChoiceMatches(candidate, model) {
					matched = true
					break
				}
			}
			if !matched {
				return false
			}
		}
	}
	return true
}

func frontChoiceMatches(choice any, value string) bool {
	switch v := choice.(type) {
	case string:
		return strings.TrimSpace(v) == value
	case bool:
		if v {
			return value == "on" || value == "true"
		}
		return value == "off" || value == "false"
	default:
		return false
	}
}

func frontOptionHasChoice(opt proxy.ConfigOption, value string) bool {
	for _, ch := range opt.Choices {
		if frontChoiceMatches(ch.Value, value) {
			return true
		}
	}
	if len(opt.Choices) == 0 && opt.Control == "boolean" {
		switch value {
		case "on", "off", "true", "false":
			return true
		}
	}
	return false
}

func frontModelAllowed(a storage.Agent, model string, liveOpts []proxy.ConfigOption) bool {
	if !ValidFrontModel(model) {
		return false
	}
	provider := proxy.CanonicalProviderID(a.Executor)
	if provider == "claude" && model == "haiku" {
		return true
	}
	for _, opt := range liveOpts {
		if !isFrontModelOption(opt) {
			continue
		}
		if frontOptionHasChoice(opt, model) {
			return true
		}
		if def, ok := opt.DefaultValue.(string); ok && strings.TrimSpace(def) == model {
			return true
		}
	}
	var cfg struct {
		Model  string   `json:"model"`
		Models []string `json:"models"`
	}
	return json.Unmarshal([]byte(a.ConfigJSON), &cfg) == nil &&
		(model == cfg.Model || slices.Contains(cfg.Models, model))
}

func frontEffortFallbackAllowed(a storage.Agent, effort string) bool {
	if ValidFrontEffort(effort) {
		return true
	}
	switch proxy.CanonicalProviderID(a.Executor) {
	case "kimi":
		return effort == "off" || effort == "on"
	case "codex":
		return effort == "none" || effort == "minimal"
	}
	return false
}

func frontEffortAllowedForModel(a storage.Agent, model, effort string, liveOpts []proxy.ConfigOption, resolvedForModel, resolveFailed bool) (allowed bool, unverified bool) {
	if effort == "" {
		return true, false
	}
	provider := proxy.CanonicalProviderID(a.Executor)
	if provider == "io.gian.antigravity" && model != "" && hasAntigravityModelVariantSuffix(model) {
		return false, false
	}
	modelOpt := findFrontModelOpt(liveOpts)
	modelKey := "model"
	defaultModel := ""
	if modelOpt != nil {
		if modelOpt.ID != "" {
			modelKey = modelOpt.ID
		}
		if def, ok := modelOpt.DefaultValue.(string); ok {
			defaultModel = strings.TrimSpace(def)
		}
	}
	effModel := model
	if effModel == "" {
		effModel = defaultModel
	}
	effortOpt := findFrontEffortOpt(liveOpts)

	if resolvedForModel {
		if effortOpt == nil {
			return false, false
		}
		if len(effortOpt.EnabledWhen) > 0 && !frontEnabledWhenAllowsModel(effortOpt.EnabledWhen, modelKey, effModel) {
			return false, false
		}
		return frontOptionHasChoice(*effortOpt, effort), false
	}

	if len(liveOpts) > 0 {
		isNonDefaultModel := provider != "codex" && model != "" &&
			((defaultModel != "" && model != defaultModel) || (defaultModel == "" && resolveFailed))
		if effortOpt != nil {
			if len(effortOpt.EnabledWhen) > 0 && !frontEnabledWhenAllowsModel(effortOpt.EnabledWhen, modelKey, effModel) {
				return false, false
			}
			// When catalog.resolve timed out or failed for a non-default model,
			// do not fall back to the default model's effort list to reject a
			// syntactically valid effort; allow saving as unverified instead.
			if isNonDefaultModel && resolveFailed {
				if frontEffortFallbackAllowed(a, effort) {
					return true, true
				}
				return false, false
			}
			if frontOptionHasChoice(*effortOpt, effort) {
				return true, false
			}
			if isNonDefaultModel && frontEffortFallbackAllowed(a, effort) {
				return true, true
			}
			return false, false
		}
		if modelOpt != nil {
			if !isNonDefaultModel {
				return false, false
			}
			if frontEffortFallbackAllowed(a, effort) {
				return true, true
			}
			return false, false
		}
	}

	return frontEffortFallbackAllowed(a, effort), false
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
	var liveOpts []proxy.ConfigOption
	if f.AgentReady && (f.Model != "" || f.Effort != "") {
		liveOpts = e.frontCatalogOptions(ctx, b.AgentID, agent.Executor)
	}
	var settingsInvalid, settingsUnverified bool
	if f.AgentReady {
		if f.Model != "" {
			if !ValidFrontModel(f.Model) {
				settingsInvalid = true
			} else if !frontModelAllowed(agent, f.Model, liveOpts) {
				if hasLiveModelCatalog(liveOpts) {
					settingsInvalid = true
				} else {
					settingsUnverified = true
				}
			}
		}
		if !settingsInvalid && f.Effort != "" {
			effortOpts := liveOpts
			resolvedForModel := false
			resolveFailed := false
			if f.Model != "" && len(liveOpts) > 0 {
				if resolved, ok, failed := e.frontResolvedCatalogOptions(ctx, b.AgentID, agent.Executor, f.Model); ok {
					effortOpts = resolved
					resolvedForModel = true
				} else if failed {
					resolveFailed = true
				}
			}
			allowed, effortUnverified := frontEffortAllowedForModel(agent, f.Model, f.Effort, effortOpts, resolvedForModel, resolveFailed)
			if !allowed {
				settingsInvalid = true
			} else if effortUnverified {
				settingsUnverified = true
			}
		}
	}
	switch {
	case !e.requestPath.Load():
		f.StateReason = "request_path_disabled"
	case b.AgentID == "" || !frontAgent(agent):
		f.StateReason = "unsupported_agent"
	case b.Paused:
		f.StateReason = "paused"
	case !f.AgentReady:
		f.StateReason = "agent_mismatch"
	case settingsInvalid:
		f.StateReason = "invalid_settings"
	case c.Enforcement == "":
		f.StateReason = "unverified"
	case !c.Eligible:
		f.StateReason = "ineligible_proxy"
	case settingsUnverified:
		f.StateReason = "unverified"
	default:
		f.Eligible = true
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
