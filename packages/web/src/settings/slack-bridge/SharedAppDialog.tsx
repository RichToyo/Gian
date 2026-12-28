/**
 * The legacy shared app's tokens (slack-bridge.md §5): one row per token with
 * its masked value, Replace… (a write-only field) and Remove (asks, then sends
 * `""` for that token with Save). Check with Slack sends the typed tokens
 * to `POST /primary/test`; Save sends only the changed token fields, applied
 * at once, so no secret ever sits in the page form.
 *
 * 0.8.3: the owner `xoxp-` token is no longer part of the shared app. It has
 * its own row under You on Slack (`PUT /config` `userToken`), so this dialog
 * never sends `primaryUserToken`.
 */
import { useEffect, useRef, useState } from 'react';
import { Copy, Stethoscope } from 'lucide-react';
import {
  loadSlackBridgePrimaryManifest,
  SlackBridgeRequestError,
  type SlackBridgeConfigPatch,
  type SlackBridgePrimaryApp,
  type SlackBridgePrimaryTestResult,
  type SlackBridgeStatus,
} from '../../api.js';
import { saveSlackBridgeSharedTokens, testSlackBridgeShared, type SlackBridgeDispatch } from '../../operations/slack-bridge.js';
import { confirm } from '../../feedback.js';
import { Button, Dialog, Row } from '../../ui/index.js';
import { errorText, fmt, type Translate } from './copy.js';
import { CheckList, failureCauses, Note, SecretNote, sharedChecks, TokenField } from './parts.js';
import { maskedDisplay, TOKEN_PREFIX, tokenValid, type TokenKind } from './status-model.js';

type Mode = 'idle' | 'replace' | 'removed';

type SharedKind = Extract<TokenKind, 'bot' | 'app'>;

const KINDS: SharedKind[] = ['bot', 'app'];

const LABEL: Record<SharedKind, string> = {
  bot: 'slackBridge.field.botToken',
  app: 'slackBridge.field.appToken',
};
const HINT: Record<SharedKind, string> = {
  bot: 'slackBridge.field.botTokenHint',
  app: 'slackBridge.field.appTokenHint',
};
const PREFIX_ERROR: Record<SharedKind, string> = {
  bot: 'slackBridge.field.prefixBot',
  app: 'slackBridge.field.prefixApp',
};
const NAME: Record<SharedKind, string> = {
  bot: 'slackBridge.shared.tokenBot',
  app: 'slackBridge.shared.tokenApp',
};
const PATCH_KEY: Record<SharedKind, 'primaryBotToken' | 'primaryAppToken'> = {
  bot: 'primaryBotToken',
  app: 'primaryAppToken',
};

function savedState(primary: SlackBridgePrimaryApp, kind: SharedKind): { set: boolean; masked: string | undefined } {
  if (kind === 'bot') return { set: primary.botTokenSet, masked: primary.botTokenMasked };
  return { set: primary.appTokenSet, masked: primary.appTokenMasked };
}

