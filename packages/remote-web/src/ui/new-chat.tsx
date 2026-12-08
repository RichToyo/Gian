/**
 * New Chat page: Agent + repository. Name, model and effort stay optional
 * with catalog defaults. Create waits for the canonical Host session before
 * entering the chat. There is no Task to pick (owner 2026-12-07: no Tasks
 * view) — except on a Host without the conversation directory, which can
 * only start a chat inside one of its open Tasks.
 */

import { useEffect, useMemo, useState } from 'react';
import { mutationsEnabled } from '../controller/types.js';
import { useT } from '../i18n/index.js';
import { useRemoteActions, useRemoteState } from './controller-context.js';
import { Icon } from './icons.js';
import { ProxyLogo } from './proxy-logo.js';

export function NewChatPage() {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();

  const catalog = state.catalog;
  const presetTaskId = state.view.kind === 'new-chat' ? state.view.presetTaskId : '';

  const [workspaceId, setWorkspaceId] = useState<string>(catalog?.workspaces[0]?.id ?? '');
  const [agentId, setAgentId] = useState<string>(
    () => catalog?.agents.find(agent => agent.readiness === 'ready')?.id ?? '',
  );
  const [taskId, setTaskId] = useState<string>(presetTaskId);
  const [name, setName] = useState('');
  const [model, setModel] = useState<string>('');
  const [thinking, setThinking] = useState('');

  // The catalog may arrive after the page opened: pick the first ready Agent
  // and repository then, without overriding a choice the user already made.
  useEffect(() => {
    if (!agentId) {
      const ready = catalog?.agents.find(agent => agent.readiness === 'ready');
      if (ready) setAgentId(ready.id);
    }
    if (!workspaceId && catalog?.workspaces[0]) setWorkspaceId(catalog.workspaces[0].id);
  }, [catalog, agentId, workspaceId]);

  // Only a Host without the directory needs a Task (it cannot start a chat
  // outside one); everywhere else a chat belongs to no Task.
  const needsTask = state.directory?.supported !== true;
  const online = mutationsEnabled(state.connection);
  const creating = Object.values(state.mutations).some(
    (m) => m.phase === 'pending' && m.label === 'session.create',
  );
  const createError = Object.values(state.mutations).find(
    (m) => m.phase === 'failed' && m.label === 'session.create',
  );
  const selectedAgent = catalog?.agents.find((a) => a.id === agentId) ?? null;
  const selectedTask = catalog?.tasks.find((task) => task.id === taskId) ?? null;
  const defaultModel = selectedAgent?.defaults?.model ?? '';
  const selectedModel = selectedAgent?.models?.find(item => item.id === (model || defaultModel))
    ?? selectedAgent?.models?.find(item => item.is_default);
  const efforts = selectedModel?.supported_thinking ?? [];
  const canSubmit =
    online &&
    !creating &&
    !state.catalogInvalidated &&
    workspaceId !== '' &&
    (!needsTask || selectedTask !== null) &&
    selectedAgent !== null &&
    selectedAgent.readiness === 'ready';

  const sessionCap = state.capabilities['session.create'];
  const capDenied = sessionCap && sessionCap.state !== 'supported' && sessionCap.state !== 'offline';

  const agents = useMemo(() => catalog?.agents ?? [], [catalog]);

  return (
    <div className="main-scroll">
      <div className="rw-form" data-testid="new-chat-form">
        {state.catalogInvalidated && (
          <div className="session-banner rw-warn" role="status">
            <Icon name="warning" size={13} />
            <span>{t('newchat.catalogInvalidated')}</span>
            <span className="session-banner-spacer" />
            <button type="button" className="btn xs secondary" onClick={() => actions.refreshCatalog()}>
              {t('newchat.catalogRefresh')}
            </button>
          </div>
        )}
        {!online && (
          <div className="session-banner rw-warn" role="status">
            <Icon name="warning" size={13} />
            <span>{t('newchat.hostOffline')}</span>
          </div>
        )}
        {capDenied && (
          <div className="session-banner rw-danger" role="status">
            <Icon name="warning" size={13} />
            <span>{sessionCap.state}</span>
          </div>
        )}

        <div className="rw-form-row">
          <span className="rw-form-label">
            {t('newchat.agent')}
          </span>
          <div className="segm sm" role="radiogroup" aria-label={t('newchat.agent')}>
            {agents.map((agent) => (
              <button
                key={agent.id}
                type="button"
                role="radio"
                aria-checked={agentId === agent.id}
                className={`segm-item${agentId === agent.id ? ' active' : ''}`}
                disabled={agent.readiness !== 'ready'}
                title={agent.readiness !== 'ready' ? t('newchat.agentUnavailable') : agent.name}
                onClick={() => {
                  setAgentId(agent.id);
                  setModel('');
                  setThinking('');
                }}
              >
                <ProxyLogo proxy={agent.proxy} name={agent.name} size={14} />
                {agent.name}
              </button>
            ))}
          </div>
          {selectedAgent && selectedAgent.readiness !== 'ready' && (
            <span className="rw-form-note">{t('newchat.agentUnavailable')}</span>
          )}
        </div>

        <div className="rw-form-row">
          <span className="rw-form-label">
            {t('newchat.workspace')}
          </span>
          <select
            className="rw-select"
            aria-label={t('newchat.workspace')}
            value={workspaceId}
            onChange={(event) => setWorkspaceId(event.target.value)}
          >
            <option value="">—</option>
            {(catalog?.workspaces ?? []).map((ws) => (
              <option key={ws.id} value={ws.id}>{ws.name}</option>
            ))}
          </select>
        </div>

        {needsTask && (
          <div className="rw-form-row">
            <span className="rw-form-label">{t('newchat.task')}</span>
            <select
              className="rw-select"
              aria-label={t('newchat.task')}
              value={taskId}
              onChange={(event) => setTaskId(event.target.value)}
            >
              <option value="">—</option>
              {(catalog?.tasks ?? []).map((task) => (
                <option key={task.id} value={task.id}>{task.name}</option>
              ))}
            </select>
          </div>
        )}

        <div className="rw-form-row">
          <span className="rw-form-label">
            {t('newchat.name')} <span className="opt">{t('newchat.optional')}</span>
          </span>
          <input
            className="rw-input"
            aria-label={t('newchat.name')}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </div>

        <div className="rw-form-row">
          <span className="rw-form-label">
            {t('newchat.model')} <span className="opt">{t('newchat.optional')}</span>
          </span>
          <select
            className="rw-select"
            aria-label={t('newchat.model')}
            value={model}
            onChange={(event) => { setModel(event.target.value); setThinking(''); }}
          >
            <option value="">{t('newchat.modelDefault', { model: defaultModel || '—' })}</option>
            {selectedAgent?.models?.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </div>

        {efforts.length > 0 && <div className="rw-form-row">
          <span className="rw-form-label">{t('chat.sheet.effort')}</span>
          <select className="rw-select" aria-label={t('chat.sheet.effort')} value={thinking}
            onChange={event => setThinking(event.target.value)}>
            <option value="">{selectedAgent?.defaults?.thinking ?? 'Default'}</option>
            {efforts.map(value => <option key={value} value={value}>{value}</option>)}
          </select>
        </div>}

        {createError && (
          <div className="session-banner rw-danger" role="alert">
            <Icon name="warning" size={13} />
            <span>{t('newchat.failed', { message: createError.errorMessage ?? createError.errorCode ?? '' })}</span>
          </div>
        )}

        <div className="rw-form-actions">
          <button type="button" className="btn sm ghost" onClick={() => actions.backToChat()}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn sm primary"
            disabled={!canSubmit}
            onClick={() =>
              actions.createSession({
                workspaceId,
                agentId,
                taskId: needsTask ? taskId : '',
                name: name.trim() === '' ? undefined : name.trim(),
                model: model.trim() === '' ? undefined : model.trim(),
                thinking: thinking || undefined,
              })
            }
          >
            {creating ? t('newchat.creating') : t('newchat.create')}
          </button>
        </div>
      </div>
    </div>
  );
}
