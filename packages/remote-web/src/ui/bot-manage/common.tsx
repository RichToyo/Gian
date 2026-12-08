/**
 * Shared pieces of the bot management screens (wire.bot_management_v1,
 * docs/remote-bots.md): the command hook, Host errors in words, the inline
 * confirmation every destructive action goes through, the bot picker and
 * the section tabs.
 */

import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import type { BotManagementMethod, RemoteBot } from '@gian/remote-protocol';
import { botPillParts, botStateLabelKey, botsState } from '../../controller/bots.js';
import { mutationsEnabled, type BotCommandParams, type BotCommandResult, type BotTab, type RemoteUiActions } from '../../controller/types.js';
import { useT } from '../../i18n/index.js';
import { useRemoteActions, useRemoteState } from '../controller-context.js';
import { BotAvatar } from '../bots.js';

/** A stable function that runs one management command on the current
 *  controller (the actions object may be re-created between renders). */
export function useBotCommand(): NonNullable<RemoteUiActions['botCommand']> {
  const actions = useRemoteActions();
  const ref = useRef(actions);
  ref.current = actions;
  return useCallback(((method, params, options) => {
    const command = ref.current.botCommand;
    if (!command) return Promise.reject(Object.assign(new Error('bot management is not available'), { code: 'REMOTE_CAPABILITY_DENIED' }));
    return command(method, params, options);
  }) as NonNullable<RemoteUiActions['botCommand']>, []);
}

/** Management is usable: negotiated with this Host and the action exists. */
export function useBotManagement(): { management: boolean; online: boolean } {
  const state = useRemoteState();
  const actions = useRemoteActions();
  return {
    management: botsState(state).management === true && typeof actions.botCommand === 'function',
    online: mutationsEnabled(state.connection),
  };
}

export function errorCodeOf(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  return 'UNKNOWN';
}

/** Outcome not known: the same command (same id, same input) may be retried
 *  to recover its receipt. */
export function outcomeUnknown(error: unknown): boolean {
  const code = errorCodeOf(error);
  return code === 'UNKNOWN_OUTCOME' || code === 'HOST_OFFLINE' || code === 'TIMEOUT';
}

/** A Host error in words: the Host's own message for a precondition (it is
 *  written for the owner), otherwise a sentence for the code. */
export function useBotErrorText(): (error: unknown) => string {
  const t = useT();
  return useCallback((error: unknown) => {
    const code = errorCodeOf(error);
    const message = error instanceof Error ? error.message : '';
    switch (code) {
      case 'PRECONDITION_FAILED': return message || t('botm.error.precondition');
      case 'RESOURCE_NOT_FOUND': return t('botm.error.notFound');
      case 'REMOTE_CAPABILITY_DENIED': return t('botm.error.denied');
      case 'HOST_OFFLINE': return t('botm.error.offline');
      case 'UNKNOWN_OUTCOME': return t('botm.error.unknown');
      default: return message || t('botm.error.generic');
    }
  }, [t]);
}

type QueryState<T> = { data: T | null; error: unknown; loading: boolean };

/**
 * One management read. Reads again when `key` changes, when the Host says
 * the bots changed (bots.list revision) and on reload().
 */
export function useBotQuery<M extends BotManagementMethod>(
  method: M,
  params: BotCommandParams<M> | null,
  key: string,
): QueryState<BotCommandResult<M>> & { reload: () => void } {
  const state = useRemoteState();
  const command = useBotCommand();
  const revision = botsState(state).revision ?? '';
  const [nonce, setNonce] = useState(0);
  const [result, setResult] = useState<QueryState<BotCommandResult<M>>>({ data: null, error: null, loading: params !== null });
  const paramsRef = useRef(params);
  paramsRef.current = params;
  useEffect(() => {
    const current = paramsRef.current;
    if (!current) return;
    let live = true;
    setResult(previous => ({ ...previous, loading: true }));
    command(method, current).then(
      data => { if (live) setResult({ data, error: null, loading: false }); },
      error => { if (live) setResult(previous => ({ data: previous.data, error, loading: false })); },
    );
    return () => { live = false; };
  }, [command, method, key, revision, nonce]);
  const reload = useCallback(() => setNonce(value => value + 1), []);
  return { ...result, reload };
}

/** A destructive action asks first, in place: what happens, then the
 *  action in danger tone and Cancel. */
export function InlineConfirm({ text, confirmLabel, busy = false, onConfirm, onCancel, testId }: {
  text: ReactNode;
  confirmLabel: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  testId?: string;
}) {
  const t = useT();
  const cancelRef = useRef<HTMLButtonElement>(null);
  // Focus lands on Cancel: Enter right after opening never destroys.
  useEffect(() => { cancelRef.current?.focus(); }, []);
  return (
    <div className="rw-confirm rw-bm-confirm" role="alertdialog" aria-label={confirmLabel} data-testid={testId}
      onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); onCancel(); } }}>
      <span className="rw-confirm-text">{text}</span>
      <div className="rw-confirm-actions">
        <button type="button" className="btn sm ghost" ref={cancelRef} onClick={onCancel}>{t('common.cancel')}</button>
        <button type="button" className="btn sm danger" disabled={busy} onClick={onConfirm}>{confirmLabel}</button>
      </div>
    </div>
  );
}

