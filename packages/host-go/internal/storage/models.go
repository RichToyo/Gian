package storage

import (
	"encoding/json"
	"errors"
	"math"
	"strings"
	"time"
)

// NormalizeTimestamp converts SQLite datetime('now') ("YYYY-MM-DD HH:MM:SS") and
// timezone-less ISO strings to canonical RFC3339 UTC ("YYYY-MM-DDTHH:MM:SSZ").
func NormalizeTimestamp(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	for _, layout := range []string{
		time.RFC3339Nano,
		time.RFC3339,
	} {
		if _, err := time.Parse(layout, s); err == nil {
			return s
		}
	}
	for _, layout := range []string{
		"2006-01-02 15:04:05.999999999",
		"2006-01-02 15:04:05",
		"2006-01-02T15:04:05.999999999",
		"2006-01-02T15:04:05",
	} {
		if t, err := time.Parse(layout, s); err == nil {
			if t.Nanosecond() > 0 {
				return t.UTC().Format(time.RFC3339Nano)
			}
			return t.UTC().Format(time.RFC3339)
		}
	}
	return s
}

// NormalizeTimestampPtr applies NormalizeTimestamp to a nullable string pointer.
func NormalizeTimestampPtr(raw *string) *string {
	if raw == nil {
		return nil
	}
	n := NormalizeTimestamp(*raw)
	return &n
}

// NormalizeExecutorConfigValues unwraps any nested {"schemaVersion":1,"values":{...}}
// envelope (including double-wrapped legacy rows) and keeps only valid @gian/shared
// NativeConfigValue primitives (nil, string, bool, finite number).
func NormalizeExecutorConfigValues(raw string) map[string]any {
	out := map[string]any{}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return out
	}
	var obj map[string]any
	if err := json.Unmarshal([]byte(trimmed), &obj); err != nil || obj == nil {
		return out
	}
	for depth := 0; depth < 4; depth++ {
		valsRaw, hasVals := obj["values"]
		if !hasVals {
			break
		}
		valsMap, isMap := valsRaw.(map[string]any)
		if !isMap {
			break
		}
		if _, hasVer := obj["schemaVersion"]; hasVer || len(obj) == 1 {
			obj = valsMap
			continue
		}
		break
	}
	for k, v := range obj {
		if isValidNativeConfigValue(v) {
			out[k] = v
		}
	}
	return out
}

func isValidNativeConfigValue(v any) bool {
	if v == nil {
		return true
	}
	switch t := v.(type) {
	case string, bool:
		return true
	case float64:
		return !math.IsNaN(t) && !math.IsInf(t, 0)
	case int, int64, float32:
		return true
	default:
		return false
	}
}

var (
	ErrNotFound                = errors.New("storage: not found")
	ErrConflict                = errors.New("storage: conflict")
	ErrInvalid                 = errors.New("storage: invalid argument")
	ErrLegacyOrUnknownDatabase = errors.New("storage: existing database is a legacy or unknown schema (expected gian-host-go-v2)")
)

// SessionArchiveFilter controls which sessions are returned by SessionRepo.List.
type SessionArchiveFilter string

const (
	SessionArchiveActive       SessionArchiveFilter = "active"
	SessionArchiveArchivedOnly SessionArchiveFilter = "archived"
	SessionArchiveAll          SessionArchiveFilter = "all"
)

type TranslationPreferences struct {
	SendingLanguage string `json:"sending_language"`
	ReadingLanguage string `json:"reading_language"`
	AgentID         string `json:"agent_id"`
	Model           string `json:"model"`
}

type KeymapPreferences struct {
	Preset   string             `json:"preset"`
	Bindings map[string]*string `json:"bindings"`
}

type LayoutPreferences struct {
	SidebarWidth          float64 `json:"sidebar_width"`
	SidebarStartCollapsed bool    `json:"sidebar_start_collapsed"`
	MainPanelRatio        float64 `json:"main_panel_ratio"`
	InspectorWidth        float64 `json:"inspector_width"`
	InspectorAutoOpen     bool    `json:"inspector_auto_open"`
	RememberSizes         bool    `json:"remember_sizes"`
}

