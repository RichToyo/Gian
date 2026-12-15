/**
 * Links in local IM rows (M1.12, M9.3; integration of lane B's S03 rows with
 * lane C's S13 route). They take the same route as a Session transcript:
 * paths open in Panel 2 › Preview (a single click is an ephemeral tab), and
 * web URLs open in Browser, or a new window when there is no Browser. A
 * relative path whose sender workspace the Host doesn't report yet (M1.H3)
 * stays unresolved and says so; nothing is guessed. With no route (Remote
 * Web, unit tests without the App) nothing is mounted and chat-ui's own
 * defaults apply.
 */
import { useMemo, type ReactNode } from 'react';
import { LinkBehaviorContext, type LinkBehavior } from '@gian/chat-ui';
import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { openImLink, usePreviewRoute } from '../panels8/preview-routing.js';

export function ImLinkScope({ senderRoot = null, children }: { senderRoot?: string | null; children: ReactNode }) {
  const route = usePreviewRoute();
  const t = useT();
  const behavior = useMemo<LinkBehavior | null>(() => route ? {
    openWebUrl: url => { openImLink(route, url); },
    openFile: (path, line) => route.openPath(path, { line: line ?? null }),
    openRelative: href => {
      const result = openImLink(route, href, { senderRoot });
      if (result.kind === 'unresolved') toast({ kind: 'info', message: t('im.link.unresolved').replace('{path}', result.path) });
    },
  } : null, [route, senderRoot, t]);
  return behavior ? <LinkBehaviorContext.Provider value={behavior}>{children}</LinkBehaviorContext.Provider> : <>{children}</>;
}
