import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { KeyRound, Lock, Plus, X } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { Button, Card, IconButton, cx } from '../ui/index.js';
import { fill } from './ProxyProgress.js';
import { looksSecret, newEnvRow, rowChanged, rowIssues, type EnvDraftRow, type LaunchIssue } from './launch-model.js';

export interface EnvEditorProps {
  rows: EnvDraftRow[];
  issues: LaunchIssue[];
  editable: boolean;
  /** The read-only reason (V19), shown with a lock. */
  readOnlyNote: string | null;
  /** "Set by Gian": Gian's own variables, values masked (§6). */
  gianEnv: string[];
  onChange: (rows: EnvDraftRow[]) => void;
}

/** One issue of a row as a sentence. */
export function envIssueText(t: (key: string) => string, issue: LaunchIssue): string {
  const key = issue.key ?? '';
  switch (issue.code) {
    case 'EMPTY_ENV_KEY': return t('agents.launch.error.envEmptyKey');
    case 'INVALID_ENV_KEY': return fill(t('agents.launch.error.envKey'), { key });
    case 'DUPLICATE_ENV_KEY': return fill(t('agents.launch.error.envDuplicate'), { key });
    case 'LOCKED_ENV': return fill(t('agents.launch.error.lockedEnv'), { reason: issue.reason ?? 'Managed by Gian.' }).trim();
    case 'INVALID_ENV_VALUE': return t('agents.launch.error.envValue');
    case 'ENV_VALUE_TOO_LONG': return t('agents.launch.error.envTooLong');
    case 'TOO_MANY_ENV': return t('agents.launch.error.tooManyEnv');
    case 'SECRET_VALUE_REQUIRED': return t('agents.launch.error.secretRequired');
    default: return issue.message ?? issue.code;
  }
}

/**
 * The write-only secret field. Uncontrolled on purpose: React never writes
 * the typed value into a `value` attribute, so it is not in the markup; the
 * value lives only in the editor's state until Save or Discard.
 */
function SecretInput({ row, label, placeholder, autoFocus, onValue }: {
  row: EnvDraftRow;
  label: string;
  placeholder?: string;
  autoFocus?: boolean;
  onValue: (value: string) => void;
}) {
  const t = useT();
  const ref = useRef<HTMLInputElement>(null);
  // A plain value turned secret keeps what was typed (property, not attribute).
  useLayoutEffect(() => {
    if (ref.current && row.value && !ref.current.value) ref.current.value = row.value;
    if (autoFocus) ref.current?.focus();
  }, []);
  return (
    <input
      ref={ref}
      type="password"
      className="agl-env-input agp-mono"
      aria-label={label}
      placeholder={placeholder ?? t('agents.launch.env.secretPlaceholder')}
      autoComplete="new-password"
      spellCheck={false}
      data-testid="agent-env-secret-input"
      onChange={event => onValue(event.target.value)}
    />
  );
}

/**
 * Environment (§6): key / value rows with a Secret switch and remove. Secret
 * values are write-only: once saved they show as a mask with "Replace…",
 * never a reveal. Reserved keys are refused (V11); Gian's own variables are
 * listed read-only under "Set by Gian".
 */
