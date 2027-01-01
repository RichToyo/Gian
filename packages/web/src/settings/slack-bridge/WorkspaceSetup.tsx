/**
 * Settings › Slack Bridge › Bots › "Workspace setup" (v0.8.6): the one place
 * for what the whole workspace needs, done once. Gian's own app in Slack with
 * its three tokens, the app configuration pair, your member ID, what the app
 * lacks in Slack and its update, and Create Slack channels automatically.
 *
 * It is calm when all is done: a line for each thing with its state. A field
 * is only in the dialog somebody opens for it, and everything here applies at
 * once. What each thing is comes from setup-model.ts.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Copy, KeyRound, MoreHorizontal, RefreshCw, Trash2 } from 'lucide-react';
import {
  loadSlackBridgePrimaryManifest,
  type SlackBridgePrimaryTestResult,
  type SlackBridgeStatus,
  type SlackConfigTokenStatus,
} from '../../api.js';
import { toast } from '../../feedback.js';
import {
  checkSlackBridgePrimaryApp,
  saveSlackBridgeConfig,
  saveSlackBridgeSharedTokens,
  testSlackBridgeShared,
  updateSlackBridgePrimaryApp,
  type SlackBridgeDispatch,
} from '../../operations/slack-bridge.js';
import { Button, IconButton, Row, Section, Status, Switch, useMenuButton, type StatusState } from '../../ui/index.js';
import { formatDayTime } from '@gian/shared';
import { SlackLinkButton, UpdateAppDialog } from './AppDialogs.js';
import { errorText, fmt, type Translate } from './copy.js';
import { ClearDialog, MemberDialog } from './CredentialDialogs.js';
import { detailLeadKey, rowErrorLeadKey } from './error-copy.js';
import { BotState, CheckList, failureCauses, Note, sharedChecks } from './parts.js';
import { keepAppUpdate, onAppUpdate, PHASE_LOOK, readAppUpdate, SETUP_THINGS, tokensBehind, workspaceSetup, type AppUpdate, type SetupThing, type SetupToken, type ThingState, type WorkspaceSetup } from './setup-model.js';
import { formatSince, maskedDisplay, normalizeState, sharedConfigured, slackLink } from './status-model.js';
import { whyKey, WorkspaceTokensDialog } from './WorkspaceTokensDialog.js';

/** `check`: tried by the check of the app, which says what came of it itself. */
type Tried = { result: SlackBridgePrimaryTestResult; check?: boolean } | { text: string };

export interface WorkspaceSetupModel {
  setup: WorkspaceSetup;
  tried: Tried | null;
  setTried: (next: Tried | null) => void;
  setUpdate: (next: AppUpdate | null) => void;
  setLink: (next: AppUpdate) => void;
}

/** What the card and its part's tab say. The page keeps it, so a test and an
 *  update that isn't finished are still there when the part is opened again. */
export function useWorkspaceSetup(status: SlackBridgeStatus, pair: SlackConfigTokenStatus | null): WorkspaceSetupModel {
  const [tried, setTried] = useState<Tried | null>(null);
  const [update, setKept] = useState<AppUpdate | null>(readAppUpdate);
  const setUpdate = useCallback((next: AppUpdate | null) => { keepAppUpdate(next); setKept(next); }, []);
  useEffect(() => onAppUpdate(() => setKept(readAppUpdate())), []);
  const [link, setLink] = useState<AppUpdate | null>(null);
  // A Host that remembers it has the only word, also when it is over there.
  const remembers = status.primaryManifestAudit?.reinstallPending !== undefined;
  useEffect(() => { if (remembers) setUpdate(null); }, [remembers, setUpdate]);
  // A test's result goes when the app's connection changes.
  const live = `${status.primaryApp.connectionState}|${status.primaryApp.errorCode ?? ''}`;
  const before = useRef(live);
  useEffect(() => {
    if (before.current === live) return;
    before.current = live;
    setTried(null);
  }, [live]);
  return { setup: workspaceSetup(status, { pair, test: tried && 'result' in tried ? tried.result : null, update, link }), tried, setTried, setUpdate, setLink };
}

type Open =
  | { kind: 'tokens'; only?: SetupToken }
  | { kind: 'member' }
  | { kind: 'clear'; thing: Exclude<SetupThing, 'pair'> }
  | { kind: 'update' };

