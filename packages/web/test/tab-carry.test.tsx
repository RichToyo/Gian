// What a tab takes along into another window (v0.8.8). The two pages share no
// memory: here the old one packs, forgets everything, and the new one unpacks.
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { __resetBotSidesForTests, botSide, setBotPlace, setBotSide, takeBotPlace } from '../src/botsv8/bot-side.js';
import { botWorker, botWorkerTitle, setBotWorker } from '../src/botsv8/bot-worker.js';
import { clearScopeMemory, readPane, writePane } from '../src/conversations/scope-memory.js';
import { sessionGitSubtab, sessionSide, setSessionGitSubtab, setSessionSide } from '../src/panels8/SessionSide.js';
import { carries, packTab, unpackTab, useCarried, type Packed } from '../src/workbench/carry.js';
import { HoldTab, TabIdContext, __resetDirtyTabsForTests, movedEdits, setTabDirty, tabIsFixed, tabStays } from '../src/workbench/dirty-tabs.js';
import { tabKey, type TabRef } from '../src/workbench/model.js';

const chat: TabRef = { kind: 'chat', sessionId: 's1' };
/** Through the main process: only plain data arrives. */
const travel = (packed: Packed): Packed => JSON.parse(JSON.stringify(structuredClone(packed))) as Packed;
afterEach(() => { clearScopeMemory(); });

it('a session: its side, the part of Git, and nothing of another one', () => {
  setSessionSide('s1', 'git');
  setSessionGitSubtab('s1', 'history');
  setSessionSide('s2', 'files');
  const packed = travel(packTab(chat));
  setSessionSide('s1', null);
  setSessionGitSubtab('s1', 'diff');
  unpackTab(chat, packed);
  expect([sessionSide('s1'), sessionGitSubtab('s1')]).toEqual(['git', 'history']);
  expect(packTab({ kind: 'chat', sessionId: 'never seen' })).not.toHaveProperty('side');
});

it('a conversation: its open thread', () => {
  const ref: TabRef = { kind: 'conversation', channelId: 'build' };
  writePane('build', { kind: 'thread', rootId: 'm1' });
  const packed = travel(packTab(ref));
  clearScopeMemory();
  expect(readPane('build')).toBeNull();
  unpackTab(ref, packed);
  expect(readPane('build')).toEqual({ kind: 'thread', rootId: 'm1' });
});

it('a bot: its tab, and the Worker that is open on it, with its name and side', () => {
  const ref: TabRef = { kind: 'bot', botId: 'ada' };
  setBotSide('ada', 'memory');
  setBotWorker('ada', 'w1', 'Tidy the importer');
  setSessionSide('w1', 'status');
  const packed = travel(packTab(ref));
  __resetBotSidesForTests();
  setBotWorker('ada', null);
  setSessionSide('w1', null);
  unpackTab(ref, packed);
  expect([botSide('ada'), botWorker('ada'), botWorkerTitle('w1'), sessionSide('w1')]).toEqual(['memory', 'w1', 'Tidy the importer', 'status']);
});

it('what was asked of a bot in another window is taken out here, whole', () => {
  setBotPlace('ada', { tab: 'settings' });
  setBotWorker('ada', 'w1');
  expect(takeBotPlace('ada')).toEqual({ tab: 'settings', worker: 'w1' });
  expect(takeBotPlace('ada')).toEqual({ worker: null });
});

it('unsaved edits, until the new editor has them', () => {
  const file: TabRef = { kind: 'file', workingTreeId: 't', path: 'a.ts' }, id = tabKey(file);
  setTabDirty(id, async () => true, () => ({ text: 'half a line' }));
  const packed = travel(packTab(file));
  __resetDirtyTabsForTests();
  expect(movedEdits(id)).toBeNull();
  unpackTab(file, packed);
  expect(movedEdits(id)).toEqual({ text: 'half a line' });
  setTabDirty(id, async () => true, () => ({ text: 'a line' }));
  expect(movedEdits(id)).toEqual({ text: 'a line' });
  // Saved: an editor that opens later starts with the file.
  setTabDirty(id, null);
  expect(movedEdits(id)).toBeNull();
});

it('what comes for code that isn\'t loaded yet waits for it; one that fails takes nothing else along', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const got = vi.fn();
  carries('broken', { pack: () => undefined, unpack: () => { throw new Error('no'); } });
  unpackTab(chat, { broken: 1, late: [1], later: 2 });
  carries('late', { pack: () => undefined, unpack: got });
  expect(got.mock.calls).toEqual([[[1], chat, 'chat:s1']]);
  expect(log).toHaveBeenCalledTimes(1);
  log.mockRestore();
});

function Form({ name, fixed }: { name: string; fixed?: boolean }) {
  const [words, setWords] = useCarried(name, '');
  return <><input aria-label={name} value={words} onChange={event => setWords(event.target.value)} />{words && <HoldTab carried={!fixed} />}</>;
}
const inTab = (id: string, form: React.ReactNode) => <TabIdContext.Provider value={id}>{form}</TabIdContext.Provider>;

it('a form that is half filled in goes along; one that can\'t keeps its tab where it is', async () => {
  const user = userEvent.setup();
  const old = render(inTab('chat:s1', <Form name="answer" />));
  expect(packTab(chat)).not.toHaveProperty('forms');
  await user.type(screen.getByLabelText('answer'), 'Monday');
  expect([tabStays('chat:s1'), tabIsFixed('chat:s1')]).toEqual([true, false]);
  const packed = travel(packTab(chat));
  expect(packTab({ kind: 'chat', sessionId: 's2' })).not.toHaveProperty('forms');
  old.unmount();
  expect([tabStays('chat:s1'), packTab(chat).forms]).toEqual([false, undefined]);

  unpackTab(chat, packed);
  const there = render(inTab('chat:s1', <Form name="answer" />));
  expect(screen.getByLabelText('answer')).toHaveValue('Monday');
  await user.clear(screen.getByLabelText('answer'));
  there.unmount();
  // Once: the next one is empty.
  const next = render(inTab('chat:s1', <Form name="answer" />));
  expect(screen.getByLabelText('answer')).toHaveValue('');
  next.unmount();

  render(inTab('chat:s1', <Form name="own" fixed />));
  await user.type(screen.getByLabelText('own'), 'x');
  expect(tabIsFixed('chat:s1')).toBe(true);
  await user.clear(screen.getByLabelText('own'));
  expect(tabIsFixed('chat:s1')).toBe(false);
});
