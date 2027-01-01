import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Lock, Plus, X } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { Button, Checkbox, cx, FieldError, IconButton, Input, Row, Section, Status } from '../ui/index.js';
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

/** What else the rows can be than variables: the headers of a connector. */
export interface RowKind {
  /** The word for a name, as a key of i18n. */
  nameLabel: string;
  namePlaceholder: string;
  /** For a secret with this name, instead of "Secret value". */
  valuePlaceholder: (name: string) => string | undefined;
  /** A new row with this name starts as a secret, */
  startsSecret: (name: string) => boolean;
  /** and with this one it can't be anything else. */
  alwaysSecret: (name: string) => boolean;
  words: (t: (key: string) => string, issue: LaunchIssue) => string;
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
    <Input
      ref={ref}
      size="sm"
      code
      type="password"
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
 * Name / value rows, each with a Secret box and remove: the environment of an
 * agent, and of a connector that is a command, or its headers (`kind`). Secret values are write-only:
 * once saved they show as a mask with "Replace…", never a reveal. `add` adds
 * a row and puts the keyboard in it.
 */
export function EnvRows({ rows, issues, editable, none, valueNeeded = false, kind, onChange, children }: {
  rows: EnvDraftRow[];
  issues: LaunchIssue[];
  editable: boolean;
  /** Where the rows would be while there is none. */
  none?: ReactNode;
  /** A secret can't be saved without a value ("Not set"). */
  valueNeeded?: boolean;
  kind?: RowKind;
  onChange: (rows: EnvDraftRow[]) => void;
  /** All of it, with the "Add variable" button where it belongs. */
  children: (rows: ReactNode, add: () => void) => ReactNode;
}) {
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
  const words = kind?.words ?? envIssueText;
  const nameLabel = t(kind?.nameLabel ?? 'agents.launch.env.keyLabel');

  function add() {
    const row = newEnvRow();
    onChange([...rows, row]);
    setFocusRow(row.id);
  }

  function setKey(row: EnvDraftRow, key: string) {
    const patch: Partial<EnvDraftRow> = { key };
    if (kind?.alwaysSecret(key)) patch.secret = true;
    // A header's value that is covered stays covered while its name is changed.
    else if (!row.saved && !touchedSecret.has(row.id) && !(kind && row.secret && row.value)) patch.secret = (kind?.startsSecret ?? looksSecret)(key);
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

  return children(
    <div data-testid="agent-env-rows">
      {rows.length === 0 && none}
      {rows.map(row => {
        const own = rowIssues(issues, row.id);
        const bad = own.some(issue => issue.severity === 'error');
        const changed = rowChanged(row);
        const name = row.key.trim() || nameLabel;
        const keyLocked = !editable || (row.secret && row.stored);
        // Saved as "Not set" (a secret key with no value) and still without one.
        const savedNotSet = row.secret && !row.stored && row.saved?.secret === true && !row.saved.stored;
        return (
          <div
            key={row.id}
            className={cx('agent-env', changed && 'is-changed', bad && 'is-bad')}
            data-testid="agent-env-row"
            data-key={row.key}
            data-state={bad ? 'error' : changed ? 'changed' : undefined}
          >
            <Input
              size="sm"
              code
              ref={node => { if (node) keyRefs.current.set(row.id, node); else keyRefs.current.delete(row.id); }}
              className="agent-env-key"
              aria-label={nameLabel}
              aria-invalid={bad || undefined}
              data-testid="agent-env-key"
              value={row.key}
              placeholder={kind?.namePlaceholder ?? 'NAME'}
              spellCheck={false}
              autoComplete="off"
              readOnly={keyLocked}
              onChange={event => setKey(row, event.target.value)}
            />
            <span className="agent-env-value">
              {row.secret && row.stored && !row.replace ? (
                <>
                  <span className="mono" aria-label={t('agents.launch.env.stored')} data-testid="agent-env-masked">••••••••••••</span>
                  {editable && (
                    <Button variant="ghost" size="sm" data-testid="agent-env-replace" onClick={() => update(row.id, { replace: true, value: '' })}>
                      {t('agents.launch.env.replace')}
                    </Button>
                  )}
                </>
              ) : row.secret && savedNotSet && !row.replace && row.value === '' ? (
                <>
                  <span className="ui-row-help" data-testid="agent-env-not-set">{t('agents.launch.env.notSet')}</span>
                  {editable && (
                    <Button variant="ghost" size="sm" data-testid="agent-env-add-value" onClick={() => update(row.id, { replace: true, value: '' })}>
                      {t('agents.launch.env.addValue')}
                    </Button>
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
                        placeholder={row.stored || valueNeeded ? kind?.valuePlaceholder(row.key) : t('agents.launch.env.notSetPlaceholder')}
                        autoFocus={savedNotSet && row.replace}
                        onValue={value => update(row.id, { value })}
                      />
                    )
                    : <span className="mono">{row.stored ? '••••••••••••' : t('agents.launch.env.notSet')}</span>}
                  {editable && row.stored && (
                    <Button variant="ghost" size="sm" data-testid="agent-env-keep" onClick={() => update(row.id, { replace: false, value: '' })}>
                      {t('agents.launch.env.keepStored')}
                    </Button>
                  )}
                  {editable && savedNotSet && row.replace && (
                    <Button variant="ghost" size="sm" data-testid="agent-env-leave-unset" onClick={() => update(row.id, { replace: false, value: '' })}>
                      {t('agents.launch.env.leaveNotSet')}
                    </Button>
                  )}
                </>
              ) : (
                <Input
                  size="sm"
                  code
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
            <Checkbox rowClass="agent-env-secret" checked={row.secret} disabled={!editable || (row.secret && kind?.alwaysSecret(row.key))} aria-label={fill(t('agents.launch.env.secretLabel'), { key: name })}
                      data-testid="agent-env-secret" onCheckedChange={() => toggleSecret(row)}>{t('agents.launch.env.secret')}</Checkbox>
            {editable ? (
              <IconButton
                label={fill(t('agents.launch.env.remove'), { key: name })}
                icon={<X />}
                data-testid="agent-env-remove"
                onClick={() => onChange(rows.filter(candidate => candidate.id !== row.id))}
              />
            ) : null}
            {own.length > 0 && (
              <div className="agent-env-says">
                {bad
                  ? <FieldError data-testid="agent-env-error">{own.map(issue => words(t, issue)).join(' ')}</FieldError>
                  : <Status state="setup" data-testid="agent-env-error">{own.map(issue => words(t, issue)).join(' ')}</Status>}
              </div>
            )}
          </div>
        );
      })}
      {envLevel.length > 0 && <FieldError data-testid="agent-env-errors">{envLevel.map(issue => words(t, issue)).join(' ')}</FieldError>}
    </div>,
    add,
  );
}

/**
 * Environment (§6) of an agent. Reserved keys are refused (V11); Gian's own
 * variables are listed read-only under "Set by Gian".
 */
export function EnvEditor({ rows, issues, editable, readOnlyNote, gianEnv, onChange }: EnvEditorProps) {
  const t = useT();
  return (
    <EnvRows rows={rows} issues={issues} editable={editable} onChange={onChange}
             none={<Row label={<span className="ui-row-help">{t('agents.launch.env.none')}</span>} />}>
      {(list, add) => (
        <Section
          title={t('agents.launch.env')}
          about={readOnlyNote ? <><Lock aria-hidden className="agent-lock" />{readOnlyNote}</> : t('agents.launch.env.note')}
          aside={editable && (
            <>
              {rows.length > 0 && <Button variant="ghost" size="sm" data-testid="agent-env-reset" onClick={() => onChange([])}>{t('agents.launch.env.resetCard')}</Button>}
              <Button size="sm" icon={<Plus />} data-testid="agent-env-add" onClick={add}>{t('agents.launch.env.add')}</Button>
            </>
          )}
          data-testid="agent-env-card"
          aria-readonly={!editable || undefined}
        >
          {list}
          {gianEnv.length > 0 && (
            <Row label={t('agents.launch.env.gian')} help={<span className="mono">{gianEnv.join(' · ')}</span>} data-testid="agent-env-gian" />
          )}
        </Section>
      )}
    </EnvRows>
  );
}
