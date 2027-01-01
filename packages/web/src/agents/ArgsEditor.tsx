import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Lock, Plus, X } from 'lucide-react';
import type { AgentLaunchPreview, ProviderLaunchCatalog } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { Button, cx, named, Row, Section, Status, TextArea, tip } from '../ui/index.js';
import { agentName } from './official-agents.js';
import { fill } from './ProxyProgress.js';
import {
  chipIssues,
  chipLabel,
  commitChipText,
  formatArgs,
  groupArgs,
  lockedChips,
  moveChip,
  parseArgsText,
  programFlags,
  quotesBalanced,
  removeChip,
  type ArgChip,
  type LaunchIssue,
} from './launch-model.js';

export interface ArgsEditorProps {
  catalog: ProviderLaunchCatalog | null;
  preview: AgentLaunchPreview | null;
  /** The provider for V10 ("Claude Code 2.1.40"). */
  providerLabel: string;
  args: string[];
  savedArgs: string[];
  issues: LaunchIssue[];
  editable: boolean;
  /** V16–V18: Gian's own arguments wait for the proxy. */
  pending: boolean;
  /** The read-only reason (V19), shown with a lock. */
  readOnlyNote: string | null;
  /** V10 flags the user chose to keep. */
  keptFlags: ReadonlySet<string>;
  onKeepFlag: (flag: string) => void;
  onChange: (args: string[]) => void;
}

/** One issue as a sentence (the Web's copy, never the Host's string unless it has no code). */
export function argIssueText(t: (key: string) => string, issue: LaunchIssue, chipNumber: number, providerLabel: string, args: readonly string[] = []): string {
  const n = chipNumber;
  switch (issue.code) {
    case 'LOCKED_ARG': return fill(t('agents.launch.error.lockedArg'), { flag: issue.token ?? '' });
    case 'UNCLOSED_QUOTE': return fill(t('agents.launch.error.unclosedQuote'), { n });
    case 'INVALID_ESCAPE': return fill(t('agents.launch.error.invalidEscape'), { n });
    case 'INVALID_ARG_CHAR': return fill(t('agents.launch.error.invalidChar'), { n });
    case 'EMPTY_ARG': return fill(t('agents.launch.error.emptyArg'), { n });
    case 'ARG_TOO_LONG': return fill(t('agents.launch.error.argTooLong'), { n });
    case 'TOO_MANY_ARGS': return t('agents.launch.error.tooManyArgs');
    case 'MISSING_ARG_VALUE': {
      // A Host may take what starts with a dash for the next flag, not for the value (v0.8.8).
      const dash = issue.target.kind === 'arg' && args[issue.target.index] === issue.token && args[issue.target.index + 1]?.startsWith('-');
      return fill(t(dash ? 'agents.launch.error.dashValue' : 'agents.launch.error.missingValue'), { flag: issue.token ?? '' });
    }
    case 'DUPLICATE_ARG': return fill(t('agents.launch.warn.duplicateArg'), { flag: issue.token ?? '' });
    case 'UNKNOWN_FLAG': return fill(t('agents.launch.warn.unknownFlag'), { flag: issue.token ?? '', provider: providerLabel });
    default: return issue.message ?? issue.code;
  }
}

/** Shows the flag inside a sentence in the mono face ("`--json` is set by Gian."). */
function withMonoFlag(sentence: string, flag: string): ReactNode {
  const at = sentence.indexOf(flag);
  if (at < 0) return sentence;
  return <>{sentence.slice(0, at)}<span className="mono">{flag}</span>{sentence.slice(at + flag.length)}</>;
}

/**
 * Startup arguments (§4.2): "Set by Gian" (locked, Q12, each with where it
 * comes from) above "Your arguments" (chips; Enter or Space commits, quotes
 * keep spaces, Backspace on an empty input edits the last chip, drag or
 * Alt+arrow reorders). "Edit as text" shows the same list as one line.
 * Arguments go to the CLI as a list, never through a shell.
 */