type ToolFilesPreferences struct {
	CompactFolders   bool   `json:"compact_folders"`
	ShowHiddenFiles  bool   `json:"show_hidden_files"`
	ShowIgnoredFiles bool   `json:"show_ignored_files"`
	RevealActiveFile bool   `json:"reveal_active_file"`
	OpenOn           string `json:"open_on"`
	WordWrap         bool   `json:"word_wrap"`
}

type ToolDiffsPreferences struct {
	Layout       string `json:"layout"`
	WordWrap     bool   `json:"word_wrap"`
	DefaultScope string `json:"default_scope"`
}

type ToolHistoryPreferences struct {
	ShowGraph          bool   `json:"show_graph"`
	DefaultRef         string `json:"default_ref"`
	DateFormat         string `json:"date_format"`
	SingleClickPreview bool   `json:"single_click_preview"`
}

type ToolSideChatPreferences struct {
	OpenAfterCreate    bool `json:"open_after_create"`
	ConfirmBeforeClose bool `json:"confirm_before_close"`
}

type ToolBrowserPreferences struct {
	HomePage        string `json:"home_page"`
	RestoreLastPage bool   `json:"restore_last_page"`
	ExternalLinks   string `json:"external_links"`
}

type ToolTerminalPreferences struct {
	OptionAsMeta     bool `json:"option_as_meta"`
	CopyOnSelection  bool `json:"copy_on_selection"`
	Bell             bool `json:"bell"`
	ShellIntegration bool `json:"shell_integration"`
}

type ToolPreferences struct {
	Files    ToolFilesPreferences    `json:"files"`
	Diffs    ToolDiffsPreferences    `json:"diffs"`
	History  ToolHistoryPreferences  `json:"history"`
	SideChat ToolSideChatPreferences `json:"side_chat"`
	Browser  ToolBrowserPreferences  `json:"browser"`
	Terminal ToolTerminalPreferences `json:"terminal"`
}

type NotificationPreferences struct {
	Enabled        bool `json:"enabled"`
	SessionDone    bool `json:"session_done"`
	ApprovalNeeded bool `json:"approval_needed"`
	Errors         bool `json:"errors"`
	// Messages in the IM: direct ones, mentions with replies in the owner's threads, all others, and
	// whether channels mirrored from Slack do any of it.
	DirectMessages  bool `json:"direct_messages"`
	Mentions        bool `json:"mentions"`
	ChannelMessages bool `json:"channel_messages"`
	SlackChannels   bool `json:"slack_channels"`
}

// Wants tells whether a session's notification of this kind is shown, as attentionKindEnabled does in
// packages/shared/src/attention.ts.
func (p NotificationPreferences) Wants(kind string) bool {
	switch kind {
	case "turn-completed":
		return p.Enabled && p.SessionDone
	case "approval", "question":
		return p.Enabled && p.ApprovalNeeded
	}
	return p.Enabled && p.Errors
}

// DefaultNotificationPreferences matches DEFAULT_NOTIFICATION_PREFERENCES in packages/shared/src/model.ts.
func DefaultNotificationPreferences() NotificationPreferences {
	return NotificationPreferences{Enabled: true, SessionDone: true, ApprovalNeeded: true, Errors: true, DirectMessages: true, Mentions: true, SlackChannels: true}
}

type TerminalPreferences struct {
	FontFamily      string  `json:"font_family"`
	FontSize        int     `json:"font_size"`
	LineHeight      float64 `json:"line_height"`
	CursorStyle     string  `json:"cursor_style"`
	CursorBlink     bool    `json:"cursor_blink"`
	ScrollbackLines int     `json:"scrollback_lines"`
	Shell           string  `json:"shell"`
	StartDirectory  string  `json:"start_directory"`
}

type ExternalEditor struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	Command string   `json:"command"`
	Args    []string `json:"args"`
}

