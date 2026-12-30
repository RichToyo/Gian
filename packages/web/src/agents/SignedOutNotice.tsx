import { useState } from 'react';
import type { UserAgentStatus } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { Alert, Button } from '../ui/index.js';

/** What to say instead of what a failure says itself: a sentence, one way on,
 *  and behind a button the failure's own words. */
function Notice({ title, body, go, onGo, details, inChat = false, testId }: {
  title: string;
  body: string;
  go: string;
  onGo?: (() => void) | undefined;
  details: readonly string[];
  /** In the frame of a question, among the messages. */
  inChat?: boolean;
  testId: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const buttons = (
    <>
      {onGo && <Button size="sm" variant="primary" onClick={onGo}>{go}</Button>}
      {details.length > 0 && <Button size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>{t(open ? 'signedOut.hide' : 'signedOut.show')}</Button>}
    </>
  );
  const words = open && details.map(line => <div key={line} className="cv-ask-why" data-testid="signed-out-details">{line}</div>);
  return inChat ? (
    <div className="cv-decision" role="alert" data-testid={testId}>
      <p className="cv-decision-k">{title}</p>
      <div className="cv-ask-why">{body}</div>
      <div className="cv-decision-opts">{buttons}</div>
      {words}
    </div>
  ) : (
    <Alert tone="warning" role="alert" title={title} action={buttons} data-testid={testId}>
      {body}
      {words}
    </Alert>
  );
}

/** Something failed because nobody is signed in to its Agent. */
export function SignedOutNotice({ name, ...rest }: {
  /** The Agent's own name. */
  name: string;
  details: readonly string[];
  /** To where this Agent says how to sign in to it. */
  onGo?: (() => void) | undefined;
  inChat?: boolean;
}) {
  const t = useT();
  return <Notice title={t('signedOut.title').replace('{name}', name)} body={t('signedOut.body')} go={t('signedOut.go')} testId="signed-out-notice" {...rest} />;
}

/** In a session that was opened while nobody was signed in: it stays without a
 *  model, so its message goes into a new one. */
export function BeganSignedOutNotice(props: { details: readonly string[]; onGo: () => void }) {
  const t = useT();
  return <Notice inChat title={t('signedOut.began.title')} body={t('signedOut.began.body')} go={t('signedOut.began.go')} testId="began-signed-out" {...props} />;
}

/** On the page of an Agent nobody is signed in to: its login itself where Gian
 *  can open it, else the way to the part that says how. */
export function SignedOutAgentAlert({ agent, onLogin, onGo }: { agent: UserAgentStatus; onLogin?: (() => void) | undefined; onGo: () => void }) {
  const t = useT();
  return (
    <Alert small tone="warning" data-testid="agent-signed-out" action={(
      <Button size="sm" onClick={onLogin ?? onGo}>{t(onLogin ? 'gettingStarted.agents.signIn' : 'signedOut.go')}</Button>
    )}>
      {t('signedOut.title').replace('{name}', agent.name)}
    </Alert>
  );
}
