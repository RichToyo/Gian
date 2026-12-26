import { useContext, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { LoaderCircle, Play, RotateCcw } from 'lucide-react';
import { createBotConnector, type BotConnector, type BotView } from '../bots/bots-client.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { useT } from '../i18n/index.js';
import { Button, Dialog, Segmented, Switch, cx } from '../ui/index.js';
import { HoldTab, TabInFrontContext } from '../workbench/dirty-tabs.js';
import { EntryIcon, Field, HealthChip, IconPicker, TokenField, errorWords, healthReason, say, usualIcon } from './connector-parts.js';
import {
  addMcpServer, checkConnector, inboundId, isBuiltinName, joinCommand, nameKey, splitCommand, testConnector, useProbe,
  type ConnectorEntry, type McpConfig, type McpTransport,
} from './connectors-adapter.js';
import { LIMITS, refreshInbound, type Inbound } from './inbound.js';
import { SendEvents } from './SendEvents.js';

type T = ReturnType<typeof useT>;

// ── The fields Add and Edit share ──

export interface About { name: string; description: string; icon: string }

const bytes = (text: string) => new TextEncoder().encode(text).length;

/** Why this name can't be, or null. `caps`: what it is to do. */
export function nameProblem(name: string, caps: ConnectorEntry['caps'], entries: readonly ConnectorEntry[], t: T, own?: ConnectorEntry): string | null {
  const wanted = name.trim();
  if (!wanted) return t('conn8.add.nameRequired');
  if (bytes(wanted) > 120) return t('conn8.add.nameLong');
  if (isBuiltinName(wanted)) return t('conn8.add.nameOwn');
  const other = entries.find(entry => entry.group === 'registered' && entry.id !== own?.id && nameKey(entry.name) === nameKey(wanted));
  if (!other) return null;
  if (own) return say(t, 'conn8.add.nameTaken', { name: other.name });
  if (caps.mcp && other.caps.mcp) return say(t, 'conn8.add.nameServer', { name: other.name });
  if (caps.inbound && other.caps.inbound) return say(t, 'conn8.add.nameEvents', { name: other.name });
  return null;
}

export function AboutFields({ value, usual, error, hint, onChange }: {
  value: About; usual: string; error: string | null; hint?: ReactNode; onChange: (value: About) => void;
}) {
  const t = useT();
  return (
    <>
      <Field label={t('conn8.add.name')} error={error} hint={hint}>
        {control => (
          <input {...control} className="input8" data-autofocus data-testid="conn8-add-name" value={value.name} maxLength={120}
                 placeholder={t('conn8.add.namePlaceholder')} onChange={event => onChange({ ...value, name: event.target.value })} />
        )}
      </Field>
      <Field label={t('conn8.add.description')}>
        {control => (
          <textarea {...control} className="input8 c8-area" rows={2} maxLength={1000} data-testid="conn8-add-description" value={value.description}
                    placeholder={t('conn8.add.descriptionPlaceholder')} onChange={event => onChange({ ...value, description: event.target.value })} />
        )}
      </Field>
      <div className="field8">
        <span className="cap8" aria-hidden>{t('conn8.add.icon')}</span>
        <IconPicker value={value.icon} usual={usual} onPick={icon => onChange({ ...value, icon })} />
      </div>
    </>
  );
}

export interface ServerDraft { transport: McpTransport; command: string; url: string; env: string }
/** At an address: that is what agents can use. */
export const emptyServer: ServerDraft = { transport: 'streamable-http', command: '', url: '', env: '' };
export const serverDraft = (mcp: McpConfig): ServerDraft => ({
  transport: mcp.transport, command: mcp.command ? joinCommand(mcp.command, mcp.args) : '', url: mcp.url ?? '', env: mcp.envKeys.join('\n'),
});

export interface ServerProblem { field: 'target' | 'env'; text: string }

/** The settings of a server, or what is wrong with what was typed. */
export function readServer(draft: ServerDraft, t: T): { mcp: McpConfig } | { problem: ServerProblem } {
  const wrong = (field: ServerProblem['field'], text: string) => ({ problem: { field, text } });
  const envKeys = [...new Set(draft.env.split(/[\s,]+/).map(word => word.split('=')[0]!).filter(Boolean))];
  let mcp: McpConfig;
  if (draft.transport === 'stdio') {
    const line = splitCommand(draft.command);
    if (!line) return wrong('target', t('conn8.add.commandQuote'));
    const [command, ...args] = line;
    if (!command) return wrong('target', t('conn8.add.commandRequired'));
    if (command.startsWith('~')) return wrong('target', t('conn8.add.commandTilde'));
    if (/^[A-Za-z_]\w*=/.test(command)) return wrong('target', t('conn8.add.commandAssign'));
    mcp = { transport: 'stdio', command, args, envKeys };
  } else {
    const url = draft.url.trim();
    if (!url) return wrong('target', t('conn8.add.urlRequired'));
    if (!/^https?:\/\/[^\s/]/i.test(url) || !URL.canParse(url)) return wrong('target', t('conn8.add.urlWrong'));
    if (new URL(url).username || new URL(url).password) return wrong('target', t('conn8.add.urlSecret'));
    mcp = { transport: draft.transport, url, envKeys: [] };
  }
  const bad = mcp.envKeys.find(key => !/^[A-Za-z_]\w*$/.test(key));
  return bad ? wrong('env', say(t, 'conn8.add.envWrong', { name: bad })) : { mcp };
}

export function ServerFields({ value, problem, onChange, focus }: {
  value: ServerDraft; problem: ServerProblem | null; onChange: (value: ServerDraft) => void; focus?: boolean;
}) {
  const t = useT();
  const command = value.transport === 'stdio';
  const wrong = (field: ServerProblem['field']) => (problem?.field === field ? problem.text : null);
  return (
    <>
      <div className="field8">
        <span className="cap8" aria-hidden>{t('conn8.add.where')}</span>
        <Segmented<'stdio' | 'http'> size="sm" label={t('conn8.add.where')} value={command ? 'stdio' : 'http'} testIdPrefix="conn8-add-transport"
                                     options={[{ value: 'http', label: t('conn8.config.url') }, { value: 'stdio', label: t('conn8.config.command') }]}
                                     onValueChange={kind => onChange({ ...value, transport: kind === 'stdio' ? 'stdio' : 'streamable-http' })} />
        <div role="status" data-testid="conn8-add-not-yet">{command && <span className="c8-near">{t('conn8.agents.command')}</span>}</div>
      </div>
      <Field label={t(command ? 'conn8.config.command' : 'conn8.config.url')} error={wrong('target')} hint={t(command ? 'conn8.add.commandHint' : 'conn8.add.urlHint')}>
        {control => (
          <input {...control} className="input8 c8-mono" data-testid="conn8-add-target" {...(focus ? { 'data-autofocus': true } : {})}
                 spellCheck={false} autoCapitalize="off" autoComplete="off" value={command ? value.command : value.url}
                 placeholder={command ? '/opt/tools/search-mcp --stdio' : 'https://tools.example.test/mcp'}
                 onChange={event => onChange(command ? { ...value, command: event.target.value } : { ...value, url: event.target.value })} />
        )}
      </Field>
      {command && (
        <Field label={t('conn8.config.env')} error={wrong('env')} hint={t('conn8.add.envHint')}>
          {control => (
            <textarea {...control} className="input8 c8-area c8-mono" rows={2} spellCheck={false} value={value.env} placeholder="SEARCH_TOKEN"
                      data-testid="conn8-add-env" onChange={event => onChange({ ...value, env: event.target.value })} />
          )}
        </Field>
      )}
    </>
  );
}

// ── Adding one ──

interface Issued { bot: BotView; binding?: BotConnector; token?: string | null; error?: string }
type Step = 'about' | 'server' | 'bots' | 'done';

/**
 * "+ Add": what it is, the server, the bots, and then the connector as it is,
 * with each token. What an entry can't do yet is added to it with the same steps
 * (`to`). The tokens are in the state of this dialog and go with it.
 */
export function AddConnector({ bots, entries, inbound, to, onAdded, onClose }: {
  bots: readonly BotView[];
  entries: readonly ConnectorEntry[];
  inbound: Inbound;
  to?: { entry: ConnectorEntry; kind: 'bots' | 'server' };
  /** It is there, under this ID in the list. */
  onAdded: (id: string, name: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const inFront = useContext(TabInFrontContext);
  const formId = useId();
  const [about, setAbout] = useState<About>({ name: to?.entry.name ?? '', description: to?.entry.description ?? '', icon: to?.entry.icon ?? '' });
  const [caps, setCaps] = useState({ inbound: to ? to.kind === 'bots' : true, mcp: to?.kind === 'server' });
  const [server, setServer] = useState(emptyServer);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [wake, setWake] = useState(true);
  const [step, setStep] = useState<Step>(to?.kind ?? 'about');
  const [problem, setProblem] = useState<{ step: Step; text: string; field?: ServerProblem['field'] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [recordId, setRecordId] = useState<string | null>(null);
  const [issued, setIssued] = useState<Issued[]>([]);
  const body = useRef<HTMLDivElement>(null);

  const steps = useMemo<Step[]>(() => [
    ...(to ? [] : ['about' as const]), ...(caps.mcp ? ['server' as const] : []), ...(caps.inbound || !caps.mcp ? ['bots' as const] : []), 'done',
  ], [to, caps]);
  const at = steps.indexOf(step);
  const last = steps[at + 1] === 'done';
  const typed = !!about.name.trim() || !!about.description.trim() || !!server.command || !!server.url || picked.size > 0;
  const done = step === 'done';
  const name = about.name.trim();
  const joins = !to && entries.find(entry => entry.group === 'registered' && nameKey(entry.name) === nameKey(name));

  // The next step starts at its first field, the last one with what it says.
  const shownStep = useRef(step);
  useEffect(() => {
    if (shownStep.current === step) return;
    shownStep.current = step;
    body.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus();
  }, [step]);

  useEffect(() => { if (problem) body.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(); }, [problem]);

  const issue = async (chosen: readonly BotView[]): Promise<Issued[]> => {
    const made: Issued[] = [];
    for (const bot of chosen) {
      try {
        made.push({ bot, ...await createBotConnector(bot.id, { name, wake, description: about.description.trim(), icon: about.icon }) });
      } catch (failure) {
        made.push({ bot, error: errorWords(failure) });
      }
      await refreshInbound(bot.id);
    }
    return made;
  };

  const add = async () => {
    const chosen = bots.filter(bot => picked.has(bot.id));
    setBusy(true);
    try {
      let id: string | null = null;
      if (caps.mcp) {
        const read = readServer(server, t);
        if ('problem' in read) { setProblem({ step: 'server', ...read.problem }); setStep('server'); return; }
        try {
          id = (await addMcpServer({ name, description: about.description.trim(), icon: about.icon, mcp: read.mcp })).id;
          setRecordId(id);
          void checkConnector(id);
        } catch (failure) {
          setProblem({ step: 'server', field: 'target', text: errorWords(failure) });
          setStep('server');
          return;
        }
      }
      const made = caps.inbound ? await issue(chosen) : [];
      const failed = made.filter(entry => entry.error);
      if (caps.inbound && !id && failed.length === made.length) {
        setProblem({ step: 'bots', text: failed.map(entry => `${entry.bot.name}: ${entry.error}`).join(' ') });
        return;
      }
      setIssued(made);
      setStep('done');
      onAdded(id ?? to?.entry.id ?? (joins ? joins.id : inboundId(name)), name);
    } finally {
      setBusy(false);
    }
  };

  const next = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (done) { onClose(); return; }
    setProblem(null);
    if (step === 'about') {
      const wrong = !caps.inbound && !caps.mcp ? t('conn8.add.kindRequired') : null;
      const text = wrong ?? nameProblem(about.name, caps, entries, t);
      if (text) { setProblem({ step: 'about', text, ...(wrong ? {} : { field: 'target' }) }); return; }
    }
    if (step === 'server') {
      const read = readServer(server, t);
      if ('problem' in read) { setProblem({ step, ...read.problem }); return; }
    }
    if (step === 'bots' && picked.size === 0) { setProblem({ step, text: t('conn8.add.botRequired') }); return; }
    if (last) void add(); else setStep(steps[at + 1]!);
  };
  const retry = async () => {
    setBusy(true);
    const again = await issue(issued.filter(entry => entry.error).map(entry => entry.bot));
    setIssued(issued.map(entry => again.find(made => made.bot.id === entry.bot.id) ?? entry));
    setBusy(false);
  };

  const wrongHere = problem?.step === step ? problem : null;
  const title = to ? say(t, to.kind === 'bots' ? 'conn8.add.toBots' : 'conn8.add.toServer', { name: to.entry.name }) : t('conn8.add.title');
  return (
    <>
      {(typed || done) && <HoldTab />}
      <Dialog
        open={inFront} onClose={onClose} size="md" title={title} data-testid="conn8-add" data-step={step} className="c8-add"
        dismissOnScrim={!typed && !done}
        footer={(
          <>
            {!done && at > 0 && <Button disabled={busy} data-testid="conn8-add-back" onClick={() => { setProblem(null); setStep(steps[at - 1]!); }}>{t('conn8.add.back')}</Button>}
            {!done && at === 0 && <Button onClick={onClose}>{t('common.cancel')}</Button>}
            {/* Not `disabled`: it would drop the focus out of the dialog. */}
            <Button variant="primary" type="submit" form={formId} aria-disabled={busy || undefined} data-testid="conn8-add-next"
                    icon={busy ? <LoaderCircle className="c8-spin" /> : undefined}>
              {t(done ? 'conn8.add.done' : busy ? 'conn8.add.busy' : last ? (to?.kind === 'bots' ? 'conn8.inbound.addBot' : 'conn8.add.save') : 'conn8.add.next')}
            </Button>
          </>
        )}
      >
        <form id={formId} noValidate onSubmit={next}>
          <div ref={body} className="c8-form">
            <p className="c8-step" role="status" data-testid="conn8-add-step">
              {say(t, 'conn8.add.step', { n: at + 1, of: steps.length, what: t(`conn8.add.step.${step}`) })}
            </p>
            {step === 'about' && (
              <>
                <fieldset className="c8-kinds" aria-describedby={wrongHere && !wrongHere.field ? `${formId}-kind` : undefined}>
                  <legend className="cap8">{t('conn8.add.kind')}</legend>
                  {(['inbound', 'mcp'] as const).map(kind => (
                    <label key={kind} className="c8-kind-pick">
                      <input type="checkbox" checked={caps[kind]} data-testid={`conn8-add-kind-${kind}`}
                             onChange={event => { setCaps({ ...caps, [kind]: event.target.checked }); setProblem(null); }} />
                      <span><strong>{t(`conn8.add.kind.${kind}`)}</strong><span>{t(`conn8.add.kind.${kind}.line`)}</span></span>
                    </label>
                  ))}
                  {wrongHere && !wrongHere.field && <span className="c8-field-error" id={`${formId}-kind`} role="alert" data-testid="conn8-add-error">{wrongHere.text}</span>}
                </fieldset>
                <AboutFields value={about} usual={usualIcon(caps)} error={wrongHere?.field ? wrongHere.text : null}
                             hint={joins && say(t, 'conn8.add.joins', { name: joins.name })}
                             onChange={value => { setAbout(value); setProblem(null); }} />
              </>
            )}
            {step === 'server' && (
              <ServerFields value={server} focus problem={wrongHere?.field ? { field: wrongHere.field, text: wrongHere.text } : null}
                            onChange={value => { setServer(value); setProblem(null); }} />
            )}
            {step === 'bots' && (
              <PickBots bots={bots} inbound={inbound} taken={to?.entry} picked={picked} onPick={next => { setPicked(next); setProblem(null); }}
                        wake={wake} onWake={setWake} error={wrongHere?.text ?? null} />
            )}
            {done && (
              <Finished name={name} issued={issued} serverId={recordId} entries={entries} busy={busy} onRetry={() => void retry()} />
            )}
          </div>
        </form>
      </Dialog>
    </>
  );
}

function PickBots({ bots, inbound, taken, picked, onPick, wake, onWake, error }: {
  bots: readonly BotView[]; inbound: Inbound; taken?: ConnectorEntry; picked: ReadonlySet<string>; onPick: (picked: ReadonlySet<string>) => void;
  wake: boolean; onWake: (wake: boolean) => void; error: string | null;
}) {
  const t = useT();
  const id = useId();
  const free = bots.filter(bot => !taken?.inbound.some(link => link.bot.id === bot.id));
  const counts = free.map(bot => inbound.of(bot.id));
  const limits = counts.find(one => one?.limits)?.limits ?? LIMITS;
  const total = counts.find(one => one?.usage)?.usage?.connectors ?? inbound.links.length;
  const room = Math.max(0, limits.connectors - total);
  const full = picked.size >= room;
  return (
    <>
      <fieldset className="c8-bots" aria-describedby={error ? `${id}-error` : undefined}>
        <legend className="cap8">{t('conn8.add.bots')}</legend>
        {free.length === 0 && <p className="c8-lead">{t(bots.length === 0 ? 'conn8.add.noBots' : 'conn8.add.allBots')}</p>}
        {free.map((bot, index) => {
          const used = counts[index]?.bindings.length ?? 0;
          const none = used >= limits.connectors_per_bot;
          return (
            <label key={bot.id} className={cx('c8-bot-pick', none && 'is-off')}>
              <input type="checkbox" checked={picked.has(bot.id)} disabled={none || (full && !picked.has(bot.id))} data-testid={`conn8-add-bot-${bot.id}`}
                     {...(index === 0 ? { 'data-autofocus': true } : {})}
                     onChange={event => {
                       const next = new Set(picked);
                       if (event.target.checked) next.add(bot.id); else next.delete(bot.id);
                       onPick(next);
                     }} />
              <span className="c8-face" aria-hidden><BotAvatar bot={bot} size={22} /></span>
              <span className="c8-bot-name">{bot.name}</span>
              <span className="c8-kind">{say(t, none ? 'conn8.add.botFull' : 'conn8.add.botUsed', { n: used, max: limits.connectors_per_bot })}</span>
            </label>
          );
        })}
        {full && free.length > picked.size && <p className="c8-lead" data-testid="conn8-add-room">{say(t, room === 0 ? 'conn8.add.noRoom' : 'conn8.add.room', { n: room, max: limits.connectors })}</p>}
        {error && <span className="c8-field-error" id={`${id}-error`} role="alert" data-testid="conn8-add-error">{error}</span>}
      </fieldset>
      <div className="c8-wake-row">
        <span>
          <strong id={`${id}-wake`}>{t('conn8.wake.may')}</strong>
          <span id={`${id}-wake-help`}>{say(t, wake ? 'conn8.wake.on' : 'conn8.wake.off', { n: limits.events_per_minute })}</span>
        </span>
        <Switch checked={wake} aria-labelledby={`${id}-wake`} aria-describedby={`${id}-wake-help`} data-testid="conn8-add-wake" onCheckedChange={onWake} />
      </div>
    </>
  );
}

/** The tokens and how to use them: after Add, and after a new token. */
export function Tokens({ issued }: { issued: ReadonlyArray<{ bot: BotView; binding: BotConnector; token: string | null }> }) {
  const t = useT();
  return (
    <>
      <div className="c8-tokens">
        {issued.map(({ bot, token }) => (
          <div key={bot.id} className="c8-token-row">
            <span className="c8-face" aria-hidden><BotAvatar bot={bot} size={22} /></span>
            <strong>{bot.name}</strong>
            {token ? <TokenField token={token} label={say(t, 'conn8.token.of', { bot: bot.name })} testId={`conn8-token-${bot.id}`} />
              : <span className="c8-kind">{t('conn8.token.none')}</span>}
          </div>
        ))}
        <p className="c8-lead" data-testid="conn8-token-once">{t(issued.length === 1 ? 'conn8.token.once' : 'conn8.token.onceMany')}</p>
      </div>
      <SendEvents links={issued} />
    </>
  );
}

function Finished({ name, issued, serverId, entries, busy, onRetry }: {
  name: string; issued: readonly Issued[]; serverId: string | null; entries: readonly ConnectorEntry[]; busy: boolean; onRetry: () => void;
}) {
  const t = useT();
  const made = issued.flatMap(({ bot, binding, token }) => (binding ? [{ bot, binding, token: token ?? null }] : []));
  const failed = issued.filter(entry => entry.error);
  const server = serverId ? entries.find(entry => entry.id === serverId) : undefined;
  return (
    <div className="c8-finished" data-testid="conn8-finished">
      <h3 tabIndex={-1} data-autofocus>{say(t, server?.mcp?.transport === 'stdio' ? 'conn8.add.added' : 'conn8.add.ready', { name })}</h3>
      {failed.length > 0 && (
        <div className="a8-error c8-failed" role="alert" data-testid="conn8-add-failed">
          {failed.map(({ bot, error }) => <p key={bot.id}>{say(t, 'conn8.add.failedFor', { bot: bot.name, why: error ?? '' })}</p>)}
          <Button size="sm" icon={<RotateCcw />} disabled={busy} data-testid="conn8-add-retry" onClick={onRetry}>{t('conn8.retry')}</Button>
        </div>
      )}
      {server && <ServerResult entry={server} />}
      {made.length > 0 && <Tokens issued={made} />}
    </div>
  );
}

/** How the new server is, with the test a click away. */
function ServerResult({ entry }: { entry: ConnectorEntry }) {
  const t = useT();
  const { running, tested, failed } = useProbe(entry.id);
  const why = failed ?? healthReason(entry.health, t);
  return (
    <div className="c8-server" data-testid="conn8-add-server">
      <EntryIcon entry={entry} />
      <span className="c8-server-text">
        <HealthChip health={entry.health} />
        <span aria-live="polite">{why ?? (tested?.ok ? say(t, tested.tools === 1 ? 'conn8.test.one' : 'conn8.test.many', { n: tested.tools })
          : entry.health.state === 'found' ? t('conn8.health.foundLine') : '')}</span>
        {entry.mcp?.transport === 'stdio' && <span className="c8-near" data-testid="conn8-add-not-yet">{t('conn8.agents.command')}</span>}
      </span>
      <Button size="sm" icon={<Play />} disabled={!!running} data-testid="conn8-add-test" onClick={() => void testConnector(entry.id)}>{t(running === 'test' ? 'conn8.testing' : 'conn8.test')}</Button>
    </div>
  );
}