// SystemConfig matches @gian/shared SystemConfig wire schema verbatim.
type SystemConfig struct {
	Translation            TranslationPreferences `json:"translation"`
	Host                   string                 `json:"host"`
	Port                   int                    `json:"port"`
	WorkspaceRoot          string                 `json:"workspace_root"`
	AppearanceMode         string                 `json:"appearance_mode"`
	SkinLight              string                 `json:"skin_light"`
	SkinDark               string                 `json:"skin_dark"`
	SidebarTranslucency    *string                `json:"sidebar_translucency,omitempty"`
	Theme                  string                 `json:"theme"`
	Accent                 string                 `json:"accent"`
	SystemLightTheme       string                 `json:"system_light_theme"`
	ConversationLinkTarget string                 `json:"conversation_link_target"`
	FrameOpacity           *int                   `json:"frame_opacity,omitempty"`
	CustomTheme            *CustomTheme           `json:"custom_theme,omitempty"`
	WindowGradient         *bool                  `json:"window_gradient,omitempty"`
	RailScrims             RailScrims             `json:"rail_scrims,omitempty"`
	// AppTheme is the one theme for light and dark (app_theme.go); empty while
	// two different themes wait for a window to say which mode it shows.
	AppTheme    string       `json:"app_theme,omitempty"`
	SavedThemes []SavedTheme `json:"saved_themes"`
	ThemeNote   *ThemeNote   `json:"theme_note,omitempty"`
	// ThemeRev grows with every change of the appearance, so that a window can
	// tell an older answer from a newer event.
	ThemeRev            int                     `json:"theme_rev,omitempty"`
	AssistantsEnabled   bool                    `json:"assistants_enabled"`
	Density             string                  `json:"density"`
	FontScaleChrome     string                  `json:"font_scale_chrome"`
	FontScaleChat       string                  `json:"font_scale_chat"`
	FontScaleCode       string                  `json:"font_scale_code"`
	ChatFontSize        float64                 `json:"chat_font_size"`
	ChatFontFamily      string                  `json:"chat_font_family"`
	Shortcuts           map[string]string       `json:"shortcuts"`
	Keymap              KeymapPreferences       `json:"keymap"`
	Layout              LayoutPreferences       `json:"layout"`
	Tools               ToolPreferences         `json:"tools"`
	Notifications       NotificationPreferences `json:"notifications"`
	Terminal            TerminalPreferences     `json:"terminal"`
	Locale              string                  `json:"locale"`
	DefaultClaudeModel  string                  `json:"default_claude_model"`
	DefaultClaudeEffort string                  `json:"default_claude_effort"`
	DefaultCodexModel   string                  `json:"default_codex_model"`
	DefaultCodexEffort  string                  `json:"default_codex_effort"`
	AuthUsername        string                  `json:"auth_username"`
	ExternalEditors     []ExternalEditor        `json:"external_editors"`
	OpenApps            map[string]string       `json:"open_apps"`
}

// The default chat text size, and the one from 0.7.0 to 0.8.4, which older
// installs have written out in their settings (sqlite.AdoptChatFontDefault).
const (
	DefaultChatFontSize         = 15
	PreviousDefaultChatFontSize = 17.5
)

// DefaultSystemConfig returns canonical 0.8.0 SystemConfig defaults matching @gian/shared.
func DefaultSystemConfig(host string, port int) SystemConfig {
	if host == "" {
		host = "127.0.0.1"
	}
	if port <= 0 {
		port = 8990
	}
	return SystemConfig{
		Translation: TranslationPreferences{
			SendingLanguage: "en",
			ReadingLanguage: "zh-CN",
			AgentID:         "",
			Model:           "",
		},
		Host:                   host,
		Port:                   port,
		WorkspaceRoot:          "~/Coding",
		AppearanceMode:         DefaultAppearanceMode,
		SkinLight:              DefaultLightSkin,
		SkinDark:               DefaultDarkSkin,
		AppTheme:               AppThemeDefault,
		SavedThemes:            []SavedTheme{},
		SidebarTranslucency:    nil,
		Theme:                  "system",
		Accent:                 "ember",
		SystemLightTheme:       "warm",
		ConversationLinkTarget: "system",
		FrameOpacity:           nil,
		AssistantsEnabled:      true,
		Density:                "cozy",
		FontScaleChrome:        "md",
		FontScaleChat:          "md",
		FontScaleCode:          "md",
		ChatFontSize:           DefaultChatFontSize,
		ChatFontFamily:         "system",
		Shortcuts:              map[string]string{},
		Keymap: KeymapPreferences{
			Preset:   "default",
			Bindings: map[string]*string{},
		},
		Layout: LayoutPreferences{
			SidebarWidth:          272,
			SidebarStartCollapsed: false,
			MainPanelRatio:        0.5,
			InspectorWidth:        280,
			InspectorAutoOpen:     true,
			RememberSizes:         true,
		},
		Tools: ToolPreferences{
			Files: ToolFilesPreferences{
				CompactFolders:   true,
				ShowHiddenFiles:  false,
				ShowIgnoredFiles: false,
				RevealActiveFile: true,
				OpenOn:           "single-click",
				WordWrap:         true,
			},
			Diffs: ToolDiffsPreferences{
				Layout:       "split",
				WordWrap:     true,
				DefaultScope: "all",
			},
			History: ToolHistoryPreferences{
				ShowGraph:          true,
				DefaultRef:         "current",
				DateFormat:         "relative",
				SingleClickPreview: true,
			},
			SideChat: ToolSideChatPreferences{
				OpenAfterCreate:    true,
				ConfirmBeforeClose: true,
			},
			Browser: ToolBrowserPreferences{
				HomePage:        "",
				RestoreLastPage: true,
				ExternalLinks:   "gian",
			},
			Terminal: ToolTerminalPreferences{
				OptionAsMeta:     true,
				CopyOnSelection:  false,
				Bell:             false,
				ShellIntegration: true,
			},
		},
		Notifications: DefaultNotificationPreferences(),
		Terminal: TerminalPreferences{
			FontFamily:      "jetbrains-mono",
			FontSize:        13,
			LineHeight:      1.2,
			CursorStyle:     "block",
			CursorBlink:     true,
			ScrollbackLines: 5000,
			Shell:           "",
			StartDirectory:  "context",
		},
		Locale:          "en",
		ExternalEditors: []ExternalEditor{},
		OpenApps:        map[string]string{},
	}
}

