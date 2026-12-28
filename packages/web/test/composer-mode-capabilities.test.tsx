import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Executor, ProxyModeCapabilities, Session } from '@gian/shared';

import { Composer } from '../src/components/Composer.js';
import { clearComposerCapabilityCaches } from '../src/components/composer/capabilities.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { projectedCatalog } from '../../proxies/antigravity-proxy/test/fixtures/config-options.js';

const CODEX_MODES: ProxyModeCapabilities[] = [
  { id: 'plan', label: 'Plan', description: 'Plan before making changes', isDefault: false },
  { id: 'ask', label: 'Ask', description: 'Ask before each action', isDefault: true },
  { id: 'auto', label: 'Auto', description: 'Approve safe actions', isDefault: false },
  { id: 'custom', label: 'Custom', description: 'Use config.toml permissions', isDefault: false },
  { id: 'full-access', label: 'Full access', description: 'No restrictions', isDefault: false },
  // Unknown id: no i18n key exists, so the advertised label/description render.
  { id: 'yolo', label: 'YOLO everything', description: 'Approve everything, always', isDefault: false },
];

const CLAUDE_MODES: ProxyModeCapabilities[] = [
  { id: 'plan', label: 'Plan', description: 'Plan first', isDefault: false },
  { id: 'ask', label: 'Ask', description: 'Ask first', isDefault: true },
  { id: 'auto', label: 'Auto', description: 'Auto-approve', isDefault: false },
];

const loadProxyCapabilitiesMock = vi.fn();

vi.mock('../src/api.js', () => ({
  loadProxyModels: vi.fn(async (executor: 'claude' | 'codex') => executor === 'codex'
    ? [{
        id: 'gpt-5.6-sol',
        model: 'gpt-5.6-sol',
        displayName: 'GPT-5.6-Sol',
        description: '',
        hidden: false,
        isDefault: true,
        defaultThinking: 'ultra',
        supportedThinking: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      }]
    : [{
        id: 'sonnet',
        model: 'sonnet',
        displayName: 'Sonnet',
        description: '',
        hidden: false,
        isDefault: true,
        defaultEffort: 'high',
        supportedEfforts: ['low', 'medium', 'high'],
      }]),
  loadProxyCapabilities: (...args: unknown[]) => loadProxyCapabilitiesMock(...args),
  loadSlashCommands: vi.fn().mockResolvedValue([]),
  loadSessionSlashCommands: vi.fn().mockResolvedValue([]),
  loadNativeConfig: vi.fn().mockResolvedValue(null),
}));

function makeSession(executor: Executor, overrides: Partial<Session> = {}): Session {
  return {
    id: `session-${executor}`,
    name: executor,
    type: 'coding',
    workspace_id: 'workspace-1',
    executor,
    model: executor === 'codex' ? 'gpt-5.6-sol' : executor === 'claude' ? 'sonnet' : null,
    approval_mode: executor === 'kimi' ? null : 'ask',
    thinking_effort: executor === 'kimi' ? null : executor === 'codex' ? 'ultra' : 'high',
    active_channel: 'web',
    status: 'idle',
    archived: 0,
    worktree_path: null,
    branch: null,
    base_branch: null,
    worktree_outcome: null,
    native_session_id: `native-${executor}`,
    service_tier: null,
    executor_config: { schemaVersion: 1, values: {} },
    native_config_options: [],
    created_at: '2026-07-29T00:00:00.000Z',
    updated_at: '2026-07-29T00:00:00.000Z',
    ...overrides,
  } as Session;
}

