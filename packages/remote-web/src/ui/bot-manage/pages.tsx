/**
 * Bot management pages (wire.bot_management_v1): the list of bots, one
 * bot's page (Activity, Settings, Memory, Connectors) and New bot. Wide and
 * mid layouts show them in the main card; narrow layouts as full pages.
 * Only reachable when the Host negotiated management: older Hosts never
 * show an entry point.
 */

import { useEffect, useState, type ReactNode } from 'react';
import { MessageSquare, Plus } from 'lucide-react';
import type { RemoteBot } from '@gian/remote-protocol';
import { botsState } from '../../controller/bots.js';
import type { BotTab } from '../../controller/types.js';
import { useT } from '../../i18n/index.js';
import { ConnectionBanner } from '../banners.js';
import { useRemoteActions, useRemoteState } from '../controller-context.js';
import { BotAvatar, BotPill } from '../bots.js';
import { formatRelativeTime } from '../format.js';
import { HeaderButton, PageHeader } from '../page.js';
import { useViewportMode } from '../viewport.js';
import { BotActivity, PauseButton } from './activity.js';
import { BotConnectors } from './connectors.js';
import { BotMemory } from './memory.js';
import { BotPicker, BotStateWord, BotTabs, ErrorNote, InlineConfirm, Section, useBotCommand, useBotErrorText, useBotManagement, useBotQuery } from './common.js';
import { BotSettingsFields, botBusy, settingsChanges, settingsValue, type BotSettingsValue } from './settings-form.js';

/** Main card (wide, mid) or full page (narrow) around a management page. */
function Frame({ page, header, children }: { page: string; header: ReactNode; children: ReactNode }) {
  const state = useRemoteState();
  const mode = useViewportMode();
  if (mode === 'narrow') {
    return (
      <div className="rw-page" data-page={page}>
        {header}
        <ConnectionBanner connection={state.connection} />
        <div className="rw-page-scroll"><div className="rw-page-body rw-bm-body">{children}</div></div>
      </div>
    );
  }
  return (
    <main className="main" data-page={page}>
      {header}
      <ConnectionBanner connection={state.connection} />
      <div className="main-scroll"><div className="rw-page-body rw-bm-body">{children}</div></div>
    </main>
  );
}

/** Back from the list: the rail on phones, the chat elsewhere. */
function useLeave(): () => void {
  const actions = useRemoteActions();
  const mode = useViewportMode();
  return () => {
    if (mode === 'narrow') actions.openMobilePage('rail');
    else actions.backToChat();
  };
}

export function BotsListPage() {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const leave = useLeave();
  const { online } = useBotManagement();
  const bots = botsState(state);
  return (
    <Frame page="bots" header={(
      <PageHeader title={t('botm.list.title')}
        leading={<HeaderButton icon="back" label={t('shell.back')} onClick={leave} />}
        trailing={bots.enabled && (
          <button type="button" className="btn sm primary rw-bm-new" disabled={!online} onClick={() => actions.openNewBot?.()}>
            <Plus size={14} aria-hidden />{t('botm.new.title')}
          </button>
        )} />
    )}>
      {!bots.enabled && bots.status === 'ready' && <p className="rw-card-hint rw-bm-off">{t('botm.list.off')}</p>}
      {bots.enabled && bots.bots.length === 0 && <p className="rw-card-hint rw-bm-off">{t('botm.list.empty')}</p>}
      {bots.bots.length > 0 && (
        <ul className="rw-bm-cards" aria-label={t('botm.list.title')}>
          {bots.bots.map(bot => <BotCard key={bot.id} bot={bot} />)}
        </ul>
      )}
    </Frame>
  );
}

function BotCard({ bot }: { bot: RemoteBot }) {
  const t = useT();
  const actions = useRemoteActions();
  return (
    <li>
      <button type="button" className="rw-bm-card" data-bot-id={bot.id} onClick={() => actions.openBot?.(bot.id, 'activity', 'bots')}>
        <BotAvatar bot={bot} size={32} />
        <span className="rw-bm-card-main">
          <span className="rw-bm-card-top">
            <span className="rw-bm-card-name">{bot.name}</span>
            <BotStateWord bot={bot} besidePill />
          </span>
          <span className="rw-bm-card-sub">
            {bot.agent?.name ?? t('botm.noAgent')}
            {bot.last_activity_at !== null && <> · {formatRelativeTime(bot.last_activity_at)}</>}
          </span>
          <BotPill bot={bot} inline />
        </span>
      </button>
    </li>
  );
}

