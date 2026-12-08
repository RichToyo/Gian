/**
 * The flat view's "Worked for…" fold under a bot message in the channel or
 * a thread (0.7.3): the same chat-ui component and styling, collapsed by
 * default, on the row of the turn's final message only.
 */
import { useEffect } from 'react';
import { TurnWorkBlock } from '@gian/chat-ui';
import type { TranscriptSource } from '@gian/shared/bot-channel';
import { useChannelEnv } from './channel-context.js';

export function TurnActivityFold({ source, result = false }: {
  source: TranscriptSource;
  /** A job's result row: the closing turn's history when no message row
   *  of that turn carries it. */
  result?: boolean;
}) {
  const { activity } = useChannelEnv();
  useEffect(() => { activity.request(source); }, [activity, source.turn, source.turnId]); // eslint-disable-line react-hooks/exhaustive-deps
  const fold = activity.fold(source);
  if (!fold?.block) return null;
  const anchored = fold.anchorId === source.messageId || (result && fold.anchorId === null);
  if (!anchored) return null;
  return (
    <div className="bc-work" data-testid={`turn-activity-${source.turn}`}>
      <TurnWorkBlock block={fold.block} />
    </div>
  );
}