const THING_LOOK: Record<ThingState, { state: StatusState; word: string }> = {
  missing: { state: 'off', word: 'slackBridge.credential.notSet' },
  saved: { state: 'ready', word: 'slackBridge.credential.stored' },
  partial: { state: 'failed', word: 'slackBridge.credential.incomplete' },
  expired: { state: 'off', word: 'slackBridge.workspace.ranOut' },
  rejected: { state: 'failed', word: 'slackBridge.workspace.rejected' },
};

/** Where Search goes for one of them. */
const ANCHOR: Partial<Record<SetupThing, string>> = {
  user: 'settings-control-slackBridge.ownerToken', pair: 'settings-control-slackBridge.appManagement', member: 'settings-control-slackBridge.member',
};

export function WorkspaceSetupCard({ t, model, status, pair, renewing, dispatch, replace, refresh, onPair, onRenewPair, onClearPair }: {
  t: Translate;
  model: WorkspaceSetupModel;
  status: SlackBridgeStatus;
  /** What the Host knows of the pair; null on one without onboarding. */
  pair: SlackConfigTokenStatus | null;
  renewing: boolean;
  dispatch: SlackBridgeDispatch | null;
  replace: (status: SlackBridgeStatus) => void;
  refresh: () => Promise<SlackBridgeStatus | null>;
  onPair: () => void;
  onRenewPair: () => void;
  onClearPair: () => void;
}) {
  const { setup, tried, setTried, setUpdate, setLink } = model;
  const { things, missing, phase, check, manages } = setup;
  const primary = status.primaryApp;
  const [open, setOpen] = useState<Open | null>(null);
  const [testing, setTesting] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkFailed, setCheckFailed] = useState<string | null>(null);
  /** The app's page in Slack, once a check from here has found all of it. */
  const [found, setFound] = useState<{ appId: string; link: string | null } | null>(null);
  const [pendingAuto, setPendingAuto] = useState<boolean | null>(null);
  const configured = sharedConfigured(primary);
  // While the bridge is off, the Host has no state for an app that is set up.
  const live = normalizeState(primary.connectionState);
  const state = !configured ? 'unconfigured' : live === 'unconfigured' ? 'stopped' : live;
  const autoAllowed = primary.botTokenSet;

  const saved = (answer: SlackBridgeStatus, words: string) => {
    setOpen(null);
    setTried(null);
    replace(answer);
    toast({ kind: 'success', message: t(words) });
  };

  const test = async (byCheck = false): Promise<boolean> => {
    setTesting(true);
    setTried(null);
    try {
      const result = await testSlackBridgeShared(dispatch);
      setTried({ result, check: byCheck });
      return result.ok;
    } catch (error) {
      setTried({ text: errorText(t, error) });
      return false;
    } finally { setTesting(false); }
  };

  const look = async (appId: string) => {
    if (checking) return;
    setChecking(true);
    setCheckFailed(null);
    setFound(null);
    let waited = false, right = false, link: string | undefined;
    try {
      const { diff, oauth_url: page, reinstall_pending: pending } = await checkSlackBridgePrimaryApp(dispatch, appId);
      link = page;
      setLink({ appId, ...(page ? { oauthUrl: page } : {}) });
      // After an update its settings are always right. What installing it again
      // may have changed is the tokens, so those are tried, too.
      waited = check?.kind === 'waiting' || !!pending;
      right = !diff.needs_update && (!waited || await test(true));
      if (right || diff.needs_update) setUpdate(null);
    } catch (error) {
      setCheckFailed(errorText(t, error, 'apps'));
      // The new tokens may be there although Slack doesn't show the app now.
      if (status.primaryManifestAudit?.reinstallPending) await test(true);
    }
    // A Host that remembers the update says whether it is over.
    const now = await refresh() ?? status;
    if (right && !now.primaryManifestAudit?.reinstallPending) {
      setFound({ appId, link: slackLink(link) });
      if (waited) { setTried(null); toast({ kind: 'success', message: t('slackBridge.workspace.check.done') }); }
    }
    setChecking(false);
  };

  const setAuto = (on: boolean) => {
    if (pendingAuto !== null) return;
    setPendingAuto(on);
    saveSlackBridgeConfig(dispatch, { autoChannels: on }).then(
      answer => { setPendingAuto(null); replace(answer); },
      (error: unknown) => {
        setPendingAuto(null);
        toast({ kind: 'error', message: fmt(t, on ? 'slackBridge.workspace.auto.failedOn' : 'slackBridge.workspace.auto.failedOff', { error: errorText(t, error) }) });
      },
    );
  };

  const more = useMenuButton(() => [
    { id: 'manifest', label: t('slackBridge.menu.manifest'), icon: Copy, onSelect: () => {
      loadSlackBridgePrimaryManifest().then(manifest => navigator.clipboard.writeText(manifest.manifestJson)).then(
        () => toast({ kind: 'success', message: t('slackBridge.manifest.copied') }),
        (error: unknown) => toast({ kind: 'error', message: fmt(t, 'slackBridge.manifest.copyFailed', { error: errorText(t, error) }) }),
      );
    } },
    { id: 'replace', label: t('slackBridge.menu.replace'), icon: KeyRound, onSelect: () => setOpen({ kind: 'tokens' }) },
  ], { label: fmt(t, 'slackBridge.action.more', { name: t('slackBridge.workspace.gian') }), align: 'end' });

  const gianHelp = (): string | null => {
    if (phase === 'first') return t('slackBridge.workspace.gian.first');
    // An older Host does without them; it says what is missing once it is begun.
    if (missing.length > 0 && phase !== 'optional' && (manages || phase === 'half')) {
      const names = missing.filter(thing => manages || thing === 'bot' || thing === 'app' || things[thing] === 'partial');
      return fmt(t, 'slackBridge.workspace.gian.missing', { names: names.map(thing => t(`slackBridge.workspace.name.${thing}`)).join(', ') });
    }
    // Why, and that Gian keeps trying, stands in its note.
    if (state === 'error') return null;
    if (state !== 'connected') return t(`slackBridge.workspace.gian.${state === 'unconfigured' ? 'first' : state}`);
    const since = formatSince(primary.connectedAt);
    return since ? fmt(t, 'slackBridge.workspace.gian.connected', { time: since }) : t('slackBridge.workspace.gian.connectedNoTime');
  };

  const summary = gianHelp();

  let note: ReactNode = null;
  const dismiss = { onDismiss: () => setTried(null), dismissLabel: t('slackBridge.common.dismiss') };
  const replaceAll = <Button size="sm" onClick={() => setOpen({ kind: 'tokens' })}>{t('slackBridge.menu.replace')}</Button>;
  // What the update added isn't in the tokens yet: the app waits to be installed again.
  const behind = check?.kind === 'waiting' && tried && 'result' in tried ? tokensBehind(tried.result) : [];
  const notYet = behind.length === 0 ? null : t(`slackBridge.workspace.waiting.behind.${behind.length > 1 ? 'both' : behind[0] === 'user' && things.user === 'missing' ? 'noUser' : behind[0]}`);
  if (tried && 'result' in tried && !(tried.check && notYet)) {
    const { result } = tried;
    note = (
      <Note tone={result.ok ? 'ok' : 'err'} title={t(result.ok ? 'slackBridge.test.ok' : 'slackBridge.test.fail')} testId="sb-setup-test" {...dismiss} action={!result.ok && replaceAll}>
        <CheckList items={sharedChecks(t, result)} />
        {!result.ok && <span>{[...(notYet ? [notYet] : failureCauses(t, { authTest: result.authTest, socketMode: result.socketMode, userAuth: result.userAuth })), t('slackBridge.test.unchanged')].join(' ')}</span>}
      </Note>
    );
  } else if (tried && 'text' in tried) {
    note = <Note tone="err" title={t('slackBridge.test.fail')} testId="sb-setup-test" {...dismiss}><span>{tried.text}</span></Note>;
  } else if (state === 'error') {
    note = (
      <Note tone="err" title={t(rowErrorLeadKey(primary.errorCode))} testId="sb-setup-error">
        {primary.lastError && <span className="mono">{primary.lastError}</span>}
        <span>{t('slackBridge.error.retry')}</span>
      </Note>
    );
  }

  const masked: Partial<Record<SetupThing, string>> = {
    bot: maskedDisplay(primary.botTokenMasked), app: maskedDisplay(primary.appTokenMasked), member: status.ownerSlackUserId,
    ...(pair && pair.expires_at > 0 ? { pair: fmt(t, things.pair === 'expired' ? 'slackBridge.apps.ranOut' : 'slackBridge.apps.goodUntil', { when: formatDayTime(pair.expires_at * 1000, new Date()) }) } : {}),
  };
  const change = (thing: SetupThing) => (thing === 'pair' ? onPair() : setOpen(thing === 'member' ? { kind: 'member' } : { kind: 'tokens', only: thing }));

  return (
    <>
      <Section id="settings-control-slackBridge.workspace" data-testid="sb-setup" data-phase={phase} title={t('slackBridge.workspace.title')}
               about={t(manages ? 'slackBridge.workspace.about' : 'slackBridge.workspace.aboutOptional')}
               aside={<Status state={PHASE_LOOK[phase]} data-testid="sb-setup-phase">{t(`slackBridge.workspace.phase.${phase}`)}</Status>}>
        <Row data-testid="sb-setup-gian" data-state={state} label={t('slackBridge.workspace.gian')} help={summary && <span data-testid="sb-setup-summary">{summary}</span>}
          control={!configured ? (
            <Button size="sm" variant={phase === 'first' && manages ? 'primary' : 'secondary'} onClick={() => setOpen({ kind: 'tokens' })} data-testid="sb-setup-open">{t('slackBridge.workspace.setUp')}</Button>
          ) : (
            <>
              <BotState state={state} t={t} />
              <Button size="sm" busy={testing} onClick={() => void test().then(() => { if (status.primaryManifestAudit?.reinstallPending) void refresh(); })} data-testid="sb-setup-test-button">{t(testing ? 'slackBridge.action.testing' : 'slackBridge.action.test')}</Button>
              <IconButton size="sm" label={fmt(t, 'slackBridge.action.more', { name: t('slackBridge.workspace.gian') })} icon={<MoreHorizontal />} {...more.button} data-testid="sb-setup-more" />
              {more.menu}
            </>
          )}>
          <div className="slb-under" aria-live="polite">{note}</div>
        </Row>

        {SETUP_THINGS.map(thing => (
          <ThingRow key={thing} t={t} thing={thing} state={things[thing]} manages={manages} value={masked[thing]} {...(ANCHOR[thing] ? { id: ANCHOR[thing] } : {})}
            onChange={() => change(thing)} onRemove={() => (thing === 'pair' ? onClearPair() : setOpen({ kind: 'clear', thing }))}
            {...(thing === 'pair' && pair?.configured ? { onRenew: onRenewPair, renewing } : {})} />
        ))}

        {check && <CheckRow t={t} setup={setup} checking={checking} failed={checkFailed} found={found} notYet={tried && 'result' in tried && tried.check ? notYet : null} onCheck={look} onReview={() => setOpen({ kind: 'update' })} onTokens={() => setOpen({ kind: 'tokens' })} />}

        <Row id="settings-control-slackBridge.autoChannels" data-testid="sb-auto-row" label={t('slackBridge.workspace.auto')} helpId="sb-auto-help" off={!autoAllowed}
          help={t(autoAllowed ? 'slackBridge.workspace.auto.hint' : 'slackBridge.workspace.auto.needsBot')}
          control={<Switch checked={pendingAuto ?? status.autoChannels} label={t('slackBridge.workspace.auto')} disabled={!autoAllowed} aria-describedby="sb-auto-help" onCheckedChange={setAuto} data-testid="sb-auto-switch" />} />
      </Section>

      {open?.kind === 'tokens' && (
        <WorkspaceTokensDialog t={t} setup={setup} only={open.only} status={status} dispatch={dispatch} onClose={() => setOpen(null)}
          onSaved={answer => saved(answer, 'slackBridge.workspace.tokens.saved')} />
      )}
      {open?.kind === 'member' && (
        <MemberDialog t={t} saved={status.ownerSlackUserId} dispatch={dispatch} onClose={() => setOpen(null)} onSaved={answer => saved(answer, 'slackBridge.workspace.memberSaved')} />
      )}
      {open?.kind === 'clear' && (
        <ClearDialog
          t={t}
          thing={open.thing}
          title={t(`slackBridge.workspace.clear.${open.thing}`)}
          body={t(`slackBridge.workspace.clear.${open.thing}.body${open.thing === 'user' && !manages ? 'Older' : ''}`)}
          confirm={t('slackBridge.workspace.clear.yes')}
          clear={async () => replace(await (open.thing === 'member' ? saveSlackBridgeConfig(dispatch, { ownerSlackUserId: '' })
            : saveSlackBridgeSharedTokens(dispatch, { [open.thing === 'bot' ? 'primaryBotToken' : open.thing === 'app' ? 'primaryAppToken' : 'userToken']: '' })))}
          onClose={() => setOpen(null)}
          onCleared={() => { const { thing } = open; setOpen(null); setTried(null); toast({ kind: 'success', message: t(`slackBridge.workspace.cleared.${thing}`) }); }}
        />
      )}
      {open?.kind === 'update' && check?.kind === 'lacks' && (
        <UpdateAppDialog
          t={t}
          title={t('slackBridge.workspace.update.ask')}
          appId={check.appId}
          adds
          diff={check.diff}
          after={t(check.diff.missing_scopes.length + (check.diff.missing_user_scopes?.length ?? 0) > 0 ? 'slackBridge.workspace.update.after' : 'slackBridge.workspace.update.afterSettings')}
          update={async () => {
            const result = await updateSlackBridgePrimaryApp(dispatch, check.appId);
            setLink({ appId: result.appId, ...(result.oauthUrl ? { oauthUrl: result.oauthUrl } : {}) });
            if (result.reinstallPending !== undefined) await refresh();
            return result;
          }}
          onClose={() => setOpen(null)}
          onDone={result => {
            setOpen(null);
            setFound(null);
            // This Host has said by now what is left to do.
            if (result.reinstallPending !== undefined) {
              if (!result.reinstallPending) toast({ kind: 'success', message: t('slackBridge.workspace.check.done') });
              return;
            }
            setUpdate({ appId: result.appId, oauthUrl: result.oauthUrl ?? result.installUrl });
            void refresh();
          }}
        />
      )}
    </>
  );
}

