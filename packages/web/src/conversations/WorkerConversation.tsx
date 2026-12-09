/**
 * A Worker's conversation, opened from its sidebar row or a task's Open
 * (amendment 4): internal and read-only — no composer, no reactions — with
 * a way back to its task and the thread the work started in. The body is
 * the Worker's authorized transcript (the app passes its existing
 * transcript view; fixtures pass the task's activity lines).
 */
import type { ReactNode } from 'react';
import { ArrowLeft, Lock } from 'lucide-react';
import { useT } from '../i18n/index.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

export function WorkerConversation({ title, botName, agent, state, onOpenTask, onOpenOrigin, children }: {
  title: string;
  botName: string;
  agent: ReactNode;
  state: string;
  onOpenTask?: () => void;
  onOpenOrigin?: () => void;
  children: ReactNode;
}) {
  const t = useT();
  return (
    <section className="cv-worker-view" aria-label={fill(t('conversations.worker.label'), { title })} data-testid="worker-conversation">
      <header className="cv-worker-hd">
        {agent}
        <span className="cv-worker-title"><b>{title}</b><span>{fill(t('conversations.worker.by'), { bot: botName })} · {t(`channel.worker.${state}`)}</span></span>
      </header>
      <p className="cv-worker-note" role="note"><Lock aria-hidden />{fill(t('conversations.worker.note'), { bot: botName })}</p>
      <div className="cv-worker-links">
        {onOpenTask && <button type="button" onClick={onOpenTask}><ArrowLeft aria-hidden />{t('conversations.worker.toTask')}</button>}
        {onOpenOrigin && <button type="button" onClick={onOpenOrigin}>{t('conversations.worker.toOrigin')}</button>}
      </div>
      <div className="cv-worker-body">{children}</div>
      <footer className="cv-worker-foot" data-testid="worker-readonly">{t('conversations.worker.readOnly')}</footer>
    </section>
  );
}
