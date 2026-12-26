import { useContext, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { LoaderCircle } from 'lucide-react';
import { updateBotConnector, type BotConnectorChange } from '../bots/bots-client.js';
import { useT } from '../i18n/index.js';
import { Button, Dialog } from '../ui/index.js';
import { HoldTab, TabInFrontContext } from '../workbench/dirty-tabs.js';
import { AboutFields, ServerFields, nameProblem, readServer, serverDraft, type About, type ServerProblem } from './AddConnector.js';
import { errorWords, say, usualIcon } from './connector-parts.js';
import { checkConnector, inboundId, updateMcpServer, type ConnectorEntry, type McpConfig } from './connectors-adapter.js';
import { refreshInbound } from './inbound.js';

/**
 * What a connector is called and looks like, and its server. Each bot has its
 * own binding, which the name holds together, so all of them change or none:
 * if one can't, those before it get back what they had.
 */
export async function saveConnector(entry: ConnectorEntry, about: About, mcp: McpConfig | null): Promise<void> {
  const undo: Array<() => Promise<unknown>> = [];
  try {
    if (entry.mcp) {
      const before = { name: entry.name, description: entry.description, icon: entry.icon, mcp: entry.mcp };
      undo.push(() => updateMcpServer(entry.id, before));
      await updateMcpServer(entry.id, { ...about, mcp: mcp ?? entry.mcp });
    }
    for (const { bot, binding } of entry.inbound) {
      const before = { name: binding.name, description: binding.description ?? '', icon: binding.icon ?? '' };
      const change = Object.fromEntries(Object.entries(about).filter(([key, value]) => before[key as keyof About] !== value)) as BotConnectorChange;
      if (Object.keys(change).length === 0) continue;
      undo.push(() => updateBotConnector(bot.id, binding.id, before));
      await updateBotConnector(bot.id, binding.id, change);
    }
  } catch (failure) {
    // The last one is what failed: it has nothing to undo, and trying costs nothing.
    for (const back of undo.reverse()) await back().catch(() => undefined);
    throw failure;
  } finally {
    await Promise.all(entry.inbound.map(({ bot }) => refreshInbound(bot.id)));
  }
}

export function EditConnector({ entry, entries, onSaved, onClose }: {
  entry: ConnectorEntry;
  entries: readonly ConnectorEntry[];
  /** Under this ID in the list from now on. */
  onSaved: (id: string, name: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const formId = useId();
  const inFront = useContext(TabInFrontContext);
  const [about, setAbout] = useState<About>({ name: entry.name, description: entry.description, icon: entry.icon });
  const [server, setServer] = useState(() => (entry.mcp ? serverDraft(entry.mcp) : null));
  const [problem, setProblem] = useState<{ field: 'name' | ServerProblem['field'] | null; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => { if (problem) form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(); }, [problem]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const wrongName = nameProblem(about.name, entry.caps, entries, t, entry);
    if (wrongName) { setProblem({ field: 'name', text: wrongName }); return; }
    const read = server && readServer(server, t);
    if (read && 'problem' in read) { setProblem(read.problem); return; }
    const next = { name: about.name.trim(), description: about.description.trim(), icon: about.icon };
    setBusy(true);
    try {
      await saveConnector(entry, next, read ? read.mcp : null);
      if (entry.mcp) void checkConnector(entry.id);
      onSaved(entry.mcp ? entry.id : inboundId(next.name), next.name);
      onClose();
    } catch (failure) {
      setBusy(false);
      setProblem({ field: null, text: errorWords(failure) });
    }
  };
  return (
    <>
      <HoldTab />
      <Dialog
        open={inFront} onClose={onClose} size="md" title={say(t, 'conn8.edit.title', { name: entry.name })} data-testid="conn8-edit" className="c8-add" dismissOnScrim={false}
        footer={(
          <>
            <Button onClick={onClose}>{t('common.cancel')}</Button>
            <Button variant="primary" type="submit" form={formId} aria-disabled={busy || undefined} data-testid="conn8-edit-save"
                    icon={busy ? <LoaderCircle className="c8-spin" /> : undefined}>{t('conn8.edit.save')}</Button>
          </>
        )}
      >
        <form ref={form} id={formId} noValidate className="c8-form" onSubmit={event => void save(event)}>
          <AboutFields value={about} usual={usualIcon(entry.caps)} error={problem?.field === 'name' ? problem.text : null}
                       hint={entry.inbound.length > 1 && t('conn8.edit.allBots')}
                       onChange={value => { setAbout(value); setProblem(null); }} />
          {server && (
            <ServerFields value={server} problem={problem?.field === 'target' || problem?.field === 'env' ? { field: problem.field, text: problem.text } : null}
                          onChange={value => { setServer(value); setProblem(null); }} />
          )}
          {problem?.field === null && <p className="a8-error" role="alert" data-testid="conn8-edit-error">{say(t, 'conn8.edit.failed', { why: problem.text })}</p>}
        </form>
      </Dialog>
    </>
  );
}
