/**
 * Bot management (wire.bot_management_v1, docs/remote-bots.md) for the
 * fixture controller: an in-memory execution Host that answers the same
 * commands with the same shapes and the same refusals, so tests and
 * screenshots exercise the real screens without a network.
 */

import { RemoteProtocolError, type BotManagementMethod, type RemoteBot } from '@gian/remote-protocol';
import type { BotCommandParams, BotCommandResult } from './types.js';

type WorkItem = BotCommandResult<'bots.work'>['items'][number];
type Settings = BotCommandResult<'bots.settings'>;
type Binding = BotCommandResult<'bots.connectors.list'>['bindings'][number];

/** One bot's management data on the fixture Host. */
export interface FixtureBotManage {
  settings: Settings;
  work: WorkItem[];
  memory: Record<string, string>;
  connectors: Binding[];
}

export interface FixtureBotCall {
  method: BotManagementMethod;
  params: unknown;
  commandId?: string;
}

/** Page sizes: the Host's limits, except work (small to show paging). */
export const FIXTURE_WORK_PAGE = 5;
const MEMORY_PAGE = 64;
const MEMORY_READ_CHARS = 16000;
const CONNECTOR_PAGE = 64;

export interface FixtureBotHost {
  list(): RemoteBot[];
  setList(next: RemoteBot[]): void;
  manage: Record<string, FixtureBotManage>;
  newId(prefix: string): string;
}

/** Runs one command against the fixture Host; throws the Host's errors. */
export function runFixtureBotCommand<M extends BotManagementMethod>(
  host: FixtureBotHost,
  method: M,
  rawParams: BotCommandParams<M>,
): BotCommandResult<M> {
  const params = rawParams as Record<string, unknown> & { bot_id?: string };
  const bots = host.list();
  const bot = params.bot_id ? bots.find(item => item.id === params.bot_id) : undefined;
  if (method !== 'bots.create' && !bot) throw new RemoteProtocolError('RESOURCE_NOT_FOUND', 'bot not found');
  const manage = bot ? (host.manage[bot.id] ??= defaultManage(bot)) : undefined;
  const result = (value: unknown) => value as BotCommandResult<M>;
  const patchBot = (patch: Partial<RemoteBot>) => host.setList(host.list().map(item => (item.id === bot!.id ? { ...item, ...patch } : item)));
  switch (method) {
    case 'bots.settings':
      return result(manage!.settings);
    case 'bots.work': {
      const offset = (params.offset as number | undefined) ?? 0;
      const items = params.work_id ? manage!.work.filter(item => item.id === params.work_id) : manage!.work;
      const page = items.slice(offset, offset + FIXTURE_WORK_PAGE);
      return result({ items: page, next_offset: offset + FIXTURE_WORK_PAGE < items.length ? offset + FIXTURE_WORK_PAGE : null });
    }
    case 'bots.create': {
      const id = host.newId('bot');
      const p = params as BotCommandParams<'bots.create'>;
      const created: RemoteBot = {
        id, name: p.name.trim(), icon: p.icon ?? 'bot', color: p.color ?? 'plum',
        agent: { id: p.agent_id, name: p.agent_id === 'agent-claude' ? 'Claude' : 'Codex', proxy: 'codex' },
        session_id: null, state: 'not_ready', counts: { working: 0, needs_you: 0, watching: 0 }, unread: false,
        unseen_messages: 0, active_workers: 0, last_activity_at: Date.now(),
      };
      host.setList([created, ...host.list()]);
      host.manage[id] = { settings: { name: created.name, instructions: p.instructions ?? '', agent_id: p.agent_id,
        model_id: p.model_id ?? null, effort: p.effort ?? null, icon: created.icon, color: created.color,
        workspace_id: p.workspace_id ?? null }, work: [], memory: {}, connectors: [] };
      return result({ bot_id: id, conversation_ready: false });
    }
    case 'bots.update': {
      const p = params as BotCommandParams<'bots.update'>;
      if (p.agent_id !== undefined && p.agent_id !== manage!.settings.agent_id && botBusy(bot!)) {
        throw new RemoteProtocolError('PRECONDITION_FAILED', 'The bot is working. Change the Agent once it is idle.');
      }
      const { bot_id: _bot, conversation: _conversation, ...changes } = p;
      manage!.settings = { ...manage!.settings, ...changes } as Settings;
      patchBot({ name: manage!.settings.name, icon: manage!.settings.icon, color: manage!.settings.color,
        ...(p.agent_id ? { agent: { id: p.agent_id, name: p.agent_id === 'agent-claude' ? 'Claude' : 'Codex', proxy: 'codex' } } : {}) });
      return result({ bot_id: bot!.id, conversation_ready: true });
    }
    case 'bots.pause': {
      patchBot({ state: params.paused ? 'paused' : 'idle' });
      return result({ bot_id: bot!.id });
    }
    case 'bots.delete':
      host.setList(host.list().filter(item => item.id !== bot!.id));
      return result({ bot_id: bot!.id });
    case 'bots.memory.list': {
      const offset = (params.offset as number | undefined) ?? 0;
      const files = Object.keys(manage!.memory).sort();
      return result({ files: files.slice(offset, offset + MEMORY_PAGE),
        next_offset: offset + MEMORY_PAGE < files.length ? offset + MEMORY_PAGE : null });
    }
    case 'bots.memory.read': {
      const content = manage!.memory[params.file as string];
      if (content === undefined) throw new RemoteProtocolError('RESOURCE_NOT_FOUND', 'memory file not found');
      const offset = (params.offset as number | undefined) ?? 0;
      return result({ content: content.slice(offset, offset + MEMORY_READ_CHARS),
        next_offset: offset + MEMORY_READ_CHARS < content.length ? offset + MEMORY_READ_CHARS : null });
    }
    case 'bots.memory.write':
      manage!.memory[params.file as string] = params.content as string;
      return result({ bot_id: bot!.id });
    case 'bots.connectors.list': {
      const offset = (params.offset as number | undefined) ?? 0;
      return result({ bindings: manage!.connectors.slice(offset, offset + CONNECTOR_PAGE),
        next_offset: offset + CONNECTOR_PAGE < manage!.connectors.length ? offset + CONNECTOR_PAGE : null });
    }
    case 'bots.connectors.create': {
      const id = host.newId('binding');
      manage!.connectors = [...manage!.connectors, { id, name: params.name as string, wake: params.wake as boolean }];
      patchBot({ counts: { ...bot!.counts, watching: bot!.counts.watching + 1 } });
      return result({ binding_id: id });
    }
    case 'bots.connectors.revoke': {
      if (!manage!.connectors.some(item => item.id === params.binding_id)) {
        throw new RemoteProtocolError('RESOURCE_NOT_FOUND', 'binding not found');
      }
      manage!.connectors = manage!.connectors.filter(item => item.id !== params.binding_id);
      patchBot({ counts: { ...bot!.counts, watching: Math.max(0, bot!.counts.watching - 1) } });
      return result({ bot_id: bot!.id });
    }
    default:
      throw new RemoteProtocolError('INVALID_FRAME', `unknown method ${String(method)}`);
  }
}