/** One thing: its name, what is known of it, its state. Once it is saved, what
 *  it is for stands in its dialog. */
function ThingRow({ t, thing, state, manages, value, id, onChange, onRemove, onRenew, renewing = false }: {
  t: Translate;
  thing: SetupThing;
  state: ThingState;
  manages: boolean;
  value?: string | undefined;
  id?: string | undefined;
  onChange: () => void;
  onRemove: () => void;
  onRenew?: () => void;
  renewing?: boolean;
}) {
  const label = t(`slackBridge.workspace.${thing}`);
  const { state: look, word } = THING_LOOK[state];
  const changeWord = t(thing === 'member' ? 'slackBridge.workspace.change' : 'slackBridge.credential.replace');
  const more = useMenuButton(() => [
    { id: 'replace', label: changeWord, icon: KeyRound, onSelect: onChange },
    ...(onRenew ? [{ id: 'renew', label: t('slackBridge.apps.renew'), icon: RefreshCw, disabled: renewing, onSelect: onRenew }] : []),
    { kind: 'separator', id: 'sep' },
    { id: 'remove', label: t('slackBridge.workspace.remove'), icon: Trash2, danger: true, onSelect: onRemove },
  ], { label: fmt(t, 'slackBridge.action.more', { name: label }), align: 'end' });
  const help = state === 'missing' ? `${t(whyKey(thing, manages))} ${t(`slackBridge.workspace.${thing}.where`)}`
    : state === 'partial' ? t('slackBridge.apps.pairPartial')
    : state === 'rejected' ? t('slackBridge.workspace.rejectedHelp')
    : state === 'expired' ? t('slackBridge.apps.renews') : null;
  return (
    <Row
      id={id}
      data-testid={`sb-setup-${thing}`}
      data-state={state}
      label={<>{label}{state !== 'missing' && value && <span className={thing === 'pair' ? 'slb-value' : 'slb-value mono'}>{value}</span>}</>}
      help={help}
      control={(
        <>
          <Status state={look} data-testid={`sb-setup-${thing}-state`}>{t(word)}</Status>
          {(state === 'missing' || state === 'partial' || state === 'rejected') && (
            <Button size="sm" onClick={onChange} data-testid={`sb-setup-${thing}-set`}>{t(state === 'missing' ? 'slackBridge.credential.set' : 'slackBridge.credential.replace')}</Button>
          )}
          {state === 'expired' && onRenew && <Button size="sm" busy={renewing} onClick={onRenew} data-testid="sb-setup-pair-renew">{t('slackBridge.apps.renew')}</Button>}
          {state !== 'missing' && (
            <>
              <IconButton size="sm" label={fmt(t, 'slackBridge.action.more', { name: label })} icon={<MoreHorizontal />} {...more.button} data-testid={`sb-setup-${thing}-more`} />
              {more.menu}
            </>
          )}
        </>
      )}
    />
  );
}