// Workspace is the internal persistence record for a registered local workspace.
type Workspace struct {
	ID        string
	Name      string
	Path      string
	SortOrder int
	Hidden    bool
	Pinned    bool
	Revision  int
	CreatedAt string
	UpdatedAt string
}

// WorkspaceWire matches @gian/shared runtime-contracts.ts isWorkspace verbatim.
type WorkspaceWire struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Path      string `json:"path"`
	SortOrder int    `json:"sort_order"`
	Hidden    int    `json:"hidden"`
	Pinned    int    `json:"pinned"`
	CreatedAt string `json:"created_at"`
	UpdatedAt string `json:"updated_at"`
}

// ToWire converts a Workspace record into the exact @gian/shared wire DTO.
func (w Workspace) ToWire() WorkspaceWire {
	hidden := 0
	if w.Hidden {
		hidden = 1
	}
	pinned := 0
	if w.Pinned {
		pinned = 1
	}
	return WorkspaceWire{
		ID:        w.ID,
		Name:      w.Name,
		Path:      w.Path,
		SortOrder: w.SortOrder,
		Hidden:    hidden,
		Pinned:    pinned,
		CreatedAt: NormalizeTimestamp(w.CreatedAt),
		UpdatedAt: NormalizeTimestamp(w.UpdatedAt),
	}
}

// Agent is the internal persistence record for a configured Agent.
type Agent struct {
	ID          string
	Name        string
	PluginID    string
	Executor    string
	Enabled     bool
	HomeMode    string
	HomePath    string
	RuntimeJSON string
	ConfigJSON  string
	LaunchJSON  string
	SortOrder   int
	CreatedAt   string
	UpdatedAt   string
}

// AgentProxyDefaultsWire matches @gian/shared AgentProxyDefaults.
type AgentProxyDefaultsWire struct {
	Model    string         `json:"model"`
	Thinking string         `json:"thinking"`
	Mode     string         `json:"mode"`
	Options  map[string]any `json:"options"`
}

// AgentCliStatusWire matches @gian/shared AgentCliStatus.
type AgentCliStatusWire struct {
	State   string  `json:"state"`
	Path    *string `json:"path"`
	Version *string `json:"version"`
	Source  *string `json:"source"`
}

// AgentProxyStatusWire matches @gian/shared AgentProxyStatus.
type AgentProxyStatusWire struct {
	State    string                 `json:"state"`
	Path     *string                `json:"path"`
	Version  *string                `json:"version"`
	Source   *string                `json:"source"`
	Defaults AgentProxyDefaultsWire `json:"defaults"`
}

// AgentHomeBindingWire matches @gian/shared AgentHomeBinding.
type AgentHomeBindingWire struct {
	Kind string `json:"kind"`
	Path string `json:"path"`
}

