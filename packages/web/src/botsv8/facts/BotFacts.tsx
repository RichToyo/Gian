import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { FileText, MessageSquare, Plus, SquareTerminal } from 'lucide-react';
import type { Session } from '@gian/shared';
import type { BotWorker } from '../../bots/bots-client.js';
import { useT } from '../../i18n/index.js';
import { Button, EmptyLine, OpenRow, Row, SearchInput, Section, Select, Status, Switch, tip } from '../../ui/index.js';
import { TabInFrontContext } from '../../workbench/dirty-tabs.js';
import { FactDialog } from './FactDialog.js';
import { cut, dayWord, EVERYWHERE, failureWord, fileOf, HISTORY, KINDS, kindWord, messageIdOf, scopeWord, type Fact, type FactList } from './facts.js';
import { ForgetFact } from './ForgetFact.js';
import { NO_FILTER, useFacts, type FactFilter } from './use-facts.js';

/** What a row shows of a long fact until it is open. */
const ROW_WORDS = 240;
const ROW_SUBJECT = 48;

/** Where a fact's source can lead. */
export interface FactLinks {
  /** The bot's own session: its messages, beside this. */
  ownSessionId: string | null;
  sessions: readonly Session[];
  workers: readonly Pick<BotWorker, 'sessionId' | 'title'>[];
  /** The bot's memory files as they are now; null while nobody knows. */
  files: readonly string[] | null;
  onOpenFile: (path: string) => void;
  onOpenMessages?: (() => void) | undefined;
  onOpenSession?: ((sessionId: string) => void) | undefined;
  onOpenMessage?: ((messageId: string) => void) | undefined;
}

/**
 * The section "Facts" of a bot's tab "Memory" (v0.8.8): what the bot keeps as
 * single, dated statements, over its memory files. Only on a Host that keeps
 * them (`features.memoryClaims`). A row opens in its place, with the whole
 * sentence, where it comes from, and "Correct" and "Forget". Of a forgotten
 * fact the history has one line, with the day.
 */
