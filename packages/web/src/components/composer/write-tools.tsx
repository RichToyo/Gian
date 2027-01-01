/** The first buttons of every composer (v0.8.5): "+", formatting, in IM emoji, @; and at the right end Stop and Send. */
import { useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { AtSign, ChevronDown, Languages, Plus, SendHorizontal, Square, Type } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { onStored } from '../../other-pages.js';
import { IconButton, Spinner, useMenuButton, type MenuItem } from '../../ui/index.js';

// ── The formatting row, shown or not: one choice for all places, and it stays ──

const FORMAT_KEY = 'gian.composer.formatting.v1';
const listeners = new Set<() => void>();
let shown: boolean | null = null;
const formatting = (): boolean => {
  if (shown === null) try { shown = localStorage.getItem(FORMAT_KEY) === 'shown'; } catch { shown = false; }
  return shown;
};
export function setFormatting(next: boolean): void {
  shown = next;
  try { localStorage.setItem(FORMAT_KEY, next ? 'shown' : 'hidden'); } catch { /* As long as the window lasts. */ }
  for (const listener of [...listeners]) listener();
}
export function useFormatting(): boolean {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, formatting);
}
/** Another window's choice, and tests. */
export function forgetFormatting(): void { shown = null; for (const listener of [...listeners]) listener(); }
onStored(FORMAT_KEY, forgetFormatting);

/** What the tools need of a text box. */
export interface WriteBox {
  focus(): void;
  insertText(text: string): void;
  insertSign(sign: string): void;
}

/** Something "+" adds: files, a conversation, a picture of the screen. */
export type AddItem = Pick<MenuItem, 'label' | 'icon' | 'detail' | 'disabled' | 'tip'> & { id: string; onSelect: () => void };

/** One thing to add: the button does it. More of them: a menu. */
export function AddButton({ items, busy = false, disabled = false, hint, testId, buttonRef }: {
  items: readonly AddItem[]; busy?: boolean; disabled?: boolean; /** Why it can't, or what it takes. */ hint?: string | undefined; testId?: string | undefined; buttonRef?: RefObject<HTMLButtonElement | null>;
}) {
  const t = useT();
  const menu = useMenuButton(() => items.map(item => ({ ...item })), { label: t('composer.add'), side: 'above' });
  const single = items.length === 1 ? items[0]! : null;
  return (
    <>
      <IconButton ref={buttonRef} size="composer" className="composer-add" icon={busy ? <Spinner inButton /> : <Plus />} label={t('composer.add')} hint={hint} data-testid={testId}
                  disabled={disabled || busy || items.length === 0 || single?.disabled} aria-busy={busy || undefined} {...(single ? { onClick: single.onSelect } : menu.button)} />
      {!single && menu.menu}
    </>
  );
}

export function WriteTools({ box, testId, disabled = false, emoji, mention }: {
  box: RefObject<WriteBox | null>;
  testId: string;
  disabled?: boolean;
  /** IM's emoji button (im-composer/emoji.tsx). Bots and sessions are for work and have none. */
  emoji?: ReactNode;
  /** The @ button's name; without a list behind it there is no button. */
  mention?: string | null | undefined;
}) {
  const t = useT();
  const row = useFormatting();
  return (
    <>
      <IconButton size="composer" icon={<Type />} label={t(row ? 'composer.format.hide' : 'composer.format.show')} data-testid={`${testId}-format`} aria-pressed={row} disabled={disabled}
                  onMouseDown={event => event.preventDefault()} onClick={() => { setFormatting(!row); box.current?.focus(); }} />
      {emoji}
      {mention && (
        <IconButton size="composer" icon={<AtSign />} label={mention} data-testid={`${testId}-at`} disabled={disabled}
                    onMouseDown={event => event.preventDefault()} onClick={() => { box.current?.focus(); box.current?.insertSign('@'); }} />
      )}
    </>
  );
}

/** What you send is translated first. */
export function TranslateButton({ on, label, hint, testId, disabled = false, onClick }: {
  on: boolean; label: string; hint?: string | undefined; testId: string; disabled?: boolean; onClick: () => void;
}) {
  return <IconButton size="composer" className="composer-translate" icon={<Languages />} label={label} hint={hint} data-testid={testId} aria-pressed={on} disabled={disabled} onClick={onClick} />;
}

/** Another way to send than Enter's. `keys` as you press them. */
export interface SendWay { id: string; label: string; detail: string; keys: string; onSelect: () => void }

/** Stop stands apart from Send, so that neither is hit for the other. */
export function SendGroup({ label, hint, ready, busy = false, ways = [], stop, testId }: {
  label: string;
  hint?: string | undefined;
  /** There is something to send, and it may go. */
  ready: boolean;
  /** On its way. */
  busy?: boolean;
  ways?: readonly SendWay[];
  /** An agent works: what it does can be stopped. */
  stop?: { stopping: boolean; onStop: () => void } | null | undefined;
  testId?: string | undefined;
}): ReactNode {
  const t = useT();
  const { button, menu } = useMenuButton(() => ways.map(({ keys, detail, ...way }) => ({ ...way, detail, hint: keys, disabled: !ready })), { label: t('composer.send.ways'), side: 'above', align: 'end' });
  return (
    <span className="composer-send-group">
      {stop && (
        <IconButton size="composer" variant="danger" className="composer-stop" icon={stop.stopping ? <Spinner inButton /> : <Square fill="currentColor" className="ui-stop" />}
                    label={t(stop.stopping ? 'composer.stopping' : 'composer.stop.button')} hint={stop.stopping ? undefined : t('composer.stop.title')} disabled={stop.stopping} onClick={stop.onStop} />
      )}
      <IconButton size="composer" type="submit" variant="primary" className="composer-send" icon={busy ? <Spinner inButton /> : <SendHorizontal />} label={label} hint={hint} data-testid={testId}
                  disabled={!ready || busy} data-ready={ready && !busy ? 'true' : undefined} />
      {ways.length > 0 && (
        <>
          <IconButton size="composer" className="composer-ways" icon={<ChevronDown />} label={t('composer.send.ways')} data-testid="composer-send-ways" {...button} />
          {menu}
        </>
      )}
    </span>
  );
}