// AgentRuntimeBindingWire matches @gian/shared AgentRuntimeBinding.
type AgentRuntimeBindingWire struct {
	Kind string `json:"kind"`
	Path string `json:"path,omitempty"`
}

// AgentLaunchEnvEntryWire describes one user-configured environment variable in
// GET responses. Secret entries report HasValue instead of Value.
type AgentLaunchEnvEntryWire struct {
	Key      string `json:"key"`
	Value    string `json:"value,omitempty"`
	Secret   bool   `json:"secret"`
	HasValue *bool  `json:"hasValue,omitempty"`
}

// AgentLaunchConfigWire is the redacted public view of an agent's custom launch
// arguments and environment variables (BE-1).
type AgentLaunchConfigWire struct {
	Supported     bool                      `json:"supported"`
	CustomArgs    []string                  `json:"customArgs"`
	Env           []AgentLaunchEnvEntryWire `json:"env"`
	CustomEnv     map[string]string         `json:"customEnv"`
	SecretEnvKeys []string                  `json:"secretEnvKeys"`
	SecretBackend string                    `json:"secretBackend,omitempty"`
}

// UserAgentStatusWire matches @gian/shared UserAgentStatus (agents.ts:91)
// and intentionally strips internal runtime_json / config_json / launch_json persistence columns.
type UserAgentStatusWire struct {
	ID                  string                   `json:"id"`
	Name                string                   `json:"name"`
	PluginID            string                   `json:"pluginId"`
	Proxy               *string                  `json:"proxy"`
	Enabled             bool                     `json:"enabled"`
	Home                *AgentHomeBindingWire    `json:"home"`
	Runtime             *AgentRuntimeBindingWire `json:"runtime,omitempty"`
	CLIPath             *string                  `json:"cliPath"`
	Defaults            AgentProxyDefaultsWire   `json:"defaults"`
	Launch              *AgentLaunchConfigWire   `json:"launch,omitempty"`
	RunningSessionCount int                      `json:"runningSessionCount"`
	ProxyName           string                   `json:"proxyName"`
	Ready               bool                     `json:"ready"`
	CLI                 AgentCliStatusWire       `json:"cli"`
	Plugin              AgentProxyStatusWire     `json:"plugin"`
	RuntimeProfile      any                      `json:"runtimeProfile"`
	OfficialInstallURL  string                   `json:"officialInstallUrl"`
}

// Product executor display metadata for all bundled proxies.
var productExecutorNames = map[string]struct {
	Proxy      string
	ProxyName  string
	InstallURL string
}{
	"claude":              {Proxy: "claude", ProxyName: "Claude Code", InstallURL: "https://docs.anthropic.com/en/docs/claude-code"},
	"codex":               {Proxy: "codex", ProxyName: "Codex", InstallURL: "https://github.com/openai/codex"},
	"kimi":                {Proxy: "kimi", ProxyName: "Kimi Code", InstallURL: "https://github.com/MoonshotAI/kimi-cli"},
	"io.minimax.code":     {ProxyName: "MiniMax Code", InstallURL: "https://www.npmjs.com/package/@minimax-ai/code"},
	"grok":                {Proxy: "grok", ProxyName: "Grok CLI", InstallURL: "https://x.ai/cli"},
	"works.earendil.pi":   {Proxy: "pi", ProxyName: "Pi", InstallURL: "https://github.com/RichToyo/Gian-Proxies"},
	"ai.deepseek.harness": {Proxy: "dsh", ProxyName: "DeepSeek Harness", InstallURL: "https://github.com/RichToyo/Gian-Proxies"},
	"com.zhipu.zcode":     {Proxy: "zcode", ProxyName: "ZCode", InstallURL: "https://github.com/RichToyo/Gian-Proxies"},
	"io.gian.antigravity": {Proxy: "antigravity", ProxyName: "Antigravity", InstallURL: "https://github.com/RichToyo/Gian-Proxies"},
}