export function BotPage() {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const mode = useViewportMode();
  const leave = useLeave();
  const view = state.view.kind === 'bot' ? state.view : null;
  const bots = botsState(state);
  const bot = view ? bots.bots.find(item => item.id === view.botId) ?? null : null;
  const detail = bot ? bots.details[bot.id] : undefined;
  useEffect(() => {
    if (bot) actions.readBotDetail?.(bot.id);
  }, [actions, bot?.id, bots.revision]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!view) return null;
  const back = () => {
    if (view.from === 'bots') actions.openBots?.();
    else if (view.from === 'chat' && bot?.session_id) actions.selectSession(bot.session_id);
    else leave();
  };
  const header = (
    <PageHeader
      title={bot
        ? <BotPicker bot={bot} bots={bots.bots} onPick={id => actions.openBot?.(id, view.tab, view.from)} />
        : t('botm.gone.title')}
      subtitle={bot ? <span className="rw-bm-head-sub">{bot.agent?.name ?? t('botm.noAgent')}</span> : undefined}
      leading={<HeaderButton icon="back" label={t('shell.back')} onClick={back} />}
      trailing={bot?.session_id ? (
        mode === 'narrow' ? (
          <button type="button" className="rw-head-btn" title={t('botm.openChat')} aria-label={t('botm.openChat')}
            onClick={() => { actions.selectSession(bot.session_id!); actions.openMobilePage('chat'); }}>
            <MessageSquare size={16} aria-hidden />
          </button>
        ) : (
          <button type="button" className="btn sm secondary" onClick={() => actions.selectSession(bot.session_id!)}>{t('botm.openChat')}</button>
        )
      ) : undefined}
    />
  );
  if (!bot) {
    return (
      <Frame page="bot" header={header}>
        <p className="rw-card-hint rw-bm-off">{t('botm.gone.text')}</p>
      </Frame>
    );
  }
  const panelId = `rw-bm-panel-${view.tab}`;
  return (
    <Frame page="bot" header={header}>
      <BotTabs tab={view.tab} panelId={panelId} onTab={tab => actions.openBot?.(bot.id, tab, view.from)} />
      <div role="tabpanel" id={panelId} aria-labelledby={`rw-bm-tab-${view.tab}`} className="rw-bm-panel" tabIndex={-1}>
        {bot.state === 'not_ready' && <p className="session-banner rw-warn rw-bm-banner" role="status">{t('botm.notReady')}</p>}
        <TabBody tab={view.tab} bot={bot} detail={detail} />
      </div>
    </Frame>
  );
}

function TabBody({ tab, bot, detail }: { tab: BotTab; bot: RemoteBot; detail: ReturnType<typeof botsState>['details'][string] | undefined }) {
  switch (tab) {
    case 'settings': return <BotSettingsTab key={bot.id} bot={bot} working={detail?.working ?? false} />;
    case 'memory': return <BotMemory key={bot.id} bot={bot} />;
    case 'connectors': return <BotConnectors key={bot.id} bot={bot} />;
    default: return <BotActivity bot={bot} detail={detail} />;
  }
}

