import { useCallback, useEffect, useRef, useState } from 'react';
import { MarkdownText } from '@gian/chat-ui';
import { useT } from '../i18n/index.js';
import { loadBotMemory, loadBotMemoryFile, saveBotMemoryFile, type BotMemoryFile } from './bots-client.js';
import { useBots } from './bots-store.js';
import { movedEdits, setTabDirty } from '../workbench/dirty-tabs.js';
import '../styles/bot-memory.css';

/** The core memory file every bot has. */
export const BOT_MEMORY_CORE = 'MEMORY.md';

/** Files in the order the picker lists them: MEMORY.md, the journal
 *  (newest day first), then notes. */
export function orderMemoryFiles(files: readonly BotMemoryFile[]): BotMemoryFile[] {
  const rank = (path: string) => (path === BOT_MEMORY_CORE ? 0 : path.startsWith('journal/') ? 1 : 2);
  return [...files].sort((a, b) => rank(a.path) - rank(b.path)
    || (rank(a.path) === 1 ? b.path.localeCompare(a.path) : a.path.localeCompare(b.path)));
}

/**
 * One of a bot's memory files as a tab ("Open memory"): Markdown, shown as
 * Preview by default with a Source | Preview switch. Editing marks the tab
 * unsaved; ⌘S saves through the bot's memory API. The picker in the header
 * opens the bot's other memory files (journal days, notes) as tabs.
 */
export function BotMemoryTab({ tabId, botId, path, initialMode, onOpenFile }: {
  tabId: string;
  botId: string;
  path: string;
  initialMode?: 'preview' | 'source';
  onOpenFile: (path: string) => void;
}) {
  const t = useT();
  const bot = useBots()?.find(candidate => candidate.id === botId) ?? null;
  const [files, setFiles] = useState<BotMemoryFile[]>([]);
  const [moved] = useState(() => movedEdits<{ saved: string | null; text: string | null; mode: 'preview' | 'source' }>(tabId));
  const [saved, setSaved] = useState<string | null>(moved?.saved ?? null);
  const [text, setText] = useState<string | null>(moved?.text ?? null);
  const [error, setError] = useState('');
  const [mode, setMode] = useState<'preview' | 'source'>(moved?.mode ?? initialMode ?? 'preview');
  useEffect(() => {
    if (initialMode === 'source') setMode('source');
  }, [initialMode]);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  const dirty = text !== null && saved !== null && text !== saved;
  const textRef = useRef(text);
  textRef.current = text;

  const load = useCallback((signal?: AbortSignal, keep = false) => {
    setError('');
    return Promise.all([loadBotMemory(botId, signal), loadBotMemoryFile(botId, path, signal)])
      .then(([memory, file]) => {
        if (signal?.aborted) return;
        setFiles(orderMemoryFiles(memory.files));
        if (keep) return;
        setSaved(file.content);
        setText(previous => (previous === null || previous === textRef.current ? file.content : previous));
      })
      .catch(err => { if (!signal?.aborted) setError(err instanceof Error ? err.message : String(err)); });
  }, [botId, path]);

  useEffect(() => {
    const controller = new AbortController();
    if (!moved) { setText(null); setSaved(null); }
    void load(controller.signal, moved !== null);
    return () => controller.abort();
  }, [load, moved]);

  // The bot edits its memory too: re-read when it changed, unless the
  // owner is in the middle of an edit.
  const updatedAt = bot?.memoryUpdatedAt ?? null;
  const firstUpdate = useRef(updatedAt);
  useEffect(() => {
    if (updatedAt === firstUpdate.current) return;
    firstUpdate.current = updatedAt;
    if (!dirty) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [updatedAt]);

  const save = useCallback(async (): Promise<boolean> => {
    const content = textRef.current;
    if (content === null) return true;
    setStatus('saving');
    setError('');
    try {
      await saveBotMemoryFile(botId, path, content);
      setSaved(content);
      setStatus('saved');
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStatus('idle');
      return false;
    }
  }, [botId, path]);

  useEffect(() => {
    setTabDirty(tabId, dirty ? save : null, () => ({ saved, text: textRef.current, mode }));
  }, [dirty, mode, save, saved, tabId]);
  useEffect(() => () => setTabDirty(tabId, null), [tabId]);

  const onKeyDown = (event: React.KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (dirty) void save();
    }
  };

  const shown = text ?? saved;
  return (
    <div className="doc-view bot-memory" data-testid="bot-memory-tab" onKeyDown={onKeyDown}>
      <div className="fhead">
        <select
          className="bot-memory-pick"
          aria-label={t('bot.memory.files')}
          value={path}
          data-testid="bot-memory-pick"
          onChange={event => onOpenFile(event.target.value)}
        >
          {!files.some(file => file.path === path) && <option value={path}>{path}</option>}
          {files.map(file => <option key={file.path} value={file.path}>{file.path}</option>)}
        </select>
        <span className="bot-memory-meta">{t('bot.memory.markdown')}</span>
        {shown !== null && <span className="bot-memory-meta">{t('ide.file.lines').replace('{n}', String(shown.split('\n').length))}</span>}
        <span className="sp" />
        <span className="bot-memory-actions">
          {dirty
            ? <span className="bot-memory-state" data-testid="bot-memory-unsaved">{t('bot.memory.unsaved')}</span>
            : status === 'saved' && <span className="bot-memory-state" data-testid="bot-memory-saved">{t('bot.memory.saved')}</span>}
          <button
            type="button"
            className="bot-memory-save"
            data-testid="bot-memory-save"
            disabled={!dirty || status === 'saving'}
            onClick={() => { void save(); }}
          >
            {status === 'saving' ? t('common.saving') : t('common.save')}
          </button>
          <span className="seg-sm" role="group" aria-label={t('ide.file.view')}>
            <button type="button" className={mode === 'source' ? 'on' : ''} aria-pressed={mode === 'source'}
                    data-testid="bot-memory-source" onClick={() => setMode('source')}>{t('ide.file.source')}</button>
            <button type="button" className={mode === 'preview' ? 'on' : ''} aria-pressed={mode === 'preview'}
                    data-testid="bot-memory-preview" onClick={() => setMode('preview')}>{t('ide.file.preview')}</button>
          </span>
        </span>
      </div>
      {error && <p className="bot-memory-error" role="alert">{error}</p>}
      <div className="doc-body sheet-content">
        {shown === null
          ? !error && <div className="sheet-empty"><span className="spinner" aria-hidden="true" /> {t('sheet.loading')}</div>
          : mode === 'preview'
            ? <div className="md-preview"><MarkdownText>{shown}</MarkdownText></div>
            : (
              <textarea
                className="bot-memory-source"
                aria-label={path}
                spellCheck={false}
                value={shown}
                data-testid="bot-memory-text"
                onChange={event => { setText(event.target.value); setStatus('idle'); }}
              />
            )}
      </div>
    </div>
  );
}