export function EnvEditor({ rows, issues, editable, readOnlyNote, gianEnv, onChange }: EnvEditorProps) {
  const t = useT();
  const [touchedSecret, setTouchedSecret] = useState<ReadonlySet<string>>(() => new Set());
  const [focusRow, setFocusRow] = useState<string | null>(null);
  const keyRefs = useRef(new Map<string, HTMLInputElement>());

  useEffect(() => {
    if (!focusRow) return;
    keyRefs.current.get(focusRow)?.focus();
    setFocusRow(null);
  }, [focusRow]);

  const update = (id: string, patch: Partial<EnvDraftRow>) => onChange(rows.map(row => (row.id === id ? { ...row, ...patch } : row)));
  const envLevel = issues.filter(issue => issue.target.kind === 'envs');

  function add() {
    const row = newEnvRow();
    onChange([...rows, row]);
    setFocusRow(row.id);
  }

  function setKey(row: EnvDraftRow, key: string) {
    const patch: Partial<EnvDraftRow> = { key };
    if (!row.saved && !touchedSecret.has(row.id)) patch.secret = looksSecret(key);
    update(row.id, patch);
  }

  function toggleSecret(row: EnvDraftRow) {
    setTouchedSecret(current => new Set(current).add(row.id));
    if (row.secret) {
      // A stored secret can't come back as plain text: the value starts empty.
      update(row.id, { secret: false, stored: false, replace: false, value: row.stored && !row.replace ? '' : row.value });
    } else {
      update(row.id, { secret: true, stored: false, replace: false });
    }
  }

  return (
    <Card
      variant="padded"
      className={cx('agp-card agl-card', !editable && 'is-dim')}
      data-testid="agent-env-card"
      aria-readonly={!editable || undefined}
    >
      <div className="agp-card-head">
        <strong>{t('agents.launch.env')}</strong>
        <span className="agp-muted agp-small agp-note">
          {readOnlyNote && <Lock aria-hidden className="agp-inline-ic" />}
          {readOnlyNote ?? t('agents.launch.env.note')}
        </span>
        <span className="agp-spacer" />
        {editable && rows.length > 0 && (
          <Button variant="ghost" size="sm" data-testid="agent-env-reset" onClick={() => onChange([])}>{t('agents.launch.env.resetCard')}</Button>
        )}
        {editable && (
          <Button variant="ghost" size="sm" icon={<Plus />} data-testid="agent-env-add" onClick={add}>{t('agents.launch.env.add')}</Button>
        )}
      </div>

      <div className="agl-envs" data-testid="agent-env-rows">
        {rows.length === 0 && <p className="agp-muted agp-small agl-env-none">{t('agents.launch.env.none')}</p>}
        {rows.map(row => {
          const own = rowIssues(issues, row.id);
          const bad = own.some(issue => issue.severity === 'error');
          const changed = rowChanged(row);
          const name = row.key.trim() || t('agents.launch.env.keyLabel');
          const keyLocked = !editable || (row.secret && row.stored);
          // Saved as "Not set" (a secret key with no value) and still without one.
          const savedNotSet = row.secret && !row.stored && row.saved?.secret === true && !row.saved.stored;
          return (
            <div
              key={row.id}
              className={cx('agl-env', changed && 'is-changed', bad && 'is-bad')}
              data-testid="agent-env-row"
              data-key={row.key}
              data-state={bad ? 'error' : changed ? 'changed' : undefined}
            >
              <input
                ref={node => { if (node) keyRefs.current.set(row.id, node); else keyRefs.current.delete(row.id); }}
                className={cx('agl-env-key agp-mono', bad && 'is-invalid')}
                aria-label={t('agents.launch.env.keyLabel')}
                aria-invalid={bad || undefined}
                data-testid="agent-env-key"
                value={row.key}
                placeholder="NAME"
                spellCheck={false}
                autoComplete="off"
                readOnly={keyLocked}
                onChange={event => setKey(row, event.target.value)}
              />
              <span className="agl-env-value">
                {row.secret && row.stored && !row.replace ? (
                  <>
                    <span className="agl-mask agp-mono" aria-label={t('agents.launch.env.stored')} data-testid="agent-env-masked">••••••••••••</span>
                    {editable && (
                      <button type="button" className="agp-link agl-env-link" data-testid="agent-env-replace" onClick={() => update(row.id, { replace: true, value: '' })}>
                        {t('agents.launch.env.replace')}
                      </button>
                    )}
                  </>
                ) : row.secret && savedNotSet && !row.replace && row.value === '' ? (
                  <>
                    <span className="agl-notset" data-testid="agent-env-not-set">{t('agents.launch.env.notSet')}</span>
                    {editable && (
                      <button type="button" className="agp-link agl-env-link" data-testid="agent-env-add-value" onClick={() => update(row.id, { replace: true, value: '' })}>
                        {t('agents.launch.env.addValue')}
                      </button>
                    )}
                  </>
                ) : row.secret ? (
                  <>
                    {editable
                      ? (
                        <SecretInput
                          row={row}
                          label={fill(t('agents.launch.env.valueLabel'), { key: name })}
                          // A secret row without a value saves as "Not set".
                          placeholder={row.stored ? undefined : t('agents.launch.env.notSetPlaceholder')}
                          autoFocus={savedNotSet && row.replace}
                          onValue={value => update(row.id, { value })}
                        />
                      )
                      : <span className="agl-mask agp-mono">{row.stored ? '••••••••••••' : t('agents.launch.env.notSet')}</span>}
                    {editable && row.stored && (
                      <button type="button" className="agp-link agl-env-link" data-testid="agent-env-keep" onClick={() => update(row.id, { replace: false, value: '' })}>
                        {t('agents.launch.env.keepStored')}
                      </button>
                    )}
                    {editable && savedNotSet && row.replace && (
                      <button type="button" className="agp-link agl-env-link" data-testid="agent-env-leave-unset" onClick={() => update(row.id, { replace: false, value: '' })}>
                        {t('agents.launch.env.leaveNotSet')}
                      </button>
                    )}
                  </>
                ) : (
                  <input
                    className="agl-env-input agp-mono"
                    aria-label={fill(t('agents.launch.env.valueLabel'), { key: name })}
                    data-testid="agent-env-value"
                    value={row.value}
                    placeholder={t('agents.launch.env.valuePlaceholder')}
                    spellCheck={false}
                    autoComplete="off"
                    readOnly={!editable}
                    onChange={event => update(row.id, { value: event.target.value })}
                  />
                )}
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={row.secret}
                aria-label={fill(t('agents.launch.env.secretLabel'), { key: name })}
                className={cx('agl-sec', row.secret && 'is-on')}
                data-testid="agent-env-secret"
                disabled={!editable}
                onClick={() => toggleSecret(row)}
              >
                {row.secret ? <><KeyRound aria-hidden />{t('agents.launch.env.secret')}</> : t('agents.launch.env.plain')}
              </button>
              {editable ? (
                <IconButton
                  size="sm"
                  className="agl-env-rm"
                  label={fill(t('agents.launch.env.remove'), { key: name })}
                  icon={<X />}
                  data-testid="agent-env-remove"
                  onClick={() => onChange(rows.filter(candidate => candidate.id !== row.id))}
                />
              ) : <span />}
              {own.length > 0 && (
                <span className={cx('agl-enote', !bad && 'is-warning')} role={bad ? 'alert' : undefined} data-testid="agent-env-error">
                  {own.map(issue => envIssueText(t, issue)).join(' ')}
                </span>
              )}
            </div>
          );
        })}
        {envLevel.length > 0 && (
          <p className="agl-enote" role="alert" data-testid="agent-env-errors">{envLevel.map(issue => envIssueText(t, issue)).join(' ')}</p>
        )}
      </div>

      {gianEnv.length > 0 && (
        <div className="agl-gianenv" data-testid="agent-env-gian">
          <span className="agp-lbl">{t('agents.launch.env.gian')}</span>
          <span className="agp-mono agp-muted">{gianEnv.join(' · ')}</span>
        </div>
      )}
    </Card>
  );
}