/** What Gian's app lacks in Slack, its update, and what is left to do there.
 *  It is never "up to date" before a check has said so. */
function CheckRow({ t, setup, checking, failed, found, notYet, onCheck, onReview, onTokens }: {
  t: Translate;
  setup: WorkspaceSetup;
  checking: boolean;
  failed: string | null;
  found: { appId: string; link: string | null } | null;
  /** Why it still waits after a check. */
  notYet: string | null;
  onCheck: (appId: string) => Promise<void>;
  onReview: () => void;
  onTokens: () => void;
}) {
  const check = setup.check!;
  const again = (words: string, quiet = false) => 'appId' in check && (
    <Button size="sm" variant={quiet ? 'ghost' : 'secondary'} busy={checking} onClick={() => void onCheck(check.appId)} data-testid="sb-setup-check-now">
      {t(checking ? 'slackBridge.workspace.check.busy' : words)}
    </Button>
  );
  const byPair = setup.things.pair === 'rejected';
  const [look, word]: [StatusState, string] = failed || (check.kind === 'failed' && !byPair) ? ['failed', 'slackBridge.workspace.check.failed']
    : check.kind === 'complete' ? ['ready', 'slackBridge.workspace.check.complete']
    : check.kind === 'lacks' ? ['needs', 'slackBridge.workspace.phase.update']
    : check.kind === 'waiting' ? ['needs', 'slackBridge.workspace.phase.waiting']
    : ['off', 'slackBridge.workspace.check.unchecked'];
  const complete = check.kind === 'complete' && found?.appId === check.appId ? found : null;
  const help = failed
    ?? (check.kind === 'blocked' ? t(`slackBridge.workspace.check.${check.by === 'pair' ? 'byPair' : check.by === 'app' ? 'byApp' : 'unreadable'}`)
    : check.kind === 'unchecked' ? t('slackBridge.workspace.check.uncheckedHelp')
    : check.kind === 'failed' ? t(byPair ? 'slackBridge.workspace.check.byBadPair' : detailLeadKey(check.code, 'apps'))
    : complete ? t('slackBridge.workspace.check.completeNote') : null);
  const steps = check.kind === 'waiting' ? [
    { id: 'install', words: t('slackBridge.workspace.waiting.install'), control: slackLink(check.oauthUrl) && (
      <SlackLinkButton href={slackLink(check.oauthUrl)!} testId="sb-setup-install">{t('slackBridge.workspace.waiting.open')}</SlackLinkButton>
    ) },
    { id: 'tokens', words: t('slackBridge.workspace.waiting.tokens'), control: <Button size="sm" onClick={onTokens} data-testid="sb-setup-new-tokens">{t('slackBridge.menu.replace')}</Button> },
    { id: 'check', words: t('slackBridge.workspace.waiting.check'), control: again('slackBridge.workspace.check.again') },
  ] : [];
  return (
    <Row
      data-testid="sb-setup-check"
      data-check={check.kind}
      label={<>{t('slackBridge.workspace.check')}{'appId' in check && <span className="slb-value mono">{check.appId}</span>}</>}
      help={help}
      control={(
        <>
          <Status state={look} data-testid="sb-setup-check-state">{t(word)}</Status>
          {complete?.link && <SlackLinkButton href={complete.link} testId="sb-setup-open-app">{t('slackBridge.workspace.check.openApp')}</SlackLinkButton>}
          {check.kind === 'unchecked' ? again('slackBridge.workspace.check.now')
            : check.kind === 'failed' ? again('slackBridge.workspace.check.again', byPair)
            : (check.kind === 'complete' || check.kind === 'lacks') && again('slackBridge.workspace.check.again', true)}
        </>
      )}
    >
      <div aria-live="polite">
        {check.kind === 'lacks' && (
          <Note tone="warn" title={t('slackBridge.workspace.update.title')} testId="sb-setup-lacks"
                action={<Button size="sm" variant="primary" onClick={onReview} data-testid="sb-setup-review">{t('slackBridge.workspace.update.review')}</Button>}>
            <span>{t('slackBridge.workspace.update.body')}</span>
          </Note>
        )}
        {steps.length > 0 && (
          <Note tone="warn" title={t('slackBridge.workspace.waiting.title')} testId="sb-setup-waiting">
            {notYet && <span data-testid="sb-setup-not-yet">{notYet}</span>}
            <ol className="slb-app-steps">{steps.map(step => <li key={step.id}><span>{step.words}</span>{step.control}</li>)}</ol>
          </Note>
        )}
      </div>
    </Row>
  );
}