function botBusy(bot: RemoteBot): boolean {
  return bot.state === 'working' || bot.state === 'needs_you' || bot.active_workers > 0;
}

function defaultManage(bot: RemoteBot): FixtureBotManage {
  return {
    settings: { name: bot.name, instructions: '', agent_id: bot.agent?.id ?? 'agent-codex', model_id: null, effort: null,
      icon: bot.icon, color: bot.color, workspace_id: null },
    work: [], memory: {}, connectors: [],
  };
}

/** The Release bot's management data: settings, finished and active work,
 *  memory notes and one connector. */
export function sampleBotManage(now = Date.now()): Record<string, FixtureBotManage> {
  const work = (partial: Partial<WorkItem> & { id: string; title: string }): WorkItem => ({
    goal: '', status: 'done', updated_at: now - 3_600_000, outcome: null, workers: [], ...partial,
  });
  return {
    'bot-release': {
      settings: {
        name: 'Release bot',
        instructions: 'Ship Gian releases. Keep CI green, prepare the changelog and the signed build, and ask me before tagging or publishing anything.',
        agent_id: 'agent-codex', model_id: 'gpt-5.3-codex', effort: 'high', icon: 'rocket', color: 'teal', workspace_id: 'ws-1',
      },
      work: [
        work({ id: 'job-release', title: 'Release 0.7.1', status: 'needs_user', updated_at: now - 2 * 60_000,
          goal: 'Signed, notarized 0.7.1 build with a changelog; tag after the owner says so.',
          workers: ['worker-release-checks', 'worker-flaky-test'] }),
        work({ id: 'job-changelog', title: 'Changelog for 0.7.1', status: 'working', updated_at: now - 5 * 60_000,
          goal: 'User-facing changelog from the merged PRs since 0.7.0.' }),
        work({ id: 'job-flaky', title: 'Fix flaky relay test', status: 'done', updated_at: now - 12 * 60_000,
          outcome: 'Missing await in the reconnect path; 12/12 relay tests pass', workers: ['worker-flaky-test'] }),
        work({ id: 'job-070-notes', title: 'Release notes for 0.7.0', status: 'done', updated_at: now - 3 * 86_400_000,
          outcome: 'Published to the website' }),
        work({ id: 'job-deps', title: 'Bump Electron to 39.2', status: 'cancelled', updated_at: now - 4 * 86_400_000,
          outcome: 'Owner postponed to 0.8' }),
        work({ id: 'job-sign', title: 'Rotate the signing certificate', status: 'done', updated_at: now - 6 * 86_400_000,
          outcome: 'New Developer ID in the Keychain' }),
        work({ id: 'job-ci', title: 'Speed up CI caching', status: 'done', updated_at: now - 9 * 86_400_000,
          outcome: 'pnpm store cache: CI 14 → 9 minutes' }),
      ],
      memory: {
        'release-checklist.md': '# Release checklist\n\n1. CI green on `main`\n2. Changelog reviewed by the owner\n3. Build signed and notarized\n4. **Ask before tagging**\n',
        'people.md': '# People\n\n- Owner prefers short status updates.\n- Ping on Needs you, not on progress.\n',
        'notes/0.7.1.md': '# 0.7.1\n\n- Relay flake fixed (missing `await`).\n',
      },
      connectors: [
        { id: '0f8e7c2a-5b1d-4e3a-9c6f-2d4b8a1e7f30', name: 'GitHub releases', wake: true },
        { id: '6a2c9e41-3d7b-4f85-a0c2-91e5b7d34f68', name: 'Crash reports', wake: false },
      ],
    },
  };
}
