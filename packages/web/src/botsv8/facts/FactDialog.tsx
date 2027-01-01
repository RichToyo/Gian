import { useEffect, useRef, useState } from 'react';
import { MemoryClaimError } from '../../api.js';
import { toast } from '../../feedback.js';
import { useT } from '../../i18n/index.js';
import { runSaveFact } from '../../operations/facts.js';
import { Alert, Button, Dialog, Field, Input, Select, TextArea } from '../../ui/index.js';
import { HoldTab } from '../../workbench/dirty-tabs.js';
import { cut, draftOf, draftProblem, failureWord, KINDS, kindWord, saved, whereabouts, type Fact, type FactDraft, type FactField } from './facts.js';
import { useForgotten, type FactLists } from './use-facts.js';

/**
 * A new fact, or another one in the place of `fact`. When somebody was faster
 * (409), what is typed stays, and the dialog says what became of the old one:
 * saving again then replaces its newest version, or adds a new fact. When it is
 * forgotten somewhere else the dialog says so at once, and a form in which
 * nobody typed closes: it would only show the words that were erased.
 */
export function FactDialog({ botId, fact, open, lists, onSaved, onClose }: {
  botId: string; fact: Fact | null; open: boolean; /** What the page shows behind it. */ lists: FactLists | null; onSaved: () => void; onClose: () => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState<FactDraft>(() => draftOf(fact));
  const [problem, setProblem] = useState<{ field: FactField | 'all'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  /** What the save takes the place of, and what happened to it meanwhile. */
  const [target, setTarget] = useState(fact);
  const [news, setNews] = useState<{ words: string; now?: string } | null>(null);
  const form = useRef<HTMLDivElement>(null);
  useEffect(() => { if (problem && problem.field !== 'all') form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(); }, [problem]);
  const before = draftOf(fact);
  const changed = (Object.keys(before) as Array<keyof FactDraft>).some(key => draft[key] !== before[key]);
  const set = (part: Partial<FactDraft>) => { setDraft(old => ({ ...old, ...part })); setProblem(null); };
  const wrong = (field: FactField) => (problem?.field === field ? problem.text : undefined);

  const nowNew = () => { setTarget(null); setNews({ words: t('bots8.facts.meanwhile.forgotten') }); };
  useForgotten(botId, target, lists, () => {
    if (changed) { nowNew(); return; }
    toast({ kind: 'info', message: t('bots8.facts.forget.already') });
    onClose();
  });

  const save = async () => {
    if (fact && !changed) { onClose(); return; }
    const missing = draftProblem(draft, t);
    if (missing) { setProblem(missing); return; }
    setBusy(true);
    setProblem(null);
    try {
      await runSaveFact({ botId, fact: saved(draft, fact, target) });
      onSaved();
      onClose();
      return;
    } catch (failure) {
      const conflict = target !== null && failure instanceof MemoryClaimError && failure.status === 409;
      onSaved();
      const now = conflict ? await whereabouts(botId, target).catch(() => null) : null;
      if (!now) setProblem({ field: 'all', text: conflict ? t('bots8.facts.meanwhile.unknown') : failureWord(failure, t) });
      else if (now.now === 'forgotten') nowNew();
      else if (now.now === 'replaced' && now.by) { setTarget(now.by); setNews({ words: t('bots8.facts.meanwhile.replaced'), now: now.by.content }); }
      else setProblem({ field: 'all', text: t('bots8.facts.meanwhile.unknown') });
    }
    setBusy(false);
  };

  return (
    <>
      <HoldTab />
      <Dialog
        open={open} onClose={onClose} onSubmit={() => void save()} busy={busy} unsaved={changed} data-testid="bot-fact-dialog"
        title={t(fact ? 'bots8.facts.correct.title' : 'bots8.facts.add.title')}
        error={problem?.field === 'all' && problem.text} errorTestId="bot-fact-error"
        footer={(
          <>
            <Button onClick={onClose} data-testid="bot-fact-cancel">{t('common.cancel')}</Button>
            <Button variant="primary" type="submit" busy={busy} data-testid="bot-fact-save">{t(fact && !target ? 'bots8.facts.saveNew' : 'common.save')}</Button>
          </>
        )}
      >
        <div ref={form} className="bt-fact-form">
          {news && (
            <Alert small tone="warning" data-testid="bot-fact-news" role="alert">
              {news.words}
              {news.now && <p className="bt-fact-words">{cut(news.now, 600)}</p>}
            </Alert>
          )}
          <Field label={t('bots8.facts.field.content')} error={wrong('content')} errorTestId="bot-fact-wrong">
            <TextArea rows={4} value={draft.content} data-testid="bot-fact-content" onChange={event => set({ content: event.target.value })} />
          </Field>
          <Field label={t('bots8.facts.field.subject')} help={t('bots8.facts.field.subject.help')} error={wrong('subject')} errorTestId="bot-fact-wrong">
            <Input value={draft.subject} data-testid="bot-fact-subject" autoComplete="off" onChange={event => set({ subject: event.target.value })} />
          </Field>
          <Field label={t('bots8.facts.kind')}>
            <Select value={draft.kind} data-testid="bot-fact-kind" onValueChange={kind => set({ kind })}
                    options={[...new Set<string>([...KINDS, draft.kind])].map(kind => ({ value: kind, label: kindWord(kind, t) }))} />
          </Field>
          <Field label={t('bots8.facts.scope')} help={t('bots8.facts.field.scope.help')} error={wrong('scope')} errorTestId="bot-fact-wrong">
            <Input value={draft.scope} placeholder={t('bots8.facts.everywhere')} data-testid="bot-fact-scope" autoComplete="off" spellCheck={false} onChange={event => set({ scope: event.target.value })} />
          </Field>
          <Field label={t('bots8.facts.field.since')} help={t(fact ? 'bots8.facts.field.since.old' : 'bots8.facts.field.since.new')} error={wrong('since')} errorTestId="bot-fact-wrong">
            <Input type="date" value={draft.since} data-testid="bot-fact-since" onChange={event => set({ since: event.target.value })} />
          </Field>
          {fact && fact.confidence < 1 && <p className="ui-field-help">{t('bots8.facts.nowSure')}</p>}
        </div>
      </Dialog>
    </>
  );
}
