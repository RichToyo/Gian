import type { ReactNode } from 'react';
import { CopyPath } from '../editor/PreviewActions.js';
import { useT } from '../i18n/index.js';
import { FilePath, ToolRow } from './DocParts.js';
import type { TerminalLaunchProfile } from './sheet-model.js';

/** A terminal under its row of tools: the folder it began in, and its shell when it isn't the usual one. */
export function TerminalTab({ profile, children }: { profile?: TerminalLaunchProfile; children: ReactNode }) {
  const t = useT();
  const folder = profile?.cwd?.replace(/(?<=.)\/+$/, '');
  return (
    <>
      <ToolRow>
        <FilePath path={folder ?? t('settings.terminal.startDirectory.home')} />
        {profile?.shell && <span className="tool-note">{profile.shell.split('/').pop()}</span>}
        <span className="tool-gap" />
        <CopyPath path={folder ?? null} />
      </ToolRow>
      <div className="sheet-term">{children}</div>
    </>
  );
}