export function BotFacts({ botId, changed, links }: { botId: string; /** The bot's Activity: read anew when the bot did something. */ changed: unknown; links: FactLinks }) {
  const t = useT();
  const inFront = useContext(TabInFrontContext);
  const [filter, setFilter] = useState<FactFilter>(NO_FILTER);
  const [history, setHistory] = useState(false);
  const { lists, current, failed, again, more, forget, adding } = useFacts(botId, filter, history, changed);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [asked, setAsked] = useState<{ what: 'save'; fact: Fact | null } | { what: 'forget'; fact: Fact } | null>(null);

  const filtered = filter.words.trim() !== '' || filter.kind !== '' || filter.scope !== '';
  const scopes = lists?.scopes ?? [];
  // The last fact of a place was forgotten, and the place's name with it.
  if (lists && filter.scope && !scopes.includes(filter.scope)) setFilter({ ...filter, scope: '' });

  const row = (fact: Fact) => fact.status === 'forgotten' ? <ForgottenRow key={fact.id} fact={fact} /> : (
    <FactRow key={fact.id} fact={fact} links={links} open={open.has(fact.id)}
             onToggle={() => setOpen(before => { const next = new Set(before); if (!next.delete(fact.id)) next.add(fact.id); return next; })}
             onCorrect={() => setAsked({ what: 'save', fact })} onForget={() => setAsked({ what: 'forget', fact })} />
  );
  const list = (status: 'active' | (typeof HISTORY)[number], facts: FactList) => (
    <FactRows key={status} name={status} list={facts} adding={adding === status} row={row} onMore={current && facts.more ? () => more(status, facts) : null} />
  );
  const past = lists?.history ?? null;

  return (
    <Section title={t('bots8.facts')} about={t('bots8.facts.about')} data-testid="bot-facts" aria-busy={!current || undefined}
             aside={<Button size="sm" icon={<Plus />} data-testid="bot-facts-add" onClick={() => setAsked({ what: 'save', fact: null })}>{t('bots8.facts.add')}</Button>}>
      {(filtered || scopes.length > 0) && (
        <div className="bt-facts-filter" role="search" aria-label={t('bots8.facts.search')}>
          <SearchInput size="sm" value={filter.words} maxLength={512} placeholder={t('bots8.facts.search')} data-testid="bot-facts-search" clearTestId="bot-facts-search-clear"
                       onValueChange={words => setFilter(before => ({ ...before, words }))} />
          <Select size="sm" aria-label={t('bots8.facts.kind')} value={filter.kind} data-testid="bot-facts-kind"
                  options={[{ value: '', label: t('bots8.facts.kind.all') }, ...KINDS.map(kind => ({ value: kind, label: kindWord(kind, t) }))]}
                  onValueChange={kind => setFilter(before => ({ ...before, kind }))} />
          <Select size="sm" aria-label={t('bots8.facts.scope')} value={filter.scope} data-testid="bot-facts-scope"
                  options={[{ value: '', label: t('bots8.facts.scope.all') }, ...inOrder(scopes).map(scope => ({ value: scope, label: scopeWord(scope, t) }))]}
                  onValueChange={scope => setFilter(before => ({ ...before, scope }))} />
        </div>
      )}
      {failed !== null && (
        <Row label={<span role="alert">{t(lists ? 'bots8.facts.stale' : 'bots8.facts.unreadable')}</span>} help={failureWord(failed, t)} data-testid="bot-facts-failed"
             control={<Button size="sm" data-testid="bot-facts-again" onClick={again}>{t('bots8.facts.again')}</Button>} />
      )}
      {!lists && failed === null && <EmptyLine busy data-testid="bot-facts-loading">{t('bots8.facts.loading')}</EmptyLine>}
      {lists && list('active', lists.active)}
      {lists && current && lists.active.facts.length === 0 && <EmptyLine data-testid="bot-facts-none">{t(filter.words.trim() ? 'bots8.facts.noWords' : filtered ? 'bots8.facts.noMatch' : 'bots8.facts.none')}</EmptyLine>}
      {lists && (
        <Row inline label={t('bots8.facts.history')} help={t('bots8.facts.history.help')} labelId="bot-facts-history"
             control={<Switch checked={history} onCheckedChange={setHistory} aria-labelledby="bot-facts-history" data-testid="bot-facts-history" />} />
      )}
      {history && lists && (past === null ? failed === null && <EmptyLine busy>{t('bots8.facts.loading')}</EmptyLine> : (
        <>
          {past.map((facts, index) => list(HISTORY[index]!, HISTORY[index] === 'forgotten' ? byDayForgotten(facts) : facts))}
          {current && past.every(({ facts }) => facts.length === 0) && <EmptyLine data-testid="bot-facts-no-past">{t(filtered ? 'bots8.facts.history.noMatch' : 'bots8.facts.history.none')}</EmptyLine>}
        </>
      ))}
      {asked?.what === 'save' && <FactDialog botId={botId} fact={asked.fact} open={inFront} lists={lists} onSaved={again} onClose={() => setAsked(null)} />}
      {asked?.what === 'forget' && <ForgetFact botId={botId} fact={asked.fact} open={inFront} links={links} lists={lists} onForgotten={forget} onClose={() => setAsked(null)} />}
    </Section>
  );
}

/** The facts of one status, and under them how many there are when these aren't all. */
function FactRows({ name, list: { facts, total }, adding, row, onMore }: { name: string; list: FactList; adding: boolean; row: (fact: Fact) => ReactNode; /** Null: there is nothing more. */ onMore: (() => void) | null }) {
  const t = useT();
  const rows = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  /** So many rows were there when more were asked for: whoever pressed the button goes on with the first new one. */
  const before = useRef<number | null>(null);
  useEffect(() => {
    if (adding || before.current === null) return;
    const { activeElement } = document;
    if (facts.length > before.current && (activeElement === button.current || activeElement === document.body)) (rows.current?.children[before.current]?.querySelector('button') ?? button.current ?? rows.current)?.focus();
    before.current = null;
  }, [adding, facts.length]);
  return (
    <>
      <div ref={rows} role="list" tabIndex={-1} data-testid={`bot-facts-${name}`}>{facts.map(row)}</div>
      {onMore && (
        <Row inline label={t('bots8.facts.shown').replace('{n}', facts.length.toLocaleString('en-US')).replace('{total}', total.toLocaleString('en-US'))} data-testid={`bot-facts-${name}-more`}
             control={<Button ref={button} size="sm" busy={adding} data-testid={`bot-facts-${name}-more-button`} onClick={() => { before.current = facts.length; onMore(); }}>{t('bots8.facts.more')}</Button>} />
      )}
    </>
  );
}

/** The Host has them by the day they were true from, which doesn't show any more. */
const dayForgotten = (fact: Fact) => fact.forgotten_at ?? fact.updated_at;
const byDayForgotten = (list: FactList): FactList => ({ ...list, facts: [...list.facts].sort((a, b) => dayForgotten(b).localeCompare(dayForgotten(a))) });