function BotSettingsTab({ bot, working }: { bot: RemoteBot; working: boolean }) {
  const t = useT();
  const command = useBotCommand();
  const errorText = useBotErrorText();
  const { online } = useBotManagement();
  const query = useBotQuery('bots.settings', { bot_id: bot.id }, bot.id);
  const [base, setBase] = useState<BotSettingsValue | null>(null);
  const [value, setValue] = useState<BotSettingsValue | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [notice, setNotice] = useState<'saved' | 'starting' | null>(null);
  // A fresh read replaces the form only while the owner has not edited it.
  useEffect(() => {
    if (!query.data) return;
    const next = settingsValue(query.data);
    setBase(next);
    setValue(current => (current && base && Object.keys(settingsChanges(base, current)).length > 0 ? current : next));
  }, [query.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const changes = base && value ? settingsChanges(base, value) : {};
  const dirty = Object.keys(changes).length > 0;
  const valid = value !== null && value.name.trim() !== '';
  const busy = botBusy(bot, working);
  const save = () => {
    if (!value || !dirty) return;
    setSaving(true);
    setSaveError(null);
    setNotice(null);
    // workspace_id cannot be cleared on the wire; null never differs from a set value here.
    const { workspace_id, ...rest } = changes;
    command('bots.update', { bot_id: bot.id, ...rest, ...(workspace_id ? { workspace_id } : {}) }).then(
      (receipt) => { setBase(value); setNotice(receipt.conversation_ready ? 'saved' : 'starting'); query.reload(); },
      setSaveError,
    ).finally(() => setSaving(false));
  };
  return (
    <>
      <Section title={t('botm.tab.settings')} testId="rw-bm-settings">
        {query.error !== null && <ErrorNote onRetry={query.reload}>{errorText(query.error)}</ErrorNote>}
        {!value && query.error === null && <span className="rw-bm-muted" role="status">{t('botm.loading')}</span>}
        {value && (
          <>
            <BotSettingsFields value={value} seed={bot.id} agentLocked={busy} disabled={saving}
              onChange={next => { setValue(next); setNotice(null); }} />
            {saveError !== null && <ErrorNote>{errorText(saveError)}</ErrorNote>}
            {notice && <span className="rw-bm-saved" role="status">{t(notice === 'saved' ? 'botm.saved' : 'botm.savedStarting')}</span>}
            <div className="rw-form-actions">
              <button type="button" className="btn sm ghost" disabled={!dirty || saving} onClick={() => { setValue(base); setSaveError(null); }}>
                {t('botm.reset')}
              </button>
              <button type="button" className="btn sm primary" disabled={!online || !dirty || !valid || saving} onClick={save}>
                {saving ? t('botm.saving') : t('botm.save')}
              </button>
            </div>
          </>
        )}
      </Section>
      <DangerZone bot={bot} />
    </>
  );
}

/** Pause / Resume, and Delete (soft: the history stays) after confirming. */
function DangerZone({ bot }: { bot: RemoteBot }) {
  const t = useT();
  const actions = useRemoteActions();
  const command = useBotCommand();
  const errorText = useBotErrorText();
  const { online } = useBotManagement();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const remove = () => {
        setBusy(true);
    setError(null);
    command('bots.delete', { bot_id: bot.id }).then(
      () => actions.openBots?.(),
      (caught) => { setError(caught); setBusy(false); },
    );
  };
  return (
    <Section title={t('botm.danger.title')} testId="rw-bm-danger">
      <div className="rw-card-row">
        <p className="rw-card-hint">{t(bot.state === 'paused' ? 'botm.danger.resumeHint' : 'botm.danger.pauseHint')}</p>
        <PauseButton bot={bot} disabled={!online} />
      </div>
      {confirming ? (
        <InlineConfirm testId="rw-bm-delete-confirm" busy={busy} confirmLabel={t('botm.delete')}
          text={t('botm.deleteConfirm', { name: bot.name })} onCancel={() => setConfirming(false)} onConfirm={remove} />
      ) : (
        <div className="rw-card-row">
          <p className="rw-card-hint">{t('botm.danger.deleteHint')}</p>
          <button type="button" className="btn sm danger-ghost" disabled={!online} onClick={() => setConfirming(true)}>{t('botm.delete')}</button>
        </div>
      )}
      {error !== null && <ErrorNote>{errorText(error)}</ErrorNote>}
    </Section>
  );
}

export function NewBotPage() {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const command = useBotCommand();
  const errorText = useBotErrorText();
  const { online } = useBotManagement();
  const leave = useLeave();
  const firstAgent = state.catalog?.agents.find(agent => agent.readiness === 'ready')?.id ?? '';
  const [value, setValue] = useState<BotSettingsValue>({
    name: '', instructions: '', agent_id: firstAgent, model_id: null, effort: null, icon: 'bot', color: 'plum',
    workspace_id: state.catalog?.workspaces[0]?.id ?? null,
  });
  const [seed] = useState(() => `new-${Math.random().toString(36).slice(2)}`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // The catalog can arrive after the page opened.
  useEffect(() => {
    if (!value.agent_id && firstAgent) setValue(current => ({ ...current, agent_id: firstAgent }));
    if (value.workspace_id === null && state.catalog?.workspaces[0]) {
      setValue(current => ({ ...current, workspace_id: state.catalog!.workspaces[0]!.id }));
    }
  }, [firstAgent, state.catalog]); // eslint-disable-line react-hooks/exhaustive-deps
  const valid = value.name.trim() !== '' && value.agent_id !== '';
  const create = () => {
    if (!valid) return;
    setBusy(true);
    setError(null);
    command('bots.create', {
      name: value.name.trim(), agent_id: value.agent_id, icon: value.icon, color: value.color,
      ...(value.instructions ? { instructions: value.instructions } : {}),
      ...(value.model_id ? { model_id: value.model_id } : {}), ...(value.effort ? { effort: value.effort } : {}),
      ...(value.workspace_id ? { workspace_id: value.workspace_id } : {}),
    }).then(
      receipt => actions.openBot?.(receipt.bot_id, 'activity', 'bots'),
      (caught) => { setError(caught); setBusy(false); },
    );
  };
  return (
    <Frame page="bot-new" header={(
      <PageHeader title={t('botm.new.title')}
        leading={<HeaderButton icon="back" label={t('shell.back')} onClick={() => (actions.openBots ? actions.openBots() : leave())} />} />
    )}>
      <Section title={t('botm.new.section')} testId="rw-bm-new">
        <p className="rw-card-hint">{t('botm.new.hint')}</p>
        <BotSettingsFields value={value} seed={seed} agentLocked={false} disabled={busy} onChange={setValue} />
        {error !== null && <ErrorNote>{errorText(error)}</ErrorNote>}
        <div className="rw-form-actions">
          <button type="button" className="btn sm ghost" disabled={busy} onClick={() => (actions.openBots ? actions.openBots() : leave())}>{t('common.cancel')}</button>
          <button type="button" className="btn sm primary" disabled={!online || !valid || busy} onClick={create}>
            {busy ? t('botm.new.creating') : t('botm.new.create')}
          </button>
        </div>
      </Section>
    </Frame>
  );
}

/** Which management page the view asks for, if any. */
export function BotManagementView() {
  const state = useRemoteState();
  const { management } = useBotManagement();
  if (!management) return null;
  switch (state.view.kind) {
    case 'bots': return <BotsListPage />;
    case 'bot': return <BotPage />;
    case 'bot-new': return <NewBotPage />;
    default: return null;
  }
}

export function isBotManagementView(kind: string): boolean {
  return kind === 'bots' || kind === 'bot' || kind === 'bot-new';
}
