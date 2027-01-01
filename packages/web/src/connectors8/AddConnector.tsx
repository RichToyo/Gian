import { useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Play, Plus, RotateCcw } from 'lucide-react';
import { EnvRows } from '../agents/EnvEditor.js';
import { draftFromConfig, validateDraft, type EnvDraftRow, type LaunchIssue } from '../agents/launch-model.js';
import { createBotConnector, type BotConnector, type BotView } from '../bots/bots-client.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { useT } from '../i18n/index.js';
import { Alert, Button, Checkbox, Dialog, Field, Input, Row, Segmented, Status, Switch, TextArea } from '../ui/index.js';
import { takesHeaders, useHostFeatures } from '../utils/host-features.js';
import { canPickFolder, pickFolder } from '../utils/pick-folder.js';
import { HoldTab, TabInFrontContext } from '../workbench/dirty-tabs.js';
import { EntryIcon, HealthStatus, IconPicker, TokenField, errorWords, healthReason, say, signIn, usualIcon } from './connector-parts.js';
import {
  HeadersNotTaken, addMcpServer, checkConnector, inboundId, isBuiltinName, joinCommand, nameKey, splitCommand, testConnector, useProbe,
  type ConnectorEntry, type McpConfig, type McpTransport, type Secrets,
} from './connectors-adapter.js';
import { HEADER_ROWS, filled, headerIssues, managedRows, readHeaders } from './headers.js';
import { LIMITS, refreshInbound, type Inbound } from './inbound.js';
import { SendEvents } from './SendEvents.js';
import { EndFields, leftWords, liveLinks, useEnds } from './connector-ends.js';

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
  if (caps.inbound && liveLinks(other.inbound).length > 0) return say(t, 'conn8.add.nameEvents', { name: other.name });
  return null;
}

export function AboutFields({ value, usual, error, hint, onChange }: {
  value: About; usual: string; error: string | null; hint?: ReactNode; onChange: (value: About) => void;
}) {
  const t = useT();
  return (
    <>
      <Field label={t('conn8.add.name')} error={error} errorTestId="conn8-add-error" help={!error && hint}>
        <Input data-autofocus data-testid="conn8-add-name" value={value.name} maxLength={120}
               placeholder={t('conn8.add.namePlaceholder')} onChange={event => onChange({ ...value, name: event.target.value })} />
      </Field>
      <Field label={t('conn8.add.description')}>
        <TextArea rows={2} maxLength={1000} data-testid="conn8-add-description" value={value.description}
                  placeholder={t('conn8.add.descriptionPlaceholder')} onChange={event => onChange({ ...value, description: event.target.value })} />
      </Field>
      <Field group label={t('conn8.add.icon')}>
        <IconPicker value={value.icon} usual={usual} onPick={icon => onChange({ ...value, icon })} />
      </Field>
    </>
  );
}

export interface ServerDraft {
  transport: McpTransport; command: string; url: string; env: string; cwd: string; vars: EnvDraftRow[]; headers: EnvDraftRow[];
  /** The kind its address has, for the way back from a command. */
  address: Exclude<McpTransport, 'stdio'>;
}
/** At an address: that is what agents can use with every Host. */
export const emptyServer: ServerDraft = { transport: 'streamable-http', command: '', url: '', env: '', cwd: '', vars: [], headers: [], address: 'streamable-http' };
const rowsOf = (open: Record<string, string> = {}, secret: string[] = []) => draftFromConfig({ supported: true, env: [], customArgs: [], customEnv: open, secretEnvKeys: secret }).env;
export const serverDraft = (mcp: McpConfig): ServerDraft => ({
  transport: mcp.transport, command: mcp.command ? joinCommand(mcp.command, mcp.args) : '', url: mcp.url ?? '', env: mcp.envKeys.join('\n'),
  cwd: mcp.cwd ?? '', vars: rowsOf(mcp.env, mcp.secretKeys), headers: rowsOf(mcp.headers, mcp.secretHeaders), address: mcp.transport === 'sse' ? 'sse' : 'streamable-http',
});