/** Its words are erased: what the Host has in their place isn't shown. */
function ForgottenRow({ fact }: { fact: Fact }) {
  return <OpenRow role="listitem" data-testid={`bot-fact-${fact.id}`} label={<Status state="off">{useT()('bots8.facts.forgotten')}</Status>} end={dayWord(dayForgotten(fact))} />;
}

/** Everywhere first, the others by name. */
const inOrder = (scopes: readonly string[]) => [...scopes].sort((a, b) => Number(b === EVERYWHERE) - Number(a === EVERYWHERE) || a.localeCompare(b));

function FactRow({ fact, open, links, onToggle, onCorrect, onForget }: {
  fact: Fact; open: boolean; links: FactLinks; onToggle: () => void; onCorrect: () => void; onForget: () => void;
}) {
  const t = useT();
  const active = fact.status === 'active';
  const since = dayWord(fact.effective_at), noted = dayWord(fact.known_at);
  const sure = Math.floor(fact.confidence * 100);
  const days = [
    since && t('bots8.facts.since').replace('{day}', since),
    noted && noted !== since && t('bots8.facts.noted').replace('{day}', noted),
    !active && t('bots8.facts.replacedOn').replace('{day}', dayWord(fact.updated_at)),
    fact.confidence < 1 && t('bots8.facts.sure').replace('{n}', String(sure)),
  ].filter(Boolean).join(' · ');
  return (
    <OpenRow
      role="listitem" data-testid={`bot-fact-${fact.id}`} openTestId={`bot-fact-open-${fact.id}`} open={open} onOpen={onToggle}
      label={open ? <span className="bt-fact-words">{fact.content}</span> : cut(fact.content, ROW_WORDS)}
      help={[open ? fact.subject : cut(fact.subject, ROW_SUBJECT), scopeWord(fact.scope, t), kindWord(fact.kind, t)].join(' · ')}
      end={<>{!active && <Status state="ended">{t('bots8.facts.replaced')}</Status>}{since}</>}
    >
      {open && (
        <>
          <p className="bt-goal">{days}</p>
          <FactSource fact={fact} links={links} />
          {active && (
            <div className="ui-section-acts">
              <Button size="sm" data-testid={`bot-fact-correct-${fact.id}`} onClick={onCorrect}>{t('bots8.facts.correct')}</Button>
              <Button size="sm" variant="danger-soft" data-testid={`bot-fact-forget-${fact.id}`} onClick={onForget}>{t('bots8.facts.forget')}</Button>
            </div>
          )}
        </>
      )}
    </OpenRow>
  );
}

/** A file, a message, a session: a button where it can be opened, else what it is. */
function FactSource({ fact, links }: { fact: Fact; links: FactLinks }) {
  const t = useT();
  const { source_path: path, source_msg_id: message, source_session_id: session } = fact;
  if (!path && !message && !session) return null;
  const parts: ReactNode[] = [];
  const link = (key: string, icon: ReactNode, label: string, run: () => void, hint?: string) => {
    parts.push(<Button key={key} size="sm" variant="ghost" icon={icon} data-testid={`bot-fact-source-${key}`} onClick={run} {...tip(hint)}><span className="bt-fact-link">{label}</span></Button>);
  };
  if (path) {
    const file = links.files && fileOf(path, links.files);
    if (file) link('file', <FileText />, file, () => links.onOpenFile(file));
    else parts.push(<span key="file">{links.files ? t('bots8.facts.source.noFile').replace('{path}', () => cut(path, 120)) : cut(path, 120)}</span>);
  }
  const { onOpenMessage, onOpenMessages, onOpenSession } = links;
  if (message && onOpenMessage) link('message', <MessageSquare />, t('bots8.facts.source.message'), () => onOpenMessage(messageIdOf(message)));
  if (session) {
    const name = links.workers.find(worker => worker.sessionId === session)?.title || links.sessions.find(item => item.id === session)?.name;
    if (session === links.ownSessionId && onOpenMessages) link('session', <MessageSquare />, t('bots8.facts.source.own'), onOpenMessages);
    else if (name && onOpenSession) link('session', <SquareTerminal />, name, () => onOpenSession(session));
    else parts.push(<span key="session">{t('bots8.facts.source.noSession')}</span>);
  }
  return <div className="bt-fact-source" role="group" aria-label={t('bots8.facts.source')}><span>{t('bots8.facts.source')}</span><div>{parts}</div></div>;
}

