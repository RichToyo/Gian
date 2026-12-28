/** The lists of the menu that opens while you type (v0.8.5) in a session: files and commands. Those of a conversation: im-composer/members-source.tsx (people and bots) and im-composer/emoji.tsx. */
import { useMemo, useRef } from 'react';
import { File as FileIcon, Slash } from 'lucide-react';
import type { SlashCommand } from '@gian/shared';
import { useT } from '../../i18n/index.js';
import { flatFiltered, slashFilterGrouped, type ComposerFileOption } from './capabilities.js';
import type { SuggestItem, SuggestSource } from './suggest.js';

export interface ComposerFileReference { id: string; path: string; name: string }

/** A long path keeps its beginning and its end. */
function shortFolder(relPath: string, most = 48): string | undefined {
  const folder = relPath.slice(0, Math.max(0, relPath.lastIndexOf('/')));
  if (folder.length <= most) return folder || undefined;
  return `${folder.slice(0, Math.ceil((most - 1) / 2))}…${folder.slice(folder.length - Math.floor((most - 1) / 2))}`;
}

interface FileItem extends SuggestItem { file: ComposerFileOption }

/** `@` in a session: a file of the working tree becomes a chip. Without `find` there is none. */
export function useFileSource(find: ((query: string) => Promise<ComposerFileOption[]>) | undefined, onPicked: ((file: ComposerFileReference) => void) | undefined): SuggestSource | null {
  const t = useT();
  const latest = useRef({ find, onPicked });
  latest.current = { find, onPicked };
  const on = Boolean(find && onPicked);
  return useMemo<SuggestSource<FileItem> | null>(() => (on ? {
    id: 'files',
    label: t('composer.suggest.files'),
    loading: t('composer.fileMention.loading'),
    empty: t('composer.fileMention.empty'),
    match: before => {
      const found = /(?:^|[\s(])@([^\s@…]{0,100})$/.exec(before);
      return found && { query: found[1]!, length: found[1]!.length + 1 };
    },
    items: async query => ((await latest.current.find?.(query)) ?? []).map(file => ({
      key: file.path, title: file.name, detail: shortFolder(file.relPath), tip: file.relPath.includes('/') ? file.relPath : undefined,
      picture: <FileIcon />, group: t('composer.suggest.files'), file,
    })),
    pick: ({ file }, { afterwards }) => {
      const id = crypto.randomUUID();
      afterwards(() => latest.current.onPicked?.({ id, path: file.path, name: file.name }));
      return { id, referenceType: 'context', label: file.name, kind: 'file' };
    },
  } : null), [on, t]) as SuggestSource | null;
}

interface CommandItem extends SuggestItem { command: SlashCommand }

/** `/` as the first letter: the agent's commands, by where they come from.
 *  `atOnce`: those that start when you pick them, instead of going into the box. */
export function useCommandSource(commands: readonly SlashCommand[] | null, loading: boolean, atOnce: { is: (command: SlashCommand) => boolean; start: (command: SlashCommand) => void }): SuggestSource | null {
  const t = useT();
  const latest = useRef(atOnce);
  latest.current = atOnce;
  return useMemo<SuggestSource<CommandItem> | null>(() => {
    if (!commands) return null;
    const find = (typed: string) => flatFiltered(slashFilterGrouped([...commands], typed));
    return {
      id: 'commands',
      label: t('composer.suggest.commands'),
      loading: t('composer.slash.loading'),
      empty: t('composer.slash.empty'),
      eager: true,
      // Only while the box holds nothing else, and a word that is no command closes it.
      match: (before, whole) => (before.startsWith('/') && before === whole && (whole === '/' || find(whole).length > 0) ? { query: whole === '/' ? '' : whole, length: whole.length } : null),
      items: query => {
        const found = find(query || '/');
        // Nothing yet, more to come: the commands arrive with a new source.
        if (loading && found.length === 0) return new Promise(() => undefined);
        return found.map(command => ({
          key: `${command.source}:${command.name}`, title: command.name, group: t(`composer.slash.source.${command.source}`), picture: <Slash />, command,
          detail: command.disabled ? `${command.description} · ${t('composer.slash.disabled')}` : command.description, disabled: command.disabled === true, tip: command.filePath,
        }));
      },
      pick: ({ command }, { afterwards }) => {
        // What starts at once leaves nothing in the box; its words are gone before it starts.
        if (!latest.current.is(command)) return command.name;
        afterwards(() => latest.current.start(command));
        return null;
      },
    };
  }, [commands, loading, t]) as SuggestSource | null;
}

/** The sources there are, as one list that only changes when one of them does. */
export function useSources(...sources: ReadonlyArray<SuggestSource | null>): readonly SuggestSource[] {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => sources.filter((source): source is SuggestSource => source !== null), sources);
}