/** `vars` and `headers` say at the row what is wrong with it (`issues`). */
export interface ServerProblem { field: 'target' | 'env' | 'cwd' | 'vars' | 'headers'; text: string; issues?: LaunchIssue[] }
/** What this Host runs and takes of a server's settings (`HostFeatures`). */
export interface Takes { commands: boolean; headers: boolean }
export function useTakes(): Takes {
  const features = useHostFeatures();
  return { commands: features.stdioMcpGateway === true, headers: takesHeaders(features) };
}
/** What the Host takes only as a secret (connector/stdio_config.go `sensitiveEnv`). */
const SENSITIVE = /(^|_)(token|secret|password|passwd|api_?key|private_?key|credentials?)($|_)/i;

/** The settings of a server, or what is wrong with what was typed. */
export function readServer(draft: ServerDraft, t: T, { commands, headers }: Takes): { mcp: McpConfig; secrets: Secrets } | { problem: ServerProblem } {
  const wrong = (field: ServerProblem['field'], text: string, issues?: LaunchIssue[]) => ({ problem: { field, text, ...(issues ? { issues } : {}) } });
  const envKeys = [...new Set(draft.env.split(/[\s,]+/).map(word => word.split('=')[0]!).filter(Boolean))];
  let mcp: McpConfig;
  if (draft.transport === 'stdio') {
    const line = splitCommand(draft.command);
    if (!line) return wrong('target', t('conn8.add.commandQuote'));
    const [command, ...args] = line;
    if (!command) return wrong('target', t('conn8.add.commandRequired'));
    if (command.startsWith('~')) return wrong('target', t('conn8.add.commandTilde'));
    if (/^[A-Za-z_]\w*=/.test(command)) return wrong('target', t('conn8.add.commandAssign'));
    if (commands && !command.startsWith('/') && /[\s/]/.test(command)) return wrong('target', t('conn8.add.commandPath'));
    mcp = { transport: 'stdio', command, args, envKeys };
  } else {
    const url = draft.url.trim();
    if (!url) return wrong('target', t('conn8.add.urlRequired'));
    if (!/^https?:\/\/[^\s/]/i.test(url) || !URL.canParse(url)) return wrong('target', t('conn8.add.urlWrong'));
    if (new URL(url).username || new URL(url).password) return wrong('target', t('conn8.add.urlSecret'));
    mcp = { transport: draft.transport, url, envKeys: [] };
  }
  const secrets: Secrets = {};
  // A server that becomes one at an address leaves none of this behind.
  if (commands) Object.assign(mcp, { cwd: '', env: {}, secretKeys: [] });
  // And one that becomes a command, no header.
  if (headers) Object.assign(mcp, { headers: {}, secretHeaders: [] });
  if (headers && mcp.transport !== 'stdio') {
    const rows = filled(draft.headers);
    const issues = headerIssues(rows);
    if (issues.length > 0) return wrong('headers', '', issues);
    const { values, ...public_ } = readHeaders(rows);
    Object.assign(mcp, public_);
    secrets.headers = values;
  }
  if (commands && mcp.transport === 'stdio') {
    const cwd = draft.cwd.trim();
    if (cwd && !cwd.startsWith('/')) return wrong('cwd', t('conn8.add.cwdPath'));
    const vars = draft.vars.filter(row => row.key.trim() || row.value || row.stored).map(row => ({ ...row, key: row.key.trim() }));
    const issues = validateDraft({ args: [], env: vars }, null);
    for (const { id, key, secret, stored, value } of vars) {
      const at = { target: { kind: 'env' as const, rowId: id }, key, severity: 'error' as const, source: 'client' as const };
      if (issues.some(issue => issue.target.kind === 'env' && issue.target.rowId === id)) continue;
      if (secret && !stored && !value) issues.push({ ...at, code: 'SECRET_VALUE_REQUIRED' });
      else if (!secret && SENSITIVE.test(key)) issues.push({ ...at, code: 'SENSITIVE', message: say(t, 'conn8.add.envSecret', { name: key }) });
    }
    if (issues.length > 0) return wrong('vars', '', issues);
    const twice = envKeys.find(key => vars.some(row => row.key === key));
    if (twice) return wrong('env', say(t, 'conn8.add.envTwice', { name: twice }));
    secrets.env = Object.fromEntries(vars.filter(row => row.secret && row.value).map(row => [row.key, row.value]));
    Object.assign(mcp, {
      cwd, env: Object.fromEntries(vars.filter(row => !row.secret).map(row => [row.key, row.value])), secretKeys: vars.filter(row => row.secret).map(row => row.key),
    });
  }
  const bad = mcp.envKeys.find(key => !/^[A-Za-z_]\w*$/.test(key));
  return bad ? wrong('env', say(t, 'conn8.add.envWrong', { name: bad })) : { mcp, secrets };
}

