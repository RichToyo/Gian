/**
 * A bot's memory: the Markdown files in its memory directory. List them
 * (paged), read one (all its pages), edit it as Markdown and save it whole
 * (bots.memory.write). Leaving an edit with changes asks first.
 */

import { useEffect, useId, useState } from 'react';
import { MarkdownText } from '@gian/chat-ui';
import type { RemoteBot } from '@gian/remote-protocol';
import { useT } from '../../i18n/index.js';
import { ErrorNote, InlineConfirm, Section, useBotCommand, useBotErrorText, useBotManagement, useBotQuery } from './common.js';

const READ_PAGES_MAX = 16;
const FILE_MAX = 300;
const CONTENT_MAX = 100000;

export function BotMemory({ bot }: { bot: RemoteBot }) {
  const [file, setFile] = useState<string | null>(null);
  return file === null
    ? <MemoryList bot={bot} onOpen={setFile} />
    : <MemoryFile bot={bot} file={file} onClose={() => setFile(null)} />;
}

function MemoryList({ bot, onOpen }: { bot: RemoteBot; onOpen: (file: string) => void }) {
  const t = useT();
  const errorText = useBotErrorText();
  const { online } = useBotManagement();
  const [offset, setOffset] = useState(0);
  const [files, setFiles] = useState<string[]>([]);
  const query = useBotQuery('bots.memory.list', { bot_id: bot.id, ...(offset ? { offset } : {}) }, `${bot.id}:${offset}`);
  useEffect(() => {
    if (!query.data) return;
    const page = query.data.files;
    setFiles(previous => (offset === 0 ? page : [...previous, ...page.filter(name => !previous.includes(name))]));
  }, [query.data, offset]);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const nameId = useId();
  const newName = name.trim() && !/\.[a-z0-9]+$/i.test(name.trim()) ? `${name.trim()}.md` : name.trim();
  const create = () => {
    if (!newName) return;
    if (files.includes(newName)) { onOpen(newName); return; }
    onOpen(`new:${newName}`);
  };
  return (
    <Section title={t('botm.memory.title')} testId="rw-bm-memory"
      trailing={!naming && <button type="button" className="btn xs secondary" disabled={!online} onClick={() => setNaming(true)}>{t('botm.memory.new')}</button>}>
      <p className="rw-card-hint">{t('botm.memory.hint')}</p>
      {naming && (
        <form className="rw-bm-inline-form" onSubmit={event => { event.preventDefault(); create(); }}>
          <label className="rw-form-label" htmlFor={nameId}>{t('botm.memory.fileName')}</label>
          <div className="rw-bm-inline-row">
            <input id={nameId} className="rw-input" value={name} maxLength={FILE_MAX} placeholder="notes.md" autoFocus
              onChange={event => setName(event.target.value)} />
            <button type="button" className="btn sm ghost" onClick={() => { setNaming(false); setName(''); }}>{t('common.cancel')}</button>
            <button type="submit" className="btn sm primary" disabled={!newName}>{t('botm.memory.create')}</button>
          </div>
        </form>
      )}
      {query.error !== null && <ErrorNote onRetry={query.reload}>{errorText(query.error)}</ErrorNote>}
      {files.length === 0 && !query.loading && query.error === null && <p className="rw-card-hint">{t('botm.memory.empty')}</p>}
      {files.length > 0 && (
        <ul className="rw-bm-list">
          {files.map(entry => (
            <li key={entry}>
              <button type="button" className="rw-bm-file" onClick={() => onOpen(entry)}>
                <span className="rw-bm-file-name">{entry}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {query.loading && <span className="rw-bm-muted" role="status">{t('botm.loading')}</span>}
      {query.data?.next_offset != null && !query.loading && (
        <button type="button" className="btn sm ghost rw-bm-more" onClick={() => setOffset(query.data!.next_offset!)}>{t('botm.memory.more')}</button>
      )}
    </Section>
  );
}

/** Read every page of a file (the Host pages long files). */
async function readWhole(
  command: ReturnType<typeof useBotCommand>,
  botId: string,
  file: string,
): Promise<string> {
  let content = '';
  let offset: number | null = 0;
  for (let page = 0; offset !== null && page < READ_PAGES_MAX; page += 1) {
    const result: { content: string; next_offset: number | null } = await command('bots.memory.read', { bot_id: botId, file, ...(offset ? { offset } : {}) });
    content += result.content;
    offset = result.next_offset;
  }
  return content;
}

function MemoryFile({ bot, file: rawFile, onClose }: { bot: RemoteBot; file: string; onClose: () => void }) {
  const t = useT();
  const command = useBotCommand();
  const errorText = useBotErrorText();
  const { online } = useBotManagement();
  const isNew = rawFile.startsWith('new:');
  const file = isNew ? rawFile.slice(4) : rawFile;
  const [content, setContent] = useState<string | null>(isNew ? '' : null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [draft, setDraft] = useState<string | null>(isNew ? '' : null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [confirmLeave, setConfirmLeave] = useState<null | 'close' | 'cancel'>(null);
  const [saved, setSaved] = useState(false);
  const editorId = useId();
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    if (isNew) return;
    let live = true;
    setLoadError(null);
    readWhole(command, bot.id, file).then(
      text => { if (live) setContent(text); },
      error => { if (live) setLoadError(error); },
    );
    return () => { live = false; };
  }, [command, bot.id, file, isNew, nonce]);
  const dirty = draft !== null && draft !== (content ?? '');
  const leave = (kind: 'close' | 'cancel') => {
    if (dirty) { setConfirmLeave(kind); return; }
    if (kind === 'close' || isNew) onClose(); else setDraft(null);
  };
  const save = () => {
    if (draft === null) return;
    setSaving(true);
    setSaveError(null);
    command('bots.memory.write', { bot_id: bot.id, file, content: draft }).then(
      () => { setContent(draft); setDraft(null); setSaved(true); },
      setSaveError,
    ).finally(() => setSaving(false));
  };
  return (
    <section className="rw-card rw-bm-section rw-bm-memfile" aria-label={file} data-testid="rw-bm-memory-file">
      <div className="rw-card-head">
        <button type="button" className="btn xs ghost" onClick={() => leave('close')}>{t('botm.memory.back')}</button>
        <h2 className="rw-card-title rw-bm-file-title">{file}</h2>
        {draft === null && content !== null && (
          <button type="button" className="btn xs secondary" disabled={!online}
            onClick={() => { setDraft(content); setSaved(false); }}>{t('botm.memory.edit')}</button>
        )}
      </div>
      {loadError !== null && <ErrorNote onRetry={() => setNonce(value => value + 1)}>{errorText(loadError)}</ErrorNote>}
      {content === null && loadError === null && <span className="rw-bm-muted" role="status">{t('botm.loading')}</span>}
      {saved && draft === null && <span className="rw-bm-saved" role="status">{t('botm.saved')}</span>}
      {draft === null && content !== null && (
        content.trim()
          ? <div className="rw-bm-markdown"><MarkdownText>{content}</MarkdownText></div>
          : <p className="rw-card-hint">{t('botm.memory.fileEmpty')}</p>
      )}
      {draft !== null && (
        <>
          <label className="rw-form-label" htmlFor={editorId}>{t('botm.memory.markdown')}</label>
          <textarea id={editorId} className="rw-input rw-bm-textarea rw-bm-editor" value={draft} maxLength={CONTENT_MAX}
            rows={14} spellCheck={false} onChange={event => setDraft(event.target.value)} />
          {saveError !== null && <ErrorNote>{errorText(saveError)}</ErrorNote>}
          {confirmLeave ? (
            <InlineConfirm text={t('botm.memory.discardConfirm')} confirmLabel={t('botm.memory.discard')}
              onCancel={() => setConfirmLeave(null)}
              onConfirm={() => {
                setConfirmLeave(null);
                setDraft(null);
                if (confirmLeave === 'close' || isNew) onClose();
              }} />
          ) : (
            <div className="rw-form-actions">
              <button type="button" className="btn sm ghost" onClick={() => leave('cancel')}>{t('common.cancel')}</button>
              <button type="button" className="btn sm primary" disabled={!online || saving || (!dirty && !isNew)} onClick={save}>
                {saving ? t('botm.saving') : t('botm.save')}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