export function ArgsEditor({
  catalog, preview, providerLabel, args, savedArgs, issues, editable, pending, readOnlyNote, keptFlags, onKeepFlag, onChange,
}: ArgsEditorProps) {
  const t = useT();
  const reasonId = useId();
  const [input, setInput] = useState('');
  const [adding, setAdding] = useState(false);
  const [textMode, setTextMode] = useState(false);
  const [text, setText] = useState('');
  const [textError, setTextError] = useState<string | null>(null);
  const [activeLocked, setActiveLocked] = useState<number | null>(null);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const chips = groupArgs(args, catalog);
  const savedLabels = groupArgs(savedArgs, catalog).map(chipLabel);
  const locked = lockedChips(catalog, preview);
  const programs = programFlags(args, catalog);
  const argIssues = issues.filter(issue => issue.target.kind === 'arg' || issue.target.kind === 'args');
  const visibleIssues = argIssues.filter(issue => !(issue.code === 'UNKNOWN_FLAG' && issue.token && keptFlags.has(issue.token)));
  const chipNumber = (issue: LaunchIssue) => {
    if (issue.target.kind !== 'arg') return 0;
    const index = issue.target.index;
    return chips.findIndex(chip => index >= chip.start && index < chip.start + chip.tokens.length) + 1;
  };

  useEffect(() => { if (adding) inputRef.current?.focus(); }, [adding]);
  useEffect(() => {
    if (!editable) {
      setAdding(false);
      setTextMode(false);
    }
  }, [editable]);

  function commit(raw = input): boolean {
    const tokens = commitChipText(raw);
    if (tokens.length === 0) return false;
    onChange([...args, ...tokens]);
    setInput('');
    return true;
  }

  function onInputKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (!commit()) setAdding(false);
      return;
    }
    if (event.key === ' ' && input.trim() !== '' && quotesBalanced(input) && !/\s$/.test(input)) {
      // Space commits outside quotes ("--max-turns 40" still groups into one chip).
      event.preventDefault();
      commit();
      return;
    }
    if (event.key === 'Backspace' && input === '' && chips.length > 0) {
      event.preventDefault();
      const last = chips[chips.length - 1]!;
      onChange(removeChip(args, last));
      setInput(chipLabel(last));
      return;
    }
    if (event.key === 'Escape') {
      setInput('');
      setAdding(false);
    }
  }

  function onChipKey(event: KeyboardEvent<HTMLSpanElement>, index: number, chip: ArgChip) {
    if (!editable) return;
    if (event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      event.preventDefault();
      const to = event.key === 'ArrowLeft' ? index - 1 : index + 1;
      if (to >= 0 && to < chips.length) onChange(moveChip(args, chips, index, to));
      return;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      onChange(removeChip(args, chip));
    }
  }

  function openText() {
    setText(formatArgs(args));
    setTextError(null);
    setTextMode(true);
  }

  function applyText() {
    const parsed = parseArgsText(text);
    if (!parsed.ok) {
      // Parsing errors keep the text mode open with the error under it (§4.2).
      const n = parsed.index + 1;
      setTextError(fill(t(parsed.code === 'UNCLOSED_QUOTE' ? 'agents.launch.error.unclosedQuote' : 'agents.launch.error.invalidEscape'), { n }));
      return;
    }
    onChange(parsed.args);
    setTextMode(false);
  }

  return (
    <Section
      title={t('agents.launch.args')}
      about={readOnlyNote ? <><Lock aria-hidden className="agent-lock" />{readOnlyNote}</> : t('agents.launch.args.note')}
      aside={editable && (
        <>
          {args.length > 0 && !textMode && (
            <Button variant="ghost" size="sm" data-testid="agent-args-reset" onClick={() => onChange([])}>{t('agents.launch.args.resetCard')}</Button>
          )}
          <Button size="sm" data-testid="agent-args-text-toggle" onClick={() => (textMode ? applyText() : openText())}>
            {t(textMode ? 'agents.launch.args.editChips' : 'agents.launch.args.editText')}
          </Button>
        </>
      )}
      data-testid="agent-args-card"
      aria-readonly={!editable || undefined}
    >
      <Row label={t('agents.launch.args.gian')}>
        {pending ? (
          <p className="ui-row-help" data-testid="agent-args-pending">{t('agents.proxy.args.pending')}</p>
        ) : (
          <>
            <div className="agent-args" data-testid="agent-args-locked">
              {locked.chips.map((chip, index) => (
                <span
                  key={`${index}:${chip.label}`}
                  className={cx('agent-arg is-locked', activeLocked === index && 'is-active')}
                  {...tip(chip.reason || t('agents.launch.args.gian'))}
                  tabIndex={0}
                  role="button"
                  aria-label={fill(t('agents.launch.args.lockedLabel'), { arg: chip.label, reason: chip.reason })}
                  aria-pressed={activeLocked === index}
                  aria-describedby={activeLocked === index ? reasonId : undefined}
                  data-testid="agent-arg-locked"
                  onClick={() => setActiveLocked(current => (current === index ? null : index))}
                  onKeyDown={event => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      setActiveLocked(current => (current === index ? null : index));
                    }
                  }}
                >
                  <Lock aria-hidden />
                  {chip.label}
                </span>
              ))}
            </div>
            {activeLocked !== null && locked.chips[activeLocked] && (
              <p className="ui-row-help" id={reasonId} data-testid="agent-arg-locked-reason">
                <span className="mono">{locked.chips[activeLocked]!.flag}</span>{' '}
                <span>{locked.chips[activeLocked]!.reason}</span>
              </p>
            )}
            {locked.reserved.length > 0 && (
              <p className="ui-row-help" data-testid="agent-args-reserved">
                {t('agents.launch.args.reserved')}{' '}
                {locked.reserved.map((flag, index) => (
                  <span key={flag}><span className="mono">{flag}</span>{index < locked.reserved.length - 1 ? ', ' : '.'}</span>
                ))}
              </p>
            )}
          </>
        )}
      </Row>

      <Row label={t('agents.launch.args.yours')}>
        {textMode ? (
          <>
            <TextArea
              code
              aria-label={t('agents.launch.args.textLabel')}
              aria-invalid={textError ? true : undefined}
              data-testid="agent-args-text"
              value={text}
              rows={3}
              spellCheck={false}
              onChange={event => { setText(event.target.value); setTextError(null); }}
              onKeyDown={event => {
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  applyText();
                }
              }}
            />
            {textError
              ? <Status state="failed" data-testid="agent-args-text-error">{textError}</Status>
              : <p className="ui-row-help">{t('agents.launch.args.textHint')}</p>}
          </>
        ) : (
          <div className="agent-args" data-testid="agent-args-user" aria-description={editable ? t('agents.launch.args.moveHint') : undefined}>
            {chips.length === 0 && !editable && (
              <span className="ui-row-help">{t('agents.launch.args.none')}</span>
            )}
            {chips.map((chip, index) => {
              const label = chipLabel(chip);
              const own = chipIssues(visibleIssues, chip);
              const bad = own.some(issue => issue.severity === 'error');
              const warned = !bad && own.length > 0;
              const changed = !savedLabels.includes(label);
              return (
                <span
                  key={`${chip.start}:${label}`}
                  className={cx('agent-arg', changed && 'is-changed', bad && 'is-bad', warned && 'is-warned', dragFrom === index && 'is-dragging')}
                  data-testid="agent-arg-user"
                  data-state={bad ? 'error' : warned ? 'warning' : changed ? 'changed' : undefined}
                  aria-invalid={bad || undefined}
                  tabIndex={editable ? 0 : -1}
                  draggable={editable}
                  onDragStart={event => { setDragFrom(index); event.dataTransfer.effectAllowed = 'move'; }}
                  onDragOver={event => { if (dragFrom !== null) event.preventDefault(); }}
                  onDrop={event => {
                    event.preventDefault();
                    if (dragFrom !== null && dragFrom !== index) onChange(moveChip(args, chips, dragFrom, index));
                    setDragFrom(null);
                  }}
                  onDragEnd={() => setDragFrom(null)}
                  onKeyDown={event => onChipKey(event, index, chip)}
                >
                  {label}
                  {editable && (
                    <button
                      type="button"
                      className="agent-arg-x"
                      {...named(fill(t('agents.launch.args.remove'), { arg: label }))}
                      data-testid="agent-arg-remove"
                      onClick={() => onChange(removeChip(args, chip))}
                    >
                      <X aria-hidden />
                    </button>
                  )}
                </span>
              );
            })}
            {editable && (adding ? (
              <input
                ref={inputRef}
                className="agent-arg agent-arg-field"
                aria-label={t('agents.launch.args.inputLabel')}
                placeholder={t('agents.launch.args.placeholder')}
                data-testid="agent-arg-input"
                value={input}
                spellCheck={false}
                autoComplete="off"
                size={Math.max(12, input.length + 2)}
                onChange={event => setInput(event.target.value)}
                onKeyDown={onInputKey}
                onBlur={() => { commit(); setAdding(false); }}
              />
            ) : (
              <button type="button" className="agent-arg is-add" data-testid="agent-arg-add" onClick={() => setAdding(true)}>
                <Plus aria-hidden />
                {t('agents.launch.args.add')}
              </button>
            ))}
          </div>
        )}
        {!textMode && programs.length > 0 && (
          <p className="ui-row-help" data-testid="agent-args-program">
            {fill(t(programs.length === 1 ? 'agents.launch.args.program.one' : 'agents.launch.args.program.many'), { flags: programs.join(', '), agent: agentName(catalog!.pluginId) })}
          </p>
        )}
        {!textMode && visibleIssues.length > 0 && (
          <div className="agent-issues" data-testid="agent-args-errors" role={visibleIssues.some(issue => issue.severity === 'error') ? 'alert' : undefined}>
            {visibleIssues.map((issue, index) => (
              <span key={`${issue.code}:${index}`} className="agent-issue" data-code={issue.code}>
                <Status state={issue.severity === 'error' ? 'failed' : 'setup'}>
                  {issue.token && (issue.code === 'LOCKED_ARG' || issue.code === 'MISSING_ARG_VALUE' || issue.code === 'UNKNOWN_FLAG' || issue.code === 'DUPLICATE_ARG')
                    ? withMonoFlag(argIssueText(t, issue, chipNumber(issue), providerLabel, args), issue.token)
                    : argIssueText(t, issue, chipNumber(issue), providerLabel, args)}
                </Status>
                {issue.code === 'UNKNOWN_FLAG' && issue.token && editable && (
                  <>
                    <Button variant="ghost" size="sm" data-testid="agent-arg-keep" onClick={() => onKeepFlag(issue.token!)}>{t('agents.launch.warn.keep')}</Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      data-testid="agent-arg-warn-remove"
                      onClick={() => {
                        const chip = issue.target.kind === 'arg' ? chips[chipNumber(issue) - 1] : undefined;
                        if (chip) onChange(removeChip(args, chip));
                      }}
                    >
                      {t('agents.launch.warn.remove')}
                    </Button>
                  </>
                )}
              </span>
            ))}
          </div>
        )}
      </Row>
    </Section>
  );
}
