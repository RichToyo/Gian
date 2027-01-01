import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { FileText, Folder, FolderOpen } from 'lucide-react';
import { loadBotMemory, loadBotMemoryFile } from '../bots/bots-client.js';
import { BOT_MEMORY_CORE } from '../bots/BotMemoryTab.js';
import { useT } from '../i18n/index.js';
import { keepsFacts, useHostFeatures } from '../utils/host-features.js';
import { fileName, memoryTree, type MemoryTree } from './bot-memory.js';
import { BotFacts, type FactLinks } from './facts/BotFacts.js';
import { Button, EmptyLine, OpenRow, Section } from '../ui/index.js';

const PREVIEW_LINES = 12;
const FOLDER_PREVIEW = 7;

/**
 * A bot's tab "Memory" (PRD §5.5, M5.7): a structured browser of the
 * bot's memory folder — `MEMORY.md` with a short preview and Edit, then the
 * `journal/` days (newest first) and `notes/` as folders. Each file opens as
 * itself in a memory tab; journal and notes never collapse to `MEMORY.md`.
 * Above them its facts, on a Host that keeps them (v0.8.8).
 */
export function BotPaneMemory({ botId, updatedAt, onOpen, facts }: {
  botId: string; updatedAt: number | null | undefined; onOpen: (path: string, mode?: 'preview' | 'source') => void;
  /** What its facts need beside the files. */
  facts?: Omit<FactLinks, 'files' | 'onOpenFile'> & { /** The bot's Activity. */ changed: unknown };
}) {
  const t = useT();
  const withFacts = keepsFacts(useHostFeatures());
  const [tree, setTree] = useState<MemoryTree | null>(null);
  /** `null`: the Host can't read the file now; the list is there all the same. */
  const [preview, setPreview] = useState<string | null>('');
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<'journal' | 'notes', boolean>>({ journal: true, notes: true });
  const [all, setAll] = useState<Record<'journal' | 'notes', boolean>>({ journal: false, notes: false });

  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    loadBotMemory(botId, controller.signal)
      .then(memory => {
        const next = memoryTree(memory.files.map(file => file.path));
        setTree(next);
        if (!next.core) return;
        return loadBotMemoryFile(botId, BOT_MEMORY_CORE, controller.signal)
          .then(file => setPreview(file.content.split('\n').slice(0, PREVIEW_LINES).join('\n')), () => { if (!controller.signal.aborted) setPreview(null); });
      })
      .catch(err => { if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err)); });
    return () => controller.abort();
  }, [botId, updatedAt]);

  // The files can be away while the facts are there, and the other way round.
  const files = useMemo(() => (tree ? [...(tree.core ? [BOT_MEMORY_CORE] : []), ...tree.journal, ...tree.notes, ...tree.other] : null), [tree]);
  const above = facts && withFacts && <BotFacts botId={botId} changed={facts.changed} links={{ ...facts, files, onOpenFile: onOpen }} />;
  const page = (rest: ReactNode) => <div data-testid="botpane-memory">{above}{rest}</div>;
  if (error) return page(<EmptyLine role="alert">{error}</EmptyLine>);
  if (!tree) return page(<EmptyLine busy>{t('bots8.memory.loading')}</EmptyLine>);

  const file = (path: string, name: string) => (
    <OpenRow key={path} openTestId={`memory-file:${path}`} leading={<FileText aria-hidden />} label={name} onOpen={() => onOpen(path)} />
  );
  const folder = (key: 'journal' | 'notes', files: string[]) => {
    const shown = all[key] ? files : files.slice(0, FOLDER_PREVIEW);
    return (
      <OpenRow data-testid={`memory-folder-${key}`} leading={open[key] ? <FolderOpen aria-hidden /> : <Folder aria-hidden />} label={`${key}/`}
               end={t(files.length === 1 ? 'bots8.memory.fileOne' : 'bots8.memory.fileMany').replace('{n}', String(files.length))}
               open={open[key]} onOpen={() => setOpen(prev => ({ ...prev, [key]: !prev[key] }))}>
        {files.length === 0 && <EmptyLine>{t(`bots8.memory.empty.${key}`)}</EmptyLine>}
        {shown.map(path => file(path, fileName(path)))}
        {files.length > shown.length && (
          <div className="ui-section-acts">
            <Button size="sm" variant="ghost" onClick={() => setAll(prev => ({ ...prev, [key]: true }))}>{t('bots8.repo.more').replace('{n}', String(files.length - shown.length))}</Button>
          </div>
        )}
      </OpenRow>
    );
  };

  return page(
    <>
      <Section title={BOT_MEMORY_CORE} data-testid="memory-core"
               aside={<Button size="sm" data-testid={`memory-file:${BOT_MEMORY_CORE}`} onClick={() => onOpen(BOT_MEMORY_CORE, 'source')}>{t('bots8.memory.edit')}</Button>}>
        {!tree.core ? <EmptyLine>{t('bots8.memory.noCore')}</EmptyLine>
          : preview === null ? <EmptyLine role="alert">{t('bots8.memory.unreadable')}</EmptyLine>
            : <pre className="ui-code bt-memory">{preview}</pre>}
      </Section>
      <Section title={t('bots8.memory.files')}>
        {folder('journal', tree.journal)}
        {folder('notes', tree.notes)}
        {tree.other.map(path => file(path, path))}
      </Section>
    </>,
  );
}
