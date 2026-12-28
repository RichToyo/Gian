/**
 * What can be done with a message of an agent's conversation, worked out once
 * (`actsOf`) and shown in three places: the bar over the row the pointer is
 * in, the right-click menu, and always there under the last answer.
 *
 * To have the bar only under the last answer again (question 72), leave
 * `renderActs` out of transcript/Transcript.tsx for the place 'bar'.
 */
import { useEffect, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { Check } from 'lucide-react';
import { transcriptItemIdentity, type RenderRowActs, type RowTarget } from '@gian/chat-ui';
import { useT } from '../i18n/index.js';
import { useForkTurn } from '../components/ForkControls.js';
import type { ActionControlState } from '../components/action-gating.js';
import { languageName } from '../translation/TranslationControls.js';
import type { TranslationController } from '../translation/use-translation.js';
import { IconButton, useContextMenu } from '../ui/index.js';
import { messageActs, messageMenuEntries, type MessageAct } from '../views/transcript-menu.js';
import type { MsgItem } from '../types.js';
import { readSelection, type TranscriptSelectionActionsConfig, type VisibleSelection } from './TranscriptSelectionActions.js';

/** What a translation of a message is kept under. An answer's is its turn, by
 *  which the Host files the ones it makes on its own. */
export function translationKey(item: MsgItem, answer: boolean): string {
  return answer ? `turn:${item.turn}` : `msg:${transcriptItemIdentity(item)}`;
}

function copy(text: string): Promise<boolean> | false {
  try { return navigator.clipboard?.writeText(text).then(() => true, () => false) ?? false; } catch { return false; }
}

function ActButton({ act, size, testId }: { act: MessageAct; size: 'tool' | 'md'; testId: string }) {
  const [said, setSaid] = useState(false);
  const timer = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const Icon = said ? Check : act.icon;
  return (
    <IconButton size={size} icon={<Icon aria-hidden />} label={said ? act.done! : act.label} {...(act.hint ? { hint: act.hint } : {})}
                disabled={act.busy} aria-expanded={act.on} data-testid={testId}
                onClick={async () => {
                  const result = await act.run();
                  if (!act.done || result === false) return;
                  setSaid(true);
                  window.clearTimeout(timer.current);
                  timer.current = window.setTimeout(() => setSaid(false), 1_200);
                }} />
  );
}

export function useMessageActs({ forkAtTurn, selectionActions, translation, translatePicked }: {
  forkAtTurn: { sourceSessionId: string; state: ActionControlState } | null;
  selectionActions: TranscriptSelectionActionsConfig | undefined;
  translation: TranslationController | undefined;
  /** Translates picked words where they stand (TranscriptSelectionActions). */
  translatePicked: RefObject<((selection: VisibleSelection) => void) | null>;
}): { render: RenderRowActs; onRowMenu: (event: MouseEvent, target: RowTarget, row: HTMLElement) => void } {
  const t = useT();
  const openMenu = useContextMenu();
  const forkTurn = useForkTurn(forkAtTurn?.sourceSessionId ?? null);

  const actsOf = ({ item, turn, turnEnd, answer }: RowTarget, picked: VisibleSelection | null = null): MessageAct[] => {
    // Both ids of the turn's end go back as the Host sent them (§10.6): never
    // from what is shown, never from the turn beside it.
    const boundary = turnEnd?.turn_id && turnEnd.source_turn_id ? { turnId: turnEnd.turn_id, sourceTurnId: turnEnd.source_turn_id } : null;
    const text = item ? picked?.text ?? item.text : null;
    const selection = item && {
      text: text!, sourceId: transcriptItemIdentity(item), sourceKind: item.kind, turn,
    };
    const key = item ? translationKey(item, answer) : '';
    return messageActs({
      text,
      onCopy: copy,
      onQuote: selection && selectionActions?.addToChat.enabled ? () => selectionActions.addToChat.run(selection) : null,
      fork: forkAtTurn && forkTurn ? {
        enabled: forkAtTurn.state.enabled && boundary !== null,
        ...(!forkAtTurn.state.enabled ? { reason: forkAtTurn.state.reason ?? t('fork.unavailable') }
          : boundary === null ? { reason: t('messageMenu.forkUnavailable') } : {}),
        busy: forkTurn.forking,
        run: () => { if (boundary) forkTurn.fork(boundary); },
      } : null,
      translate: item && translation ? {
        enabled: translation.ready,
        label: t('translation.to').replace('{language}', languageName(translation.state.preferences.reading_language)),
        // Only the picked words, in a note beside them.
        ...(picked && selectionActions?.translate ? { on: false, run: () => { translatePicked.current?.(picked); } }
          : { on: translation.isReadExpanded(key), run: () => translation.toggleRead(item.text, key) }),
      } : null,
      sideChat: selection && selectionActions ? {
        ...selectionActions.askInSideChat,
        run: () => selectionActions.askInSideChat.run(selection),
      } : null,
    }, t);
  };

  return {
    render: (target, place) => {
      const acts = actsOf(target).filter(act => !act.off);
      if (acts.length === 0) return null;
      return acts.map(act => (
        <ActButton key={act.id} act={act} size={place === 'bar' ? 'tool' : 'md'}
                   testId={act.id === 'fork' ? `fork-turn-${target.turn}` : `act-${act.id}-${target.id}`} />
      ));
    },
    // A Worker's line has a menu of its own, and the page opens that.
    onRowMenu: (event, target, row) => {
      if ((event.target as Element).closest('[data-target-session]')) return;
      const picked = readSelection(row);
      openMenu(event, () => messageMenuEntries(actsOf(target, picked)), row);
    },
  };
}