// ToUserAgentStatus converts an internal Agent persistence row to the public
// UserAgentStatus DTO matching packages/shared/src/agents.ts.
func (a Agent) ToUserAgentStatus() UserAgentStatusWire {
	meta, known := productExecutorNames[a.PluginID]
	var proxyPtr *string
	proxyName := a.PluginID
	installURL := "https://github.com/RichToyo/Gian-Proxies"
	if known {
		if meta.Proxy != "" {
			p := meta.Proxy
			proxyPtr = &p
		}
		proxyName = meta.ProxyName
		installURL = meta.InstallURL
	}
	defaults := AgentProxyDefaultsWire{
		Model:    "",
		Thinking: "",
		Mode:     "",
		Options:  map[string]any{},
	}
	return UserAgentStatusWire{
		ID:        a.ID,
		Name:      a.Name,
		PluginID:  a.PluginID,
		Proxy:     proxyPtr,
		Enabled:   a.Enabled,
		CLIPath:   nil,
		Defaults:  defaults,
		ProxyName: proxyName,
		Ready:     false,
		CLI: AgentCliStatusWire{
			State:   "missing",
			Path:    nil,
			Version: nil,
			Source:  nil,
		},
		Plugin: AgentProxyStatusWire{
			State:    "missing",
			Path:     nil,
			Version:  nil,
			Source:   nil,
			Defaults: defaults,
		},
		RuntimeProfile:     nil,
		OfficialInstallURL: installURL,
	}
}

// Session is the internal persistence record for a coding/subtask/manager session.
// WorkspaceID is nullable (nil represents an Unfiled session, e.g. after workspace deletion).
type Session struct {
	ID                 string
	WorkspaceID        *string
	TaskID             *string
	AgentID            *string
	Executor           string
	Name               *string
	Status             string
	SessionType        string
	ApprovalMode       *string
	Model              *string
	ThinkingEffort     *string
	ServiceTier        *string
	NativeSessionID    *string
	WorktreePath       *string
	WorktreeBranch     *string
	BaseBranch         *string
	WorktreeOutcome    *string
	Summary            *string
	CompletedAt        *string
	ActiveChannel      *string
	Pinned             bool
	PinnedAt           *string
	Archived           bool
	Hidden             bool
	Unread             bool
	FirstUnreadEventID *string
	QuietForOwner      bool
	Later              bool
	LaterAt            *string
	RemindAt           *string
	SortOrder          int
	Revision           int
	CreatedByActorKind *string
	CreatedByActorID   *string
	CreatedAt          string
	UpdatedAt          string
}

// ExecutorConfigStateWire matches @gian/shared ExecutorConfigState.
type ExecutorConfigStateWire struct {
	SchemaVersion int            `json:"schemaVersion"`
	Values        map[string]any `json:"values"`
}

// SessionActionStateWire matches @gian/shared SessionAvailableActions entries.
type SessionActionStateWire struct {
	Enabled bool   `json:"enabled"`
	Reason  string `json:"reason,omitempty"`
}

// SessionWire matches @gian/shared runtime-contracts.ts isSession verbatim.
type SessionWire struct {
	ID                  string                            `json:"id"`
	Name                *string                           `json:"name"`
	Type                string                            `json:"type"`
	TaskID              *string                           `json:"task_id"`
	WorkspaceID         *string                           `json:"workspace_id"`
	AgentID             *string                           `json:"agent_id,omitempty"`
	QuietForOwner       bool                              `json:"quiet_for_owner"`
	Hidden              bool                              `json:"hidden,omitempty"`
	CreatedByActorKind  *string                           `json:"created_by_actor_kind,omitempty"`
	CreatedByActorID    *string                           `json:"created_by_actor_id,omitempty"`
	CreatedBySessionID  *string                           `json:"created_by_session_id,omitempty"`
	Executor            string                            `json:"executor"`
	ProxyPluginID       *string                           `json:"proxy_plugin_id,omitempty"`
	Model               *string                           `json:"model"`
	ApprovalMode        *string                           `json:"approval_mode"`
	ExecutorConfig      ExecutorConfigStateWire           `json:"executor_config"`
	TurnConfig          map[string]any                    `json:"turn_config,omitempty"`
	TurnConfigOptions   []any                             `json:"turn_config_options,omitempty"`
	TurnConfigRevision  *string                           `json:"turn_config_revision,omitempty"`
	NativeConfigOptions []any                             `json:"native_config_options"`
	AvailableActions    map[string]SessionActionStateWire `json:"available_actions,omitempty"`
	ThinkingEffort      *string                           `json:"thinking_effort"`
	ServiceTier         *string                           `json:"service_tier"`
	ActiveChannel       *string                           `json:"active_channel"`
	Status              string                            `json:"status"`
	Archived            int                               `json:"archived"`
	PinnedAt            *string                           `json:"pinned_at"`
	WorkspaceOrder      *int                              `json:"workspace_order,omitempty"`
	Unread              int                               `json:"unread"`
	FirstUnreadEventID  *string                           `json:"first_unread_event_id"`
	LaterAt             *string                           `json:"later_at,omitempty"`
	LaterRemindAt       *string                           `json:"later_remind_at,omitempty"`
	WorktreePath        *string                           `json:"worktree_path"`
	Branch              *string                           `json:"branch"`
	BaseBranch          *string                           `json:"base_branch"`
	WorktreeOutcome     *string                           `json:"worktree_outcome"`
	NativeSessionID     *string                           `json:"native_session_id"`
	Summary             *string                           `json:"summary"`
	CompletedAt         *string                           `json:"completed_at"`
	CreatedAt           string                            `json:"created_at"`
	UpdatedAt           string                            `json:"updated_at"`
}

