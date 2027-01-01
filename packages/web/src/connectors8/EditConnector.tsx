import { useContext, useEffect, useRef, useState } from 'react';
import { updateBotConnector, type BotConnectorChange } from '../bots/bots-client.js';
import type { LaunchIssue } from '../agents/launch-model.js';
import { useT } from '../i18n/index.js';
import { Button, Dialog } from '../ui/index.js';
import { liveLinks } from './connector-ends.js';
import { HoldTab, TabInFrontContext } from '../workbench/dirty-tabs.js';
import { AboutFields, ServerFields, cleanupFailed, nameProblem, readServer, serverDraft, serverRefusal, useTakes, type About, type ServerProblem } from './AddConnector.js';
import { say, usualIcon } from './connector-parts.js';
import { checkConnector, inboundId, registeredServers, updateMcpServer, type ConnectorEntry, type McpConfig, type Secrets } from './connectors-adapter.js';
import { stillStored } from './headers.js';
import { refreshInbound } from './inbound.js';

/**
 * What a connector is called and looks like, and its server. Each bot has its
 * own binding, which the name holds together, so all of them change or none:
 * if one can't, those before it get back what they had. The server is last,
 * because a secret that was replaced can't be put back.
 */
export async function saveConnector(entry: ConnectorEntry, about: About, server: { mcp: McpConfig; secrets: Secrets; sameHeaders?: boolean } | null): Promise<void> {
  const undo: Array<() => Promise<unknown>> = [];
  try {
    for (const { bot, binding } of liveLinks(entry.inbound)) {
      const before = { name: binding.name, description: binding.description ?? '', icon: binding.icon ?? '' };
      const change = Object.fromEntries(Object.entries(about).filter(([key, value]) => before[key as keyof About] !== value)) as BotConnectorChange;
      if (Object.keys(change).length === 0) continue;
      undo.push(() => updateBotConnector(bot.id, binding.id, before));
      await updateBotConnector(bot.id, binding.id, change);
    }
    if (entry.mcp) await updateMcpServer(entry.id, { ...about, mcp: server?.mcp ?? entry.mcp }, server?.secrets, server?.sameHeaders);
  } catch (failure) {
    // The last one is what failed: it has nothing to undo, and trying costs nothing.
    // Where only the old secret couldn't be put away, the server has its new name already.
    if (!cleanupFailed(failure)) for (const back of undo.reverse()) await back().catch(() => undefined);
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
  const inFront = useContext(TabInFrontContext);
  const [about, setAbout] = useState<About>({ name: entry.name, description: entry.description, icon: entry.icon });
  const takes = useTakes();
  const [before] = useState(() => (entry.mcp ? serverDraft(entry.mcp) : null));
  const [server, setServer] = useState(before);
  const [problem, setProblem] = useState<{ field: 'name' | 'all' | 'part' | ServerProblem['field']; text: string; issues?: LaunchIssue[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const live = liveLinks(entry.inbound).length;
  const changed = about.name !== entry.name || about.description !== entry.description || about.icon !== entry.icon
    || JSON.stringify(server) !== JSON.stringify(before);
  const form = useRef<HTMLDivElement>(null);
  useEffect(() => { if (problem) form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(); }, [problem]);

  const save = async () => {
    const wrongName = nameProblem(about.name, entry.caps, entries, t, entry);
    if (wrongName) { setProblem({ field: 'name', text: wrongName }); return; }
    const read = server && readServer(server, t, takes);
    if (read && 'problem' in read) { setProblem(read.problem); return; }
    // Not of a server that was or becomes a command: that has to lose them.
    const sameHeaders = !!before && !!server && [before, server].every(({ transport }) => transport !== 'stdio') && JSON.stringify(server.headers) === JSON.stringify(before.headers);
    const next = { name: about.name.trim(), description: about.description.trim(), icon: about.icon };
    setBusy(true);
    try {
      await saveConnector(entry, next, read && { ...read, sameHeaders });
      if (entry.mcp) void checkConnector(entry.id);
      onSaved(entry.mcp ? entry.id : inboundId(next.name), next.name);
      onClose();
    } catch (failure) {
      setBusy(false);
      const said = serverRefusal(failure, t);
      const now = registeredServers().find(({ id }) => id === entry.id);
      if (server && now) setServer({ ...server, headers: stillStored(server.headers, now.mcp.secretHeaders ?? []) });
      setProblem(said.field === 'cwd' || said.field === 'headers' ? said : { field: cleanupFailed(failure) ? 'part' : 'all', text: said.text });
    }
  };
  return (
    <>
      <HoldTab />
      <Dialog
        open={inFront} onClose={onClose} onSubmit={() => void save()} busy={busy} unsaved={changed}
        title={say(t, 'conn8.edit.title', { name: entry.name })} data-testid="conn8-edit"
        error={problem?.field === 'all' ? say(t, 'conn8.edit.failed', { why: problem.text }) : problem?.field === 'part' && problem.text} errorTestId="conn8-edit-error"
        footer={(
          <>
            <Button onClick={onClose}>{t('common.cancel')}</Button>
            <Button variant="primary" type="submit" busy={busy} data-testid="conn8-edit-save">{t('conn8.edit.save')}</Button>
          </>
        )}
      >
        <div ref={form} className="conn-form">
          <AboutFields value={about} usual={usualIcon(entry.caps)} error={problem?.field === 'name' ? problem.text : null}
                       hint={[live > 1 && t('conn8.edit.allBots'), live < entry.inbound.length && t('conn8.edit.ended')].filter(Boolean).join(' ')}
                       onChange={value => { setAbout(value); setProblem(null); }} />
          {server && (
            <ServerFields value={server} takes={takes} problem={problem && problem.field !== 'name' && problem.field !== 'all' && problem.field !== 'part' ? { ...problem, field: problem.field } : null}
                          onChange={value => { setServer(value); setProblem(null); }} />
          )}
        </div>
      </Dialog>
    </>
  );
}