/** The bot's status word (none when idle) in its tone. */
export function BotStateWord({ bot, besidePill = false }: { bot: RemoteBot; besidePill?: boolean }) {
  const t = useT();
  const word = botStateLabelKey(bot);
  if (!word) return null;
  // Beside the Activity pill a paused bot's pill already says Paused.
  if (besidePill && botPillParts(bot)[0]?.key === 'bots.pill.paused') return null;
  const tone = bot.state === 'needs_you' ? 'need' : bot.state === 'working' ? 'work' : bot.state === 'failed' ? 'fail' : 'idle';
  return <span className={`rw-bot-word ${tone}`}>{t(word)}</span>;
}

/** The bot page title: the bot, and a menu to switch to another bot. */
export function BotPicker({ bot, bots, onPick }: { bot: RemoteBot; bots: RemoteBot[]; onPick: (botId: string) => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLElement>('[aria-current="true"], [role="menuitem"]')?.focus();
    const close = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node) && !buttonRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  const onMenuKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === 'Escape') { setOpen(false); buttonRef.current?.focus(); event.preventDefault(); }
    if (event.key === 'ArrowDown') { items[(index + 1) % items.length]?.focus(); event.preventDefault(); }
    if (event.key === 'ArrowUp') { items[(index - 1 + items.length) % items.length]?.focus(); event.preventDefault(); }
  };
  return (
    <span className="rw-bm-picker">
      <button type="button" ref={buttonRef} className="rw-bm-picker-btn" aria-haspopup="menu" aria-expanded={open}
        aria-controls={open ? menuId : undefined} aria-label={t('botm.picker.label', { name: bot.name })}
        onClick={() => setOpen(value => !value)}>
        <BotAvatar bot={bot} size={20} />
        <span className="rw-bm-picker-name">{bot.name}</span>
        {bots.length > 1 && <ChevronDown size={14} aria-hidden />}
      </button>
      {open && bots.length > 1 && (
        <div className="rw-bm-menu" role="menu" id={menuId} ref={menuRef} aria-label={t('botm.picker.menu')} onKeyDown={onMenuKey}>
          {bots.map(item => (
            <button key={item.id} type="button" role="menuitem" className="rw-bm-menu-item"
              aria-current={item.id === bot.id ? 'true' : undefined}
              onClick={() => { setOpen(false); if (item.id !== bot.id) onPick(item.id); }}>
              <BotAvatar bot={item} size={18} />
              <span className="rw-bm-menu-name">{item.name}</span>
              <BotStateWord bot={item} />
            </button>
          ))}
        </div>
      )}
    </span>
  );
}

const TABS: BotTab[] = ['activity', 'settings', 'memory', 'connectors'];

/** Activity, Settings, Memory, Connectors: a tablist (arrow keys move). */
export function BotTabs({ tab, onTab, panelId }: { tab: BotTab; onTab: (tab: BotTab) => void; panelId: string }) {
  const t = useT();
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = TABS.indexOf(tab);
    const next = event.key === 'ArrowRight' ? TABS[(index + 1) % TABS.length]
      : event.key === 'ArrowLeft' ? TABS[(index - 1 + TABS.length) % TABS.length] : null;
    if (!next) return;
    event.preventDefault();
    onTab(next);
    requestAnimationFrame(() => document.getElementById(`rw-bm-tab-${next}`)?.focus());
  };
  return (
    <div className="segm sm rw-bm-tabs" role="tablist" aria-label={t('botm.tabs')} onKeyDown={onKey}>
      {TABS.map(item => (
        <button key={item} id={`rw-bm-tab-${item}`} type="button" role="tab" aria-selected={tab === item}
          aria-controls={panelId} tabIndex={tab === item ? 0 : -1}
          className={`segm-item${tab === item ? ' active' : ''}`} onClick={() => onTab(item)}>
          {t(`botm.tab.${item}`)}
        </button>
      ))}
    </div>
  );
}

/** A section card with a title and optional trailing control. */
export function Section({ title, trailing, children, testId }: { title: string; trailing?: ReactNode; children: ReactNode; testId?: string }) {
  const id = useId();
  return (
    <section className="rw-card rw-bm-section" aria-labelledby={id} data-testid={testId}>
      <div className="rw-card-head">
        <h2 className="rw-card-title" id={id}>{title}</h2>
        {trailing}
      </div>
      {children}
    </section>
  );
}

export function ErrorNote({ children, onRetry }: { children: ReactNode; onRetry?: () => void }) {
  const t = useT();
  return (
    <div className="session-banner rw-danger rw-bm-error" role="alert">
      <span>{children}</span>
      {onRetry && <button type="button" className="btn xs secondary" onClick={onRetry}>{t('botm.retry')}</button>}
    </div>
  );
}