// ToWire converts a Session persistence record into the exact @gian/shared Session wire DTO.
func (s Session) ToWire() SessionWire {
	archived := 0
	if s.Archived {
		archived = 1
	}
	unread := 0
	if s.Unread {
		unread = 1
	}
	sessType := s.SessionType
	switch sessType {
	case "coding", "subtask", "manager":
	case "pa_bot":
		sessType = "manager"
	case "pa_worker":
		sessType = "subtask"
	default:
		sessType = "coding"
	}
	status := strings.TrimSpace(strings.ToLower(s.Status))
	switch status {
	case "new", "running", "pending", "error", "done":
	case "idle", "completed":
		status = "done"
	case "failed":
		status = "error"
	case "queued":
		status = "pending"
	default:
		status = "new"
	}
	var actorKind *string
	if s.CreatedByActorKind != nil && (*s.CreatedByActorKind == "internal_session" || *s.CreatedByActorKind == "external_controller") {
		v := *s.CreatedByActorKind
		actorKind = &v
	}
	var createdBySessionID *string
	if actorKind != nil && *actorKind == "internal_session" && s.CreatedByActorID != nil {
		raw := strings.TrimSpace(*s.CreatedByActorID)
		if raw != "" && !strings.HasPrefix(raw, "bot:") {
			createdBySessionID = &raw
		}
	}
	var serviceTier *string
	if s.ServiceTier != nil && (*s.ServiceTier == "fast" || *s.ServiceTier == "flex") {
		v := *s.ServiceTier
		serviceTier = &v
	}
	var activeChannel *string
	if s.ActiveChannel != nil && (*s.ActiveChannel == "web" || *s.ActiveChannel == "im") {
		v := *s.ActiveChannel
		activeChannel = &v
	}
	var outcome *string
	if s.WorktreeOutcome != nil && (*s.WorktreeOutcome == "merged" || *s.WorktreeOutcome == "discarded") {
		v := *s.WorktreeOutcome
		outcome = &v
	}
	wsOrder := s.SortOrder
	executor := strings.TrimSpace(s.Executor)
	var proxyPluginID *string
	switch executor {
	case "pi":
		executor = "works.earendil.pi"
		p := executor
		proxyPluginID = &p
	case "dsh":
		p := "ai.deepseek.harness"
		proxyPluginID = &p
	case "zcode":
		p := "com.zhipu.zcode"
		proxyPluginID = &p
	case "antigravity", "agy":
		executor = "io.gian.antigravity"
		p := "io.gian.antigravity"
		proxyPluginID = &p
	case "claude", "codex", "kimi", "grok":
		p := executor
		proxyPluginID = &p
	default:
		if executor == "" {
			executor = "claude"
			p := "claude"
			proxyPluginID = &p
		} else if strings.Contains(executor, ".") {
			p := executor
			proxyPluginID = &p
		} else {
			// Bare unknown executor alias: keep valid plugin-id format so isSessionExecutorIdentity passes.
			p := "legacy." + executor
			executor = p
			proxyPluginID = &p
		}
	}
	return SessionWire{
		ID:                 s.ID,
		Name:               s.Name,
		Type:               sessType,
		TaskID:             s.TaskID,
		WorkspaceID:        s.WorkspaceID,
		AgentID:            s.AgentID,
		QuietForOwner:      s.QuietForOwner,
		Hidden:             s.Hidden,
		CreatedByActorKind: actorKind,
		CreatedByActorID:   s.CreatedByActorID,
		CreatedBySessionID: createdBySessionID,
		Executor:           executor,
		ProxyPluginID:      proxyPluginID,
		Model:              s.Model,
		ApprovalMode:       s.ApprovalMode,
		ExecutorConfig: ExecutorConfigStateWire{
			SchemaVersion: 1,
			Values:        map[string]any{},
		},
		NativeConfigOptions: []any{},
		ThinkingEffort:      s.ThinkingEffort,
		ServiceTier:         serviceTier,
		ActiveChannel:       activeChannel,
		Status:              status,
		Archived:            archived,
		PinnedAt:            NormalizeTimestampPtr(s.PinnedAt),
		WorkspaceOrder:      &wsOrder,
		Unread:              unread,
		FirstUnreadEventID:  s.FirstUnreadEventID,
		LaterAt:             NormalizeTimestampPtr(s.LaterAt),
		LaterRemindAt:       NormalizeTimestampPtr(s.RemindAt),
		WorktreePath:        s.WorktreePath,
		Branch:              s.WorktreeBranch,
		BaseBranch:          s.BaseBranch,
		WorktreeOutcome:     outcome,
		NativeSessionID:     s.NativeSessionID,
		Summary:             s.Summary,
		CompletedAt:         NormalizeTimestampPtr(s.CompletedAt),
		CreatedAt:           NormalizeTimestamp(s.CreatedAt),
		UpdatedAt:           NormalizeTimestamp(s.UpdatedAt),
	}
}

