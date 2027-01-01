import { useCallback, useEffect, useRef, useState } from 'react';
import { FileText } from 'lucide-react';
import { toast } from '../../feedback.js';
import { useT } from '../../i18n/index.js';
import { runForgetFact } from '../../operations/facts.js';
import { Alert, Button, Dialog, EmptyLine, OpenRow, Row } from '../../ui/index.js';
import type { FactLinks } from './BotFacts.js';
import { cut, earlierVersions, failureWord, fileOf, whereabouts, type Fact } from './facts.js';
import { useForgotten, type FactLists } from './use-facts.js';

/** What goes: the fact as it is now, and its earlier versions. */
interface Chain { fact: Fact; earlier: Fact[] }
const idsOf = ({ fact, earlier }: Chain) => [fact, ...earlier].map(item => item.id).join(' ');

/**
 * Asks before a fact and its whole chain are forgotten, and names what goes.
 * It is read anew when the dialog opens and once more right before: a version
 * that came meanwhile would go too, so then it shows that one and asks again.
 * The Host erases the words for good. Afterwards the files the facts came from
 * stand here: those it leaves as they are.
 */
export function ForgetFact({ botId, fact, open, links, lists, onForgotten, onClose }: {
  botId: string; fact: Fact; open: boolean; links: FactLinks; /** What the page shows behind it. */ lists: FactLists | null;
  /** These can't be shown any more, and the facts have to be read again. */ onForgotten: (ids: readonly string[]) => void; onClose: () => void;
}) {
  const t = useT();
  const [chain, setChain] = useState<Chain | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ count: number; paths: string[] } | null>(null);
  const gone = useRef(false);
  const latest = useRef({ onForgotten, onClose });
  latest.current = { onForgotten, onClose };

  const already = useCallback(() => {
    toast({ kind: 'info', message: t('bots8.facts.forget.already') });
    latest.current.onForgotten([fact.id]);
    latest.current.onClose();
  }, [fact.id, t]);
  useForgotten(botId, busy || done ? null : chain?.fact ?? null, lists, already);

  /** Null: it is forgotten already, or its newest version can't be found, and the owner has been told. */
  const look = useCallback(async (): Promise<Chain | null> => {
    const now = await whereabouts(botId, fact);
    if (gone.current) return null;
    if (now.now === 'forgotten') { already(); return null; }
    if (now.now === 'replaced' && !now.by) { setFailed(t('bots8.facts.meanwhile.unknown')); return null; }
    const newest = now.now === 'replaced' ? now.by! : fact;
    return { fact: newest, earlier: await earlierVersions(botId, newest) };
  }, [already, botId, fact, t]);
  useEffect(() => {
    gone.current = false;
    look().then(found => { if (found && !gone.current) { setChain(found); setChanged(found.fact.id !== fact.id); } }, failure => { if (!gone.current) setFailed(failureWord(failure, t)); });
    return () => { gone.current = true; };
  }, [fact.id, look, t]);

  const forget = async () => {
    if (!chain) return;
    setBusy(true);
    setFailed(null);
    try {
      const now = await look();
      if (!now) return;
      if (idsOf(now) !== idsOf(chain)) { setChain(now); setChanged(true); return; }
      const { forgotten_claim_ids: ids, forgotten_count: count, affected_refs: refs } = await runForgetFact({ botId, factId: chain.fact.id });
      onForgotten(ids);
      if (refs.source_paths.length > 0) setDone({ count, paths: refs.source_paths });
      else { toast({ kind: 'success', message: t(count === 1 ? 'bots8.facts.forgotten.one' : 'bots8.facts.forgotten.many').replace('{n}', String(count)) }); onClose(); }
    } catch (failure) {
      setFailed(failureWord(failure, t));
      onForgotten([]);
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <Dialog key="done" open={open} size="sm" title={t('bots8.facts.forgotten')} data-testid="bot-fact-forgotten" onClose={onClose}
              description={t(done.count === 1 ? 'bots8.facts.forgotten.one' : 'bots8.facts.forgotten.many').replace('{n}', String(done.count))}
              footer={<Button variant="primary" data-testid="bot-fact-done" onClick={onClose}>{t('bots8.facts.done')}</Button>}>
        <p className="ui-field-help">{t('bots8.facts.forgotten.files')}</p>
        {done.paths.map(path => {
          const file = links.files && fileOf(path, links.files);
          return file ? <OpenRow key={path} openTestId={`bot-fact-file:${file}`} leading={<FileText aria-hidden />} label={file} onOpen={() => { onClose(); links.onOpenFile(file); }} />
            : <Row key={path} leading={<FileText aria-hidden />} label={cut(path, 200)} help={links.files && t('bots8.facts.source.notThere')} off />;
        })}
      </Dialog>
    );
  }
  return (
    <Dialog
      open={open} size="sm" role="alertdialog" title={t('bots8.facts.forget.title')} data-testid="bot-fact-forget-dialog" busy={busy} onClose={onClose}
      description={t('bots8.facts.forget.body')} error={failed} errorTestId="bot-fact-forget-error"
      footer={(
        <>
          <Button onClick={onClose} data-testid="bot-fact-forget-cancel">{t('common.cancel')}</Button>
          <Button variant="danger" busy={busy} disabled={!chain} data-autofocus data-testid="bot-fact-forget-ok" onClick={() => void forget()}>{t('bots8.facts.forget')}</Button>
        </>
      )}
    >
      {changed && <Alert small tone="warning" role="alert" data-testid="bot-fact-forget-changed">{t('bots8.facts.forget.changed')}</Alert>}
      {/* Read out when it comes: the dialog is open by then. */}
      <div aria-live="polite">
        {chain ? (
          <div data-testid="bot-fact-forget-what">
            <p className="bt-fact-words">{cut(chain.fact.content, 600)}</p>
            {chain.earlier.length > 0 && (
              <>
                <p className="bt-sub">{t('bots8.facts.forget.earlier')}</p>
                {chain.earlier.map(item => <p key={item.id} className="bt-fact-words is-earlier">{cut(item.content, 300)}</p>)}
              </>
            )}
          </div>
        ) : failed === null && <EmptyLine busy>{t('bots8.facts.forget.looking')}</EmptyLine>}
      </div>
    </Dialog>
  );
}