export function SharedAppDialog({ t, primary, secretBackend, dispatch, onClose, onSaved }: {
  t: Translate;
  primary: SlackBridgePrimaryApp;
  secretBackend: string;
  dispatch: SlackBridgeDispatch | null;
  onClose: () => void;
  onSaved: (status: SlackBridgeStatus) => void;
}) {
  const refs = { bot: useRef<HTMLInputElement>(null), app: useRef<HTMLInputElement>(null) };
  const [modes, setModes] = useState<Record<SharedKind, Mode>>({ bot: 'idle', app: 'idle' });
  const [typed, setTyped] = useState<Record<SharedKind, boolean>>({ bot: false, app: false });
  const [valid, setValid] = useState<Record<SharedKind, boolean>>({ bot: true, app: true });
  const [errors, setErrors] = useState<Partial<Record<SharedKind | 'top', string | null>>>({});
  const [busy, setBusy] = useState<'check' | 'save' | null>(null);
  const [result, setResult] = useState<SlackBridgePrimaryTestResult | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);

  // Token values never outlive the dialog.
  useEffect(() => () => {
    for (const ref of Object.values(refs)) if (ref.current) ref.current.value = '';
  }, []);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const valueOf = (kind: SharedKind) => (modes[kind] === 'replace' ? refs[kind].current?.value.trim() ?? '' : '');

  const read = (kind: SharedKind) => {
    const value = refs[kind].current?.value ?? '';
    setTyped(current => ({ ...current, [kind]: value.trim() !== '' }));
    setValid(current => ({ ...current, [kind]: value.trim() === '' || tokenValid(kind, value) }));
    setResult(null);
  };
  const blur = (kind: SharedKind) => {
    const value = refs[kind].current?.value ?? '';
    const ok = value.trim() === '' || tokenValid(kind, value);
    setErrors(current => ({ ...current, [kind]: ok ? null : t(PREFIX_ERROR[kind]) }));
  };
  const setMode = (kind: SharedKind, mode: Mode) => {
    setModes(current => ({ ...current, [kind]: mode }));
    if (mode !== 'replace') {
      if (refs[kind].current) refs[kind].current.value = '';
      setTyped(current => ({ ...current, [kind]: false }));
      setValid(current => ({ ...current, [kind]: true }));
      setErrors(current => ({ ...current, [kind]: null }));
    }
    setResult(null);
  };

  const remove = async (kind: SharedKind) => {
    const token = t(NAME[kind]);
    if (await confirm({
      title: fmt(t, 'slackBridge.shared.removeConfirm', { token }), message: t('slackBridge.shared.removeBody'),
      confirmLabel: t('slackBridge.shared.removeYes'), cancelLabel: t('slackBridge.shared.removeNo'), danger: true,
    })) setMode(kind, 'removed');
  };

  const allValid = KINDS.every(kind => valid[kind]);
  const changed = KINDS.some(kind => (modes[kind] === 'replace' && typed[kind]) || modes[kind] === 'removed');
  const canSave = changed && allValid && busy === null;
  const canCheck = allValid && busy === null;

  const copy = async () => {
    setCopyFailed(false);
    try {
      const manifest = await loadSlackBridgePrimaryManifest();
      await navigator.clipboard.writeText(manifest.manifestJson);
      setCopied(true);
    } catch {
      setCopyFailed(true);
    }
  };

  const check = () => {
    if (!canCheck) return;
    setBusy('check');
    setErrors(current => ({ ...current, top: null }));
    setResult(null);
    // Only typed values travel; the Host falls back to the saved ones.
    const body: { botToken?: string; appToken?: string } = {};
    for (const kind of KINDS) {
      const value = valueOf(kind);
      if (value) body[`${kind}Token` as 'botToken' | 'appToken'] = value;
    }
    testSlackBridgeShared(dispatch, body).then(
      answer => { setBusy(null); setResult(answer); },
      (error: unknown) => {
        setBusy(null);
        const failure = error instanceof SlackBridgeRequestError ? error : null;
        setErrors(current => ({ ...current, top: failure?.status === 0 ? t('slackBridge.connect.offline') : errorText(t, error) }));
      },
    );
  };

  const save = () => {
    if (!canSave) return;
    setBusy('save');
    setErrors(current => ({ ...current, top: null }));
    const patch: Pick<SlackBridgeConfigPatch, 'primaryBotToken' | 'primaryAppToken'> = {};
    for (const kind of KINDS) {
      if (modes[kind] === 'removed') patch[PATCH_KEY[kind]] = '';
      else {
        const value = valueOf(kind);
        if (value) patch[PATCH_KEY[kind]] = value;
      }
    }
    saveSlackBridgeSharedTokens(dispatch, patch).then(
      status => onSaved(status),
      (error: unknown) => {
        setBusy(null);
        const failure = error instanceof SlackBridgeRequestError ? error : null;
        setErrors(current => ({ ...current, top: failure?.status === 0 ? t('slackBridge.connect.offline') : errorText(t, error) }));
      },
    );
  };

  return (
    <Dialog
      title={t('slackBridge.shared.title')}
      onClose={onClose}
      busy={busy !== null}
      onSubmit={save}
      description={t('slackBridge.shared.intro')}
      error={errors.top}
      errorTestId="sb-shared-error"
      data-testid="sb-shared-dialog"
      footer={(
        <>
          <Button className="is-apart" icon={<Stethoscope />} busy={busy === 'check'} onClick={check} disabled={!canCheck} data-testid="sb-shared-check">
            {busy === 'check' ? t('slackBridge.shared.checking') : t('slackBridge.shared.check')}
          </Button>
          <Button onClick={onClose} data-testid="sb-shared-cancel">{t('slackBridge.common.cancel')}</Button>
          <Button variant="primary" type="submit" busy={busy === 'save'} disabled={!canSave} data-testid="sb-shared-save">
            {busy === 'save' ? t('slackBridge.replace.saving') : t('slackBridge.shared.save')}
          </Button>
        </>
      )}
    >
      <Row label={t('slackBridge.shared.copyIntro')} control={(
        <Button size="sm" icon={<Copy />} onClick={() => void copy()} data-testid="sb-shared-copy">
          {copied ? t('slackBridge.connect.copied') : t('slackBridge.shared.copyManifest')}
        </Button>
      )} />
      {copyFailed && <Note tone="err" alert title={t('slackBridge.connect.manifestError')} testId="sb-shared-copy-error" />}

      {KINDS.map(kind => {
        const saved = savedState(primary, kind);
        const mode = modes[kind];
        const tokenName = t(NAME[kind]);
        return (
          <Row
            key={kind}
            data-token={kind}
            data-testid={`sb-shared-row-${kind}`}
            label={t(LABEL[kind])}
            help={mode === 'removed' ? t('slackBridge.shared.removed')
              : saved.set ? <span className="mono">{maskedDisplay(saved.masked) || `${TOKEN_PREFIX[kind]}••••`}</span>
              : t('slackBridge.shared.notSet')}
            control={mode === 'idle' ? (
              <>
                <Button size="sm" onClick={() => setMode(kind, 'replace')} data-testid={`sb-shared-replace-${kind}`}>
                  {saved.set ? t('slackBridge.shared.replace') : t('slackBridge.shared.add')}
                </Button>
                {saved.set && (
                  <Button size="sm" variant="danger-soft" onClick={() => { void remove(kind); }} data-testid={`sb-shared-remove-${kind}`}>
                    {t('slackBridge.shared.remove')}
                  </Button>
                )}
              </>
            ) : mode === 'removed' && (
              <Button size="sm" onClick={() => setMode(kind, 'idle')}>{t('slackBridge.shared.removeNo')}</Button>
            )}
          >
            {/* Mounted only while replacing; unmounting drops the value. */}
            {mode === 'replace' && (
              <div className="slb-paste">
                <TokenField
                  ref={refs[kind]}
                  label={fmt(t, 'slackBridge.shared.paste', { token: tokenName })}
                  hint={t(HINT[kind])}
                  error={errors[kind]}
                  testId={`sb-shared-${kind}-token`}
                  onInput={() => read(kind)}
                  onBlur={() => blur(kind)}
                  autoFocus
                />
              </div>
            )}
          </Row>
        );
      })}

      {result && (
        result.ok ? (
          <Note tone="ok" title={t('slackBridge.test.ok')} testId="sb-shared-result">
            <CheckList items={sharedChecks(t, result)} />
          </Note>
        ) : (
          <Note tone="err" alert title={t('slackBridge.test.fail')} testId="sb-shared-result">
            <CheckList items={sharedChecks(t, result)} />
            {failureCauses(t, { authTest: result.authTest, socketMode: result.socketMode, userAuth: result.userAuth }).map(line => <span key={line}>{line}</span>)}
          </Note>
        )
      )}
      <SecretNote t={t} backend={secretBackend} />
    </Dialog>
  );
}
