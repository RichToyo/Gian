import { useEffect, useState } from 'react';
import { groupOperationResults } from '@gian/shared';
import type { groupOperationSchemas } from '@gian/shared';

type Request = ReturnType<typeof groupOperationSchemas.readHints.parse>;
type Load = (request: Request, signal: AbortSignal) => Promise<unknown>;
type Snapshot = { key: string; page: ReturnType<typeof groupOperationResults.readHints.parse> };

// A disabled, revoked or replaced page immediately loses its chips, including
// during the render before effect cleanup. The caller supplies the visible page only.
export function useGroupHints(
  scope: { channelId: string; epoch: string; rootId: string | null; revision: number } | null,
  visibleMessageIds: readonly string[],
  load: Load,
) {
  const key =
    scope && visibleMessageIds.length
      ? JSON.stringify([scope.channelId, scope.epoch, scope.rootId, scope.revision, visibleMessageIds])
      : null;
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [failure, setFailure] = useState<{ key: string; error: unknown } | null>(null);
  useEffect(() => {
    if (!key) {
      setSnapshot(null);
      setFailure(null);
      return;
    }
    const controller = new AbortController();
    const [channelId, epoch, rootId, revision, messageIds] = JSON.parse(key) as [
      string,
      string,
      string | null,
      number,
      string[],
    ];
    void (async () => {
      try {
        const page = groupOperationResults.readHints.parse(
          await load({ channelId, epoch, rootId, messageIds }, controller.signal),
        );
        if (controller.signal.aborted) return;
        if (
          page.channelId !== channelId ||
          page.epoch !== epoch ||
          page.rootId !== rootId ||
          page.revision < revision ||
          !page.hints.every((h) => messageIds.includes(h.messageId))
        )
          throw new Error('Hint page changed');
        setSnapshot({ key, page });
        setFailure(null);
      } catch (error) {
        if (!controller.signal.aborted) {
          setSnapshot(null);
          setFailure({ key, error });
        }
      }
    })();
    return () => controller.abort();
  }, [key, load]);
  return {
    hints: snapshot && snapshot.key === key ? snapshot.page.hints : [],
    error: failure && failure.key === key ? failure.error : null,
  };
}