// InboxItemPublic matches packages/shared/src/inbox.ts InboxItemPublic verbatim (P1-20).
type InboxItemPublic struct {
	ID         string          `json:"id"`
	SourceKind string          `json:"source_kind"`
	Status     string          `json:"status"`
	Generation int             `json:"generation"`
	Revision   int             `json:"revision"`
	Unread     bool            `json:"unread"`
	ReadAt     *string         `json:"read_at"`
	Title      string          `json:"title"`
	Summary    string          `json:"summary"`
	Target     json.RawMessage `json:"target"`
	Display    json.RawMessage `json:"display"`
	Actions    []string        `json:"actions"`
	CreatedAt  string          `json:"created_at"`
	UpdatedAt  string          `json:"updated_at"`
	ClosedAt   *string         `json:"closed_at"`
}

// InboxSyncSnapshot matches packages/shared/src/inbox.ts InboxSyncSnapshot verbatim.
type InboxSyncSnapshot struct {
	InboxRevision int               `json:"inbox_revision"`
	PendingCount  int               `json:"pending_count"`
	Items         []InboxItemPublic `json:"items"`
	Truncated     bool              `json:"truncated"`
}

// ConsistentSnapshot captures a single SQLite read-transaction view of Host state
// for atomic state_sync assembly (P1-3, P1-20).
type ConsistentSnapshot struct {
	Config     SystemConfig
	Workspaces []Workspace
	Sessions   []Session
	AgentCount int
	Inbox      InboxSyncSnapshot
}

type SearchDocument struct {
	DocumentID   string `json:"document_id"`
	Kind         string `json:"kind"`
	WorkspaceID  string `json:"workspace_id,omitempty"`
	SessionID    string `json:"session_id,omitempty"`
	TurnID       string `json:"turn_id,omitempty"`
	Title        string `json:"title"`
	Body         string `json:"body"`
	Normalized   string `json:"normalized"`
	TextRevision string `json:"text_revision"`
	UpdatedAt    string `json:"updated_at"`
}

type SearchQuery struct {
	Query       string
	Kinds       []string
	WorkspaceID string
	Limit       int
}

type SearchHit struct {
	DocumentID  string  `json:"document_id"`
	Kind        string  `json:"kind"`
	WorkspaceID string  `json:"workspace_id,omitempty"`
	SessionID   string  `json:"session_id,omitempty"`
	TurnID      string  `json:"turn_id,omitempty"`
	Title       string  `json:"title"`
	Snippet     string  `json:"snippet"`
	Rank        float64 `json:"rank"`
}