/** What the Host said about these settings, at the field it is about. */
export function serverRefusal(failure: unknown, t: T): ServerProblem {
  const text = errorWords(failure);
  if (failure instanceof HeadersNotTaken) return { field: 'headers', text: t('conn8.header.notTaken') };
  if (/\bcwd must be\b/.test(text)) return { field: 'cwd', text: t('conn8.add.cwdMissing') };
  if (/\bsecret headers cannot be copied\b/.test(text)) return { field: 'headers', text: t('conn8.header.copied') };
  if (/\binvalid HTTP configuration\b/.test(text)) return { field: 'headers', text: t('conn8.header.refused') };
  return { field: 'target', text: /\bsecret unavailable\b/.test(text) ? t('conn8.add.secretNotKept') : cleanupFailed(failure) ? t('conn8.edit.cleanup') : text };
}

/** The Host has the new settings, and the Keychain still has the old secret. */
export const cleanupFailed = (failure: unknown): boolean => /\bsecret cleanup failed\b/.test(errorWords(failure));

export function ServerFields({ value, problem, takes, onChange, focus }: {
  value: ServerDraft; problem: ServerProblem | null; takes: Takes; onChange: (value: ServerDraft) => void; focus?: boolean;
}) {
  const t = useT();
  const { commands } = takes;
  const command = value.transport === 'stdio';
  const said = problem?.issues ?? [];
  const pick = async () => {
    const cwd = await pickFolder().catch(() => null);
    if (cwd) onChange({ ...value, cwd });
  };
  const wrong = (field: ServerProblem['field']) => (problem?.field === field ? problem.text : null);
  return (
    <>
      <Field group label={t('conn8.add.where')}>
        <Segmented<'stdio' | 'http'> label={t('conn8.add.where')} value={command ? 'stdio' : 'http'} testIdPrefix="conn8-add-transport"
                                     options={[{ value: 'http', label: t('conn8.config.url') }, { value: 'stdio', label: t('conn8.config.command') }]}
                                     onValueChange={kind => onChange({ ...value, transport: kind === 'stdio' ? 'stdio' : value.address })} />
        <div role="status" data-testid="conn8-add-not-yet">{command && !commands && <Status state="setup">{t('conn8.agents.command')}</Status>}</div>
      </Field>
      <Field label={t(command ? 'conn8.config.command' : 'conn8.config.url')} error={wrong('target')} errorTestId="conn8-add-error"
             help={t(command ? 'conn8.add.commandHint' : 'conn8.add.urlHint')}>
        <Input code data-testid="conn8-add-target" {...(focus ? { 'data-autofocus': true } : {})}
               spellCheck={false} autoCapitalize="off" autoComplete="off" value={command ? value.command : value.url}
               placeholder={command ? '/opt/tools/search-mcp --stdio' : 'https://tools.example.test/mcp'}
               onChange={event => onChange(command ? { ...value, command: event.target.value } : { ...value, url: event.target.value })} />
      </Field>
      {!command && takes.headers && (
        <EnvRows rows={value.headers} kind={HEADER_ROWS} issues={[...said, ...managedRows(value.headers).filter(({ target }) => !said.some(issue => JSON.stringify(issue.target) === JSON.stringify(target)))]}
                 editable valueNeeded onChange={headers => onChange({ ...value, headers })}>
          {(rows, add) => (
            <Field group label={t('conn8.config.headers')} help={t('conn8.header.hint')} error={wrong('headers')} errorTestId="conn8-add-error" data-testid="conn8-add-headers">
              {rows}
              <span><Button size="sm" icon={<Plus />} data-testid="conn8-add-header" onClick={add}>{t('conn8.header.add')}</Button></span>
            </Field>
          )}
        </EnvRows>
      )}
      {command && commands && (
        <>
          <Field label={t('conn8.add.cwd')} error={wrong('cwd')} errorTestId="conn8-add-error" help={t('conn8.add.cwdHint')}>
            <Input code data-testid="conn8-add-cwd" spellCheck={false} autoCapitalize="off" autoComplete="off" value={value.cwd} placeholder="/opt/tools"
                   onChange={event => onChange({ ...value, cwd: event.target.value })}
                   end={canPickFolder() ? <Button size="sm" data-testid="conn8-add-cwd-pick" onClick={() => void pick()}>{t('conn8.add.cwdPick')}</Button> : undefined} />
          </Field>
          <EnvRows rows={value.vars} issues={said} editable valueNeeded onChange={vars => onChange({ ...value, vars })}>
            {(rows, add) => (
              <Field group label={t('conn8.config.env')} help={t('conn8.add.varsHint')}>
                {rows}
                <span><Button size="sm" icon={<Plus />} data-testid="conn8-add-var" onClick={add}>{t('agents.launch.env.add')}</Button></span>
              </Field>
            )}
          </EnvRows>
        </>
      )}
      {command && (
        <Field label={t(commands ? 'conn8.config.envNames' : 'conn8.config.env')} error={wrong('env')} errorTestId="conn8-add-error" help={t('conn8.add.envHint')}>
          <TextArea code rows={2} spellCheck={false} value={value.env} placeholder="SEARCH_TOKEN"
                    data-testid="conn8-add-env" onChange={event => onChange({ ...value, env: event.target.value })} />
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
  /** `again`: a bot's own that ended, to set up once more as it was. */
  to?: { entry: ConnectorEntry; kind: 'bots' | 'server'; again?: ConnectorEntry['inbound'][number] };
  /** It is there, under this ID in the list. */
  onAdded: (id: string, name: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const inFront = useContext(TabInFrontContext);
  const [about, setAbout] = useState<About>({ name: to?.entry.name ?? '', description: to?.entry.description ?? '', icon: to?.entry.icon ?? '' });
  const [caps, setCaps] = useState({ inbound: to ? to.kind === 'bots' : true, mcp: to?.kind === 'server' });
  const [server, setServer] = useState(emptyServer);
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set(to?.again ? [to.again.bot.id] : []));
  const [wake, setWake] = useState(to?.again?.binding.wake ?? true);
  const [step, setStep] = useState<Step>(to?.kind ?? 'about');
  const [problem, setProblem] = useState<{ step: Step; text: string; field?: ServerProblem['field']; issues?: LaunchIssue[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const takes = useTakes();
  const [recordId, setRecordId] = useState<string | null>(null);
  const [issued, setIssued] = useState<Issued[]>([]);
  const body = useRef<HTMLDivElement>(null);
  const ends = useEnds(to?.again?.binding);

  const steps = useMemo<Step[]>(() => [
    ...(to ? [] : ['about' as const]), ...(caps.mcp ? ['server' as const] : []), ...(caps.inbound || !caps.mcp ? ['bots' as const] : []), 'done',
  ], [to, caps]);
  const at = steps.indexOf(step);
  const last = steps[at + 1] === 'done';
  const typed = (!to && (!!about.name.trim() || !!about.description.trim())) || !!server.command || !!server.url || !!server.env || !!server.cwd || server.vars.length > 0 || server.headers.length > 0 || picked.size > 0;
  const done = step === 'done';
  // Set up again, it starts with that bot: nobody typed anything yet.
  const asOffered = !!to?.again && picked.size === 1 && picked.has(to.again.bot.id);
  const touched = ends.changed || (typed && !asOffered);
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
        made.push({ bot, ...await createBotConnector(bot.id, { name, wake, description: about.description.trim(), icon: about.icon, ...ends.value }) });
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
        const read = readServer(server, t, takes);
        if ('problem' in read) { setProblem({ step: 'server', ...read.problem }); setStep('server'); return; }
        try {
          id = (await addMcpServer({ name, description: about.description.trim(), icon: about.icon, mcp: read.mcp }, read.secrets)).id;
          setRecordId(id);
          void checkConnector(id);
        } catch (failure) {
          setProblem({ step: 'server', ...serverRefusal(failure, t) });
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

  const next = () => {
    if (done) { onClose(); return; }
    setProblem(null);
    if (step === 'about') {
      const wrong = !caps.inbound && !caps.mcp ? t('conn8.add.kindRequired') : null;
      const text = wrong ?? nameProblem(about.name, caps, entries, t);
      if (text) { setProblem({ step: 'about', text, ...(wrong ? {} : { field: 'target' }) }); return; }
    }
    if (step === 'server') {
      const read = readServer(server, t, takes);
      if ('problem' in read) { setProblem({ step, ...read.problem }); return; }
    }
    if (step === 'bots' && picked.size === 0) { setProblem({ step, text: t('conn8.add.botRequired') }); return; }
    if (step === 'bots' && !ends.check()) return;
    if (last) void add(); else setStep(steps[at + 1]!);
  };
  const retry = async () => {
    setBusy(true);
    const again = await issue(issued.filter(entry => entry.error).map(entry => entry.bot));
    setIssued(issued.map(entry => again.find(made => made.bot.id === entry.bot.id) ?? entry));
    setBusy(false);
  };

  const wrongHere = problem?.step === step ? problem : null;
  const title = to ? say(t, to.again ? 'conn8.again.title' : to.kind === 'bots' ? 'conn8.add.toBots' : 'conn8.add.toServer', { name: to.entry.name }) : t('conn8.add.title');
  return (
    <>
      {(touched || done) && <HoldTab />}
      <Dialog
        open={inFront} onClose={onClose} onSubmit={next} busy={busy} title={title} data-testid="conn8-add" data-step={step}
        // Its tokens are shown once, so only its own buttons close it then.
        stays={done} unsaved={touched && !done}
        footer={(
          <>
            {!done && at > 0 && <Button data-testid="conn8-add-back" onClick={() => { setProblem(null); setStep(steps[at - 1]!); }}>{t('conn8.add.back')}</Button>}
            {!done && at === 0 && <Button onClick={onClose}>{t('common.cancel')}</Button>}
            <Button variant="primary" type="submit" busy={busy} data-testid="conn8-add-next">
              {t(done ? 'conn8.add.done' : busy ? 'conn8.add.busy' : last ? (to?.again ? 'conn8.again.do' : to?.kind === 'bots' ? 'conn8.inbound.addBot' : 'conn8.add.save') : 'conn8.add.next')}
            </Button>
          </>
        )}
      >
        <div ref={body} className="conn-form">
          <p className="conn-line" role="status" data-testid="conn8-add-step">
            {say(t, 'conn8.add.step', { n: at + 1, of: steps.length, what: t(`conn8.add.step.${step}`) })}
          </p>
          {step === 'about' && (
            <>
              <Field group label={t('conn8.add.kind')} error={wrongHere && !wrongHere.field && wrongHere.text} errorTestId="conn8-add-error">
                <div className="conn-kinds">
                  {(['inbound', 'mcp'] as const).map(kind => (
                    <Checkbox key={kind} rowClass="conn-kind-pick" checked={caps[kind]} data-testid={`conn8-add-kind-${kind}`}
                              help={t(`conn8.add.kind.${kind}.line`)} onCheckedChange={on => { setCaps({ ...caps, [kind]: on }); setProblem(null); }}>
                      <strong>{t(`conn8.add.kind.${kind}`)}</strong>
                    </Checkbox>
                  ))}
                </div>
              </Field>
              <AboutFields value={about} usual={usualIcon(caps)} error={wrongHere?.field ? wrongHere.text : null}
                           hint={joins && say(t, 'conn8.add.joins', { name: joins.name })}
                           onChange={value => { setAbout(value); setProblem(null); }} />
            </>
          )}
          {step === 'server' && (
            <ServerFields value={server} focus takes={takes} problem={wrongHere?.field ? { ...wrongHere, field: wrongHere.field } : null}
                          onChange={value => { setServer(value); setProblem(null); }} />
          )}
          {step === 'bots' && (
            <>
              <PickBots bots={bots} inbound={inbound} taken={to?.entry} picked={picked} onPick={next => { setPicked(next); setProblem(null); }}
                        wake={wake} onWake={setWake} error={wrongHere?.text ?? null} />
              <EndFields ends={ends} several={picked.size > 1} />
            </>
          )}
          {done && (
            <Finished name={name} issued={issued} serverId={recordId} entries={entries} busy={busy} onRetry={() => void retry()} />
          )}
        </div>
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
  const free = bots.filter(bot => !taken || !liveLinks(taken.inbound).some(link => link.bot.id === bot.id));
  const counts = free.map(bot => inbound.of(bot.id));
  const limits = counts.find(one => one?.limits)?.limits ?? LIMITS;
  const total = counts.find(one => one?.usage)?.usage?.connectors ?? inbound.links.length;
  const room = Math.max(0, limits.connectors - total);
  const full = picked.size >= room;
  return (
    <>
      <Field group label={t('conn8.add.bots')} error={error} errorTestId="conn8-add-error"
             help={full && free.length > picked.size && <span data-testid="conn8-add-room">{say(t, room === 0 ? 'conn8.add.noRoom' : 'conn8.add.room', { n: room, max: limits.connectors })}</span>}>
        {free.length === 0 && <p className="conn-line">{t(bots.length === 0 ? 'conn8.add.noBots' : 'conn8.add.allBots')}</p>}
        {free.map((bot, index) => {
          const used = liveLinks(inbound.links.filter(link => link.bot.id === bot.id)).length;
          const none = used >= limits.connectors_per_bot;
          return (
            <Checkbox key={bot.id} rowClass="conn-bot-pick" checked={picked.has(bot.id)} disabled={none || (full && !picked.has(bot.id))}
                      data-testid={`conn8-add-bot-${bot.id}`} {...(index === 0 ? { 'data-autofocus': true } : {})}
                      onCheckedChange={on => {
                        const next = new Set(picked);
                        if (on) next.add(bot.id); else next.delete(bot.id);
                        onPick(next);
                      }}>
              <span className="conn-bot-words">
                <span aria-hidden><BotAvatar bot={bot} size={20} /></span>
                <span className="conn-bot-name">{bot.name}</span>
                <span className="conn-line">{say(t, none ? 'conn8.add.botFull' : 'conn8.add.botUsed', { n: used, max: limits.connectors_per_bot })}</span>
              </span>
            </Checkbox>
          );
        })}
      </Field>
      <Row label={t('conn8.wake.may')} labelId={`${id}-wake`} helpId={`${id}-wake-help`} help={say(t, wake ? 'conn8.wake.on' : 'conn8.wake.off', { n: limits.events_per_minute })}
           control={<Switch checked={wake} aria-labelledby={`${id}-wake`} aria-describedby={`${id}-wake-help`} data-testid="conn8-add-wake" onCheckedChange={onWake} />} />
    </>
  );
}

/** The tokens and how to use them: after Add, and after a new token. */
export function Tokens({ issued }: { issued: ReadonlyArray<{ bot: BotView; binding: BotConnector; token: string | null }> }) {
  const t = useT();
  return (
    <>
      <div>
        {issued.map(({ bot, binding, token }) => (
          <Row key={bot.id} leading={<span aria-hidden><BotAvatar bot={bot} size={20} /></span>} label={bot.name} help={leftWords(binding, Date.now(), t)}
               control={token ? <TokenField token={token} label={say(t, 'conn8.token.of', { bot: bot.name })} testId={`conn8-token-${bot.id}`} />
                 : <span className="ui-row-value">{t('conn8.token.none')}</span>} />
        ))}
        <p className="conn-line" data-testid="conn8-token-once">{t(issued.length === 1 ? 'conn8.token.once' : 'conn8.token.onceMany')}</p>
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
    <div className="conn-form" data-testid="conn8-finished">
      <h3 tabIndex={-1} data-autofocus>{say(t, server && !server.mounted ? 'conn8.add.added' : 'conn8.add.ready', { name })}</h3>
      {failed.length > 0 && (
        <Alert tone="danger" data-testid="conn8-add-failed"
               action={<Button size="sm" icon={<RotateCcw />} disabled={busy} data-testid="conn8-add-retry" onClick={onRetry}>{t('conn8.retry')}</Button>}>
          {failed.map(({ bot, error }) => <p key={bot.id}>{say(t, 'conn8.add.failedFor', { bot: bot.name, why: error ?? '' })}</p>)}
        </Alert>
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
  const why = failed ?? healthReason(entry.health, t, signIn(entry, useTakes().headers));
  return (
    <Row
      data-testid="conn8-add-server" leading={<EntryIcon entry={entry} />} label={<HealthStatus health={entry.health} />}
      help={(
        <>
          <div aria-live="polite">{why ?? (tested?.ok ? say(t, tested.tools === 1 ? 'conn8.test.one' : 'conn8.test.many', { n: tested.tools })
            : entry.health.state === 'found' ? t('conn8.health.foundLine') : '')}</div>
          {!entry.mounted && <Status state="setup" data-testid="conn8-add-not-yet">{t('conn8.agents.command')}</Status>}
        </>
      )}
      control={<Button size="sm" icon={<Play />} disabled={!!running} data-testid="conn8-add-test" onClick={() => void testConnector(entry.id)}>{t(running === 'test' ? 'conn8.testing' : 'conn8.test')}</Button>}
    />
  );
}