function renderComposer(
  session: Session,
  locale: 'en' | 'zh-CN' = 'en',
  extra: { contextPercent?: boolean; tools?: React.ReactNode } = {},
) {
  const callbacks = {
    onSend: vi.fn(),
    onSendSkill: vi.fn(),
    onStop: vi.fn(),
    onQueueAdd: vi.fn(),
    onSetMode: vi.fn(),
    onSetModel: vi.fn(),
    onSetEffort: vi.fn(),
    onSetNativeConfig: vi.fn(),
    onSetTurnConfig: vi.fn(),
    onSetServiceTier: vi.fn(),
  };
  render(
    <LocaleProvider locale={locale}>
      <Composer
        session={session}
        executor={session.executor}
        workspaceId={session.workspace_id}
        disabled={false}
        running={false}
        {...extra}
        {...callbacks}
      />
    </LocaleProvider>,
  );
  return callbacks;
}

describe('Composer mode dropdown from proxy capabilities', () => {
  beforeEach(() => {
    localStorage.clear();
    clearComposerCapabilityCaches();
    loadProxyCapabilitiesMock.mockReset();
  });

  it('maps the real Antigravity projection to independent Model, Thinking and native Mode controls', async () => {
    const catalog = projectedCatalog();
    // This case isolates generic control mapping, not asynchronous resolution.
    loadProxyCapabilitiesMock.mockResolvedValue({ ...catalog, capabilities: { 'catalog.modeSemantics': 1 } });
    const callbacks = renderComposer(makeSession('io.gian.antigravity', {
      model: 'gemini-3.8-flash', thinking_effort: 'high', approval_mode: null,
      turn_config: { model: 'gemini-3.8-flash', thinking: 'high', mode: 'default' },
    }));
    await waitFor(() => expect(screen.getByTestId('composer-model-chip')).toHaveTextContent('Gemini 3.8 Flash'));
    expect(screen.getByTestId('composer-thinking-chip')).toHaveTextContent('High');
    expect(screen.getByTestId('composer-mode-chip')).toHaveTextContent('Default');
    await userEvent.click(screen.getByTestId('composer-thinking-chip'));
    await userEvent.click(await screen.findByText('Low', { selector: '.ui-menu-label' }));
    expect(callbacks.onSetEffort).toHaveBeenCalledWith('low');
    await userEvent.click(screen.getByTestId('composer-mode-chip'));
    await userEvent.click(await screen.findByText('Accept edits', { selector: '.ui-menu-label' }));
    expect(callbacks.onSetTurnConfig).toHaveBeenCalledWith('mode', 'accept-edits');
    expect(callbacks.onSetMode).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('composer-model-chip'));
    expect(screen.queryByText('Gemini 3.8 Flash (High)', { selector: '.ui-menu-label' })).toBeNull();
    await userEvent.click(await screen.findByText('Gemini Fixed', { selector: '.ui-menu-label' }));
    expect(callbacks.onSetModel).toHaveBeenCalledWith('gemini-fixed');
  });

  // NOTE: the mode cache in composer/capabilities.ts is module-level, so this
  // fallback test must run before any test that resolves codex capabilities.
  it('falls back to the built-in codex list while capabilities are unavailable', async () => {
    const user = userEvent.setup();
    loadProxyCapabilitiesMock.mockRejectedValue(new Error('proxy not ready'));
    renderComposer(makeSession('codex'));

    await user.click(screen.getByTestId('composer-mode-chip'));
    expect(await screen.findByText('Ask for approval', { selector: '.ui-menu-label' })).toBeTruthy();
    expect(screen.getByText('Approve for me', { selector: '.ui-menu-label' })).toBeTruthy();
    expect(screen.getByText('Full access', { selector: '.ui-menu-label' })).toBeTruthy();
    expect(screen.getByText('Custom (config.toml)', { selector: '.ui-menu-label' })).toBeTruthy();
    // The hardcoded fallback has no plan mode — it only appears once the
    // proxy capabilities resolve.
    expect(screen.queryByText('Plan', { selector: '.ui-menu-label' })).toBeNull();
  });

  it('renders approval_mode configOptions as composer mode rows', async () => {
    const user = userEvent.setup();
    loadProxyCapabilitiesMock.mockResolvedValue({
      catalogRevision: 'rev-1',
      input: [{ type: 'text' }],
      slashCommands: [],
      configOptions: [{
        id: 'permissionMode',
        displayName: 'Permission mode',
        binding: 'turn',
        role: 'approval_mode',
        control: 'select',
        required: true,
        defaultValue: 'default',
        choices: [
          { value: 'plan', displayName: 'Plan', description: 'Plan first' },
          { value: 'default', displayName: 'Ask', description: 'Ask first' },
          { value: 'bypassPermissions', displayName: 'Skip permission prompts', description: 'Skip prompts' },
        ],
      }],
    });
    renderComposer(makeSession('claude'));

    await user.click(screen.getByTestId('composer-mode-chip'));
    expect(await screen.findByText('Plan', { selector: '.ui-menu-label' })).toBeTruthy();
    expect(screen.getByText('Ask', { selector: '.ui-menu-label' })).toBeTruthy();
    expect(screen.getByText('Skip permission prompts', { selector: '.ui-menu-label' })).toBeTruthy();
  });

  it('routes ungated Claude native modes verbatim, including the auto overlap', async () => {
    const user = userEvent.setup();
    loadProxyCapabilitiesMock.mockResolvedValue({
      catalogRevision: 'rev-claude-native',
      input: [{ type: 'text' }],
      slashCommands: [],
      specialCatalogs: { approvalMode: 'permission_mode' },
      configOptions: [{
        id: 'permission_mode',
        displayName: 'Permission mode',
        binding: 'turn',
        role: 'approval_mode',
        control: 'select',
        required: false,
        defaultValue: 'default',
        choices: ['default', 'acceptEdits', 'bypassPermissions', 'auto', 'dontAsk'].map(value => ({
          value,
          displayName: value,
        })),
      }],
    });
    const callbacks = renderComposer(makeSession('claude', {
      approval_mode: null,
      turn_config: { permission_mode: 'default' },
    }));

    for (const [label, value] of [
      ['Auto', 'auto'],
      ['acceptEdits', 'acceptEdits'],
      ['bypassPermissions', 'bypassPermissions'],
    ] as const) {
      await user.click(screen.getByTestId('composer-mode-chip'));
      expect(screen.queryByText('Plan', { selector: '.ui-menu-label' })).toBeNull();
      await user.click(await screen.findByText(label, { selector: '.ui-menu-label' }));
      expect(callbacks.onSetTurnConfig).toHaveBeenLastCalledWith('permission_mode', value);
      expect(callbacks.onSetMode).not.toHaveBeenCalled();
    }
  });

  it('renders codex capability modes including plan once capabilities resolve', async () => {
    const user = userEvent.setup();
    loadProxyCapabilitiesMock.mockImplementation(async (executor: string) => ({
      protocolVersion: '1',
      models: [],
      slashCommands: [],
      modes: executor === 'codex' ? CODEX_MODES : CLAUDE_MODES,
    }));
    const callbacks = renderComposer(makeSession('codex'));

    await user.click(screen.getByTestId('composer-mode-chip'));
    // Capability list order comes from the proxy; known ids keep their
    // localized composer labels.
    expect(await screen.findByText('Plan', { selector: '.ui-menu-label' })).toBeTruthy();
    expect(screen.getByText('Ask for approval', { selector: '.ui-menu-label' })).toBeTruthy();
    expect(screen.getByText('Approve for me', { selector: '.ui-menu-label' })).toBeTruthy();
    expect(screen.getByText('Custom (config.toml)', { selector: '.ui-menu-label' })).toBeTruthy();
    expect(screen.getByText('Full access', { selector: '.ui-menu-label' })).toBeTruthy();
    // Unknown ids render the proxy-advertised label + description.
    expect(screen.getByText('YOLO everything', { selector: '.ui-menu-label' })).toBeTruthy();
    expect(screen.getByText('Approve everything, always', { selector: '.ui-menu-detail' })).toBeTruthy();

    await user.click(screen.getByText('Plan', { selector: '.ui-menu-label' }).closest('button')!);
    expect(callbacks.onSetMode).toHaveBeenCalledWith('plan');
  });

  it('labels the collapsed codex button from the active mode, plan included', async () => {
    // Codex modes are cached from the previous test; a plan session must show
    // the Plan label instead of the old generic "Approval" fallback.
    renderComposer(makeSession('codex', { approval_mode: 'plan' }));
    await waitFor(() => {
      expect(screen.queryByTestId('composer-mode-chip')?.textContent).toContain('Plan');
    });
  });

  it('renders claude capability modes and keeps the one-shot Bypass row', async () => {
    const user = userEvent.setup();
    renderComposer(makeSession('claude'));

    await user.click(screen.getByTestId('composer-mode-chip'));
    expect(await screen.findByText('Plan', { selector: '.ui-menu-label' })).toBeTruthy();
    expect(screen.getByText('Ask', { selector: '.ui-menu-label' })).toBeTruthy();
    expect(screen.getByText('Auto', { selector: '.ui-menu-label' })).toBeTruthy();
    expect(screen.getByText('Bypass', { selector: '.ui-menu-label' })).toBeTruthy();
  });

  it('keeps English approval hints when the locale prop is legacy zh-CN', async () => {
    const user = userEvent.setup();
    loadProxyCapabilitiesMock.mockImplementation(async (executor: string) => ({
      protocolVersion: '1',
      models: [],
      slashCommands: [],
      modes: executor === 'codex' ? CODEX_MODES : CLAUDE_MODES,
    }));
    renderComposer(makeSession('codex'), 'zh-CN');

    await user.click(screen.getByTestId('composer-mode-chip'));
    expect(await screen.findByText('Always ask to edit external files and use the internet', { selector: '.ui-menu-detail' })).toBeTruthy();
    expect(screen.getByText('Unrestricted access to the internet and any file on your computer', { selector: '.ui-menu-detail' })).toBeTruthy();
    expect(screen.getByText('YOLO everything', { selector: '.ui-menu-label' })).toBeTruthy();
  });

  it('does not auto-render unknown-role turn options', async () => {
    loadProxyCapabilitiesMock.mockResolvedValue({
      catalogRevision: 'rev-runtime',
      input: [{ type: 'text' }, { type: 'localFile' }],
      slashCommands: [],
      configOptions: [{
        id: 'verbosity',
        displayName: 'Verbosity',
        binding: 'turn',
        role: 'custom_verbosity',
        control: 'select',
        required: false,
        defaultValue: 'normal',
        choices: [
          { value: 'quiet', displayName: 'Quiet' },
          { value: 'normal', displayName: 'Normal' },
        ],
      }],
    });
    const callbacks = renderComposer(makeSession('claude'));
    await waitFor(() => {
      expect(screen.queryByText('Verbosity')).toBeNull();
      expect(screen.queryByText('Quiet')).toBeNull();
    });
    expect(callbacks.onSetTurnConfig).not.toHaveBeenCalled();
  });

  it('puts what has no room into the "…" menu: speed first, then effort, the mode and the model last', async () => {
    // jsdom lays nothing out: every option is 100 wide, the row as wide as `room`.
    let room = 260;
    const resized = new Set<() => void>();
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly run: () => void) {}
      observe() { resized.add(this.run); }
      unobserve() { /* noop */ }
      disconnect() { resized.delete(this.run); }
    });
    const offset = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.dataset.option ? 100 : 0; });
    const client = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('composer-options') ? room : 0; });
    const resize = (width: number) => act(() => { room = width; for (const run of [...resized]) run(); });
    try {
      loadProxyCapabilitiesMock.mockResolvedValue(rowCatalog(true));
      const callbacks = renderComposer(makeSession('codex'));
      await screen.findByTestId('composer-more');
      const inRow = () => [...document.querySelectorAll<HTMLElement>('.composer-options > [data-option]')].map(option => option.dataset.option);
      expect(inRow()).toEqual(['model', 'mode']);

      // They work from the menu as from the row.
      await userEvent.click(screen.getByTestId('composer-more'));
      await userEvent.click(screen.getByTestId('composer-more-effort'));
      await userEvent.click(await screen.findByRole('menuitemradio', { name: 'light' }));
      expect(callbacks.onSetEffort).toHaveBeenCalledWith('light');
      await userEvent.click(screen.getByTestId('composer-more'));
      await userEvent.click(screen.getByRole('menuitemcheckbox', { name: 'fast' }));
      expect(callbacks.onSetServiceTier).toHaveBeenCalledWith('fast');

      resize(150);
      expect(inRow()).toEqual(['model']);
      resize(360);
      expect(inRow()).toEqual(['model', 'effort', 'mode']);
      resize(500);
      expect(inRow()).toEqual(['model', 'effort', 'fast', 'mode']);
      expect(screen.queryByTestId('composer-more')).toBeNull();
    } finally {
      offset.mockRestore();
      client.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('shows Fast when the catalog advertises role=fast on a non-codex executor', async () => {
    loadProxyCapabilitiesMock.mockResolvedValue({
      catalogRevision: 'rev-fast',
      input: [{ type: 'text' }],
      slashCommands: [],
      configOptions: [{
        id: 'fast',
        displayName: 'Turbo',
        binding: 'turn',
        role: 'fast',
        control: 'boolean',
        required: false,
        defaultValue: false,
      }],
    });
    const callbacks = renderComposer(makeSession('grok'));
    await userEvent.click(await screen.findByTestId('composer-fast-chip'));
    expect(callbacks.onSetServiceTier).toHaveBeenCalledWith('fast');
  });

  // The row since v0.8.5, as in a conversation without its emoji: "+", formatting, @ and
  // translate first; then the Agent's model, effort, speed (only when it has
  // one) and mode; the context ring; Send on the right.
  const rowCatalog = (withFast: boolean) => ({
    catalogRevision: withFast ? 'rev-row-fast' : 'rev-row-plain',
    input: [{ type: 'text' }, { type: 'localFile' }],
    slashCommands: [],
    specialCatalogs: {
      model: 'model',
      thinking: 'thinking',
      ...(withFast ? { fast: 'fast' } : {}),
      approvalMode: 'approval',
    },
    configOptions: [
      { id: 'model', displayName: 'Model', binding: 'turn', control: 'select', required: false, defaultValue: 'gpt', choices: [{ value: 'gpt', displayName: 'GPT-6.2-Sol' }] },
      { id: 'thinking', displayName: 'Thinking', binding: 'turn', control: 'select', required: false, defaultValue: 'light', choices: [{ value: 'light', displayName: 'Light' }] },
      ...(withFast ? [{ id: 'fast', displayName: 'fast', binding: 'turn', control: 'boolean', required: false, defaultValue: false }] : []),
      { id: 'approval', displayName: 'Approval', binding: 'turn', control: 'select', required: false, defaultValue: 'ask', choices: [{ value: 'ask', displayName: 'Ask' }] },
    ],
  });
  const TOOLS = ['composer-add', 'composer-format', 'composer-translate'];
  const rowOrder = () => [...document.querySelectorAll('.composer-bar :is(button, .context-usage-anchor)')].map(element => (
    element.classList.contains('context-usage-anchor') ? 'context' : element.getAttribute('data-testid') ?? element.getAttribute('aria-label')
  ));
  const openRow = () => renderComposer(
    makeSession('codex', { context_tokens_used: 152_000, context_window_tokens: 400_000 }), 'en',
    { contextPercent: true, tools: <button type="button" data-testid="composer-translate">Translate</button> },
  );

  it('lays out the row for an Agent with a speed option', async () => {
    loadProxyCapabilitiesMock.mockResolvedValue(rowCatalog(true));
    openRow();
    await screen.findByTestId('composer-fast-chip');
    expect(rowOrder()).toEqual([...TOOLS, 'composer-model-chip', 'composer-thinking-chip', 'composer-fast-chip', 'composer-mode-chip', 'context', 'Send']);
    expect(document.querySelector('.context-usage-anchor')).toHaveTextContent('38%');
    // Whose model it is: the Agent's mark stands in the model's button.
    expect(screen.getByTestId('composer-model-chip').querySelector('.composer-option-picture')).not.toBeNull();
    expect(screen.queryByTestId('composer-agent-icon')).toBeNull();
  });

  it('lays out the row for an Agent without a speed option', async () => {
    loadProxyCapabilitiesMock.mockResolvedValue(rowCatalog(false));
    openRow();
    await waitFor(() => expect(loadProxyCapabilitiesMock).toHaveBeenCalled());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    await screen.findByTestId('composer-thinking-chip');
    expect(rowOrder()).toEqual([...TOOLS, 'composer-model-chip', 'composer-thinking-chip', 'composer-mode-chip', 'context', 'Send']);
  });

  it('keeps every approval mode on the normal text treatment', async () => {
    const user = userEvent.setup();
    renderComposer(makeSession('codex', { approval_mode: 'auto' }));
    const approval = screen.getByTestId('composer-mode-chip');
    expect(approval).not.toHaveClass('risky');

    await user.click(approval);
    expect(await screen.findByText('Approve for me', { selector: '.ui-menu-label' })).toBeTruthy();
    expect(document.querySelector('.danger-option')).toBeNull();
  });

  it('does not use the Codex Fast fallback once a catalog without role=fast is ready', async () => {
    loadProxyCapabilitiesMock.mockResolvedValue({
      catalogRevision: 'rev-codex-standard-only',
      input: [{ type: 'text' }],
      slashCommands: [],
      configOptions: [{
        id: 'model',
        displayName: 'Model',
        binding: 'turn',
        role: 'model',
        control: 'select',
        required: false,
        defaultValue: 'gpt-5.6-sol',
        choices: [{ value: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol' }],
      }],
    });
    renderComposer(makeSession('codex'));
    await screen.findByTestId('composer-model-chip');
    expect(screen.queryByTestId('composer-fast-chip')).toBeNull();
  });

  it('clears Fast when the selected model does not satisfy the catalog condition', async () => {
    loadProxyCapabilitiesMock.mockResolvedValue({
      catalogRevision: 'rev-codex-fast-by-model',
      input: [{ type: 'text' }],
      slashCommands: [],
      configOptions: [{
        id: 'model',
        displayName: 'Model',
        binding: 'turn',
        role: 'model',
        control: 'select',
        required: false,
        defaultValue: 'gpt-5.6-sol',
        choices: [
          { value: 'gpt-5.6-sol', displayName: 'Sol' },
          { value: 'gpt-5.6-luna', displayName: 'Luna' },
        ],
      }, {
        id: 'service_tier',
        displayName: 'Fast',
        binding: 'turn',
        role: 'fast',
        control: 'boolean',
        required: false,
        defaultValue: false,
        enabledWhen: [{ optionId: 'model', oneOf: ['gpt-5.6-sol'] }],
      }],
    });
    const callbacks = renderComposer(makeSession('codex', { service_tier: 'fast' }));
    await userEvent.click(await screen.findByTestId('composer-model-chip'));
    await userEvent.click(await screen.findByText('Luna', { selector: '.ui-menu-label' }));
    expect(callbacks.onSetModel).toHaveBeenCalledWith('gpt-5.6-luna');
    expect(callbacks.onSetServiceTier).toHaveBeenCalledWith(null);
  });

  it('hides the attachment button when the catalog only advertises text input', async () => {
    loadProxyCapabilitiesMock.mockResolvedValue({
      catalogRevision: 'rev-text',
      input: [{ type: 'text' }],
      slashCommands: [],
      configOptions: [],
    });
    renderComposer(makeSession('claude'));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Attach files' })).toBeNull();
    });
  });
});
