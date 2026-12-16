import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, FileText, Folder, FolderOpen } from 'lucide-react';
import type { PaTaskSummary } from '@gian/shared';
import { loadBotMemory, loadBotMemoryFile } from '../bots/bots-client.js';
import { BOT_MEMORY_CORE } from '../bots/BotMemoryTab.js';
import { useT } from '../i18n/index.js';
import { fileName, historyDays, memoryTree, type MemoryTree } from './bot-history.js';

const PREVIEW_LINES = 12;
const FOLDER_PREVIEW = 7;

/**
 * The `.botpane` Memory tab (PRD §5.5, M5.7): a structured browser of the
 * bot's memory folder — `MEMORY.md` with a short preview and Edit, then the
 * `journal/` days (newest first) and `notes/` as folders. Each file opens as
 * itself in a memory tab; journal and notes never collapse to `MEMORY.md`.
 */
export function BotPaneMemory({ botId, updatedAt, onOpen }: { botId: string; updatedAt: number | null | undefined; onOpen: (path: string, mode?: 'preview' | 'source') => void }) {
  const t = useT();
  const [tree, setTree] = useState<MemoryTree | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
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
        if (!next.core) { setPreview(null); return; }
        return loadBotMemoryFile(botId, BOT_MEMORY_CORE, controller.signal)
          .then(file => setPreview(file.content.split('\n').slice(0, PREVIEW_LINES).join('\n')));
      })
      .catch(err => { if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err)); });
    return () => controller.abort();
  }, [botId, updatedAt]);

  if (error) return <p className="bp8-empty" role="alert" data-testid="botpane-memory">{error}</p>;
  if (!tree) return <p className="bp8-empty" data-testid="botpane-memory">{t('bots8.memory.loading')}</p>;

  const folder = (key: 'journal' | 'notes', files: string[]) => {
    const shown = all[key] ? files : files.slice(0, FOLDER_PREVIEW);
    return (
      <div className="bp8-mf" data-testid={`memory-folder-${key}`}>
        <button type="button" className="bp8-line" aria-expanded={open[key]} onClick={() => setOpen(prev => ({ ...prev, [key]: !prev[key] }))}>
          {open[key] ? <FolderOpen aria-hidden /> : <Folder aria-hidden />}
          <span>{key}/</span>
          <span className="bp8-dim">{t(files.length === 1 ? 'bots8.memory.fileOne' : 'bots8.memory.fileMany').replace('{n}', String(files.length))}</span>
          {open[key] ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
        </button>
        {open[key] && (
          <div className="bp8-mf-kids">
            {files.length === 0 && <p className="bp8-empty">{t(`bots8.memory.empty.${key}`)}</p>}
            {shown.map(path => (
              <button key={path} type="button" className="bp8-line" data-testid={`memory-file:${path}`} onClick={() => onOpen(path)}>
                <FileText aria-hidden /><span>{fileName(path)}</span>
              </button>
            ))}
            {files.length > shown.length && (
              <button type="button" className="bp8-line bp8-more" onClick={() => setAll(prev => ({ ...prev, [key]: true }))}>
                <span>{t('bots8.repo.more').replace('{n}', String(files.length - shown.length))}</span>
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="bp8-mem" data-testid="botpane-memory">
      <div className="bp8-mprev" data-testid="memory-core">
        <div className="bp8-mprev-h">
          <FileText aria-hidden /><strong>{BOT_MEMORY_CORE}</strong>
          <button type="button" className="btn8" data-testid={`memory-file:${BOT_MEMORY_CORE}`} onClick={() => onOpen(BOT_MEMORY_CORE, 'source')}>{t('bots8.memory.edit')}</button>
        </div>
        <pre className="bp8-md">{tree.core ? preview ?? '' : t('bots8.memory.noCore')}</pre>
      </div>
      {folder('journal', tree.journal)}
      {folder('notes', tree.notes)}
      {tree.other.map(path => (
        <button key={path} type="button" className="bp8-line" data-testid={`memory-file:${path}`} onClick={() => onOpen(path)}>
          <FileText aria-hidden /><span>{path}</span>
        </button>
      ))}
    </div>
  );
}

function at(task: PaTaskSummary): number { return task.finishedAt ?? task.updatedAt; }

/** Completed tasks, newest first across all days. */
export function BotPaneHistory({ done, onOpenSession }: { done: readonly PaTaskSummary[]; onOpenSession: (sessionId: string) => void }) {
  const t = useT();
  const [limit, setLimit] = useState(5);
  const days = historyDays(done, Date.now(), limit);
  if (days.length === 0) return <p className="bp8-empty">{t('bots8.pane.noHistory')}</p>;
  const origin = (task: PaTaskSummary) => t(`bots8.history.from.${task.startedBy}`);
  return (
    <div className="bp8-hist" data-testid="botpane-history">
      {days.map(day => (
        <section key={day.key} data-testid={`history-day-${day.key}`}>
          <h4 className="cap8">{day.label.kind === 'date'
            ? new Date(day.label.at).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })
            : t(`bots8.history.${day.label.kind}`)}</h4>
          {day.tasks.map(task => {
            const sub = [
              task.state === 'failed' ? t('bots8.history.failed') : task.state === 'cancelled' ? t('bots8.history.cancelled') : null,
              origin(task),
              task.workers.total ? t(task.workers.total === 1 ? 'bots8.workerOne' : 'bots8.workerMany').replace('{n}', String(task.workers.total)) : null,
              task.outcome?.summary ?? null,
            ].filter(Boolean).join(' · ');
            const body = (
              <>
                <i className="b8-dot" data-tone={task.state === 'failed' ? 'failed' : 'done'} aria-hidden />
                <span className="bp8-hist-t"><strong>{task.title}</strong><span className="bp8-dim">{sub}</span></span>
                <span className="bp8-dim">{new Date(at(task)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>
              </>
            );
            return task.historySessionId
              ? <button key={task.id} type="button" className="bp8-line bp8-hrow" data-testid={`history-task-${task.id}`} onClick={() => onOpenSession(task.historySessionId!)}>{body}</button>
              : <div key={task.id} className="bp8-line bp8-hrow" data-testid={`history-task-${task.id}`}>{body}</div>;
          })}
        </section>
      ))}
      {done.length > limit && (
        <button type="button" className="link8" onClick={() => setLimit(limit + 5)}>
          {t('bots8.repo.more').replace('{n}', String(done.length - limit))}
        </button>
      )}
    </div>
  );
}
