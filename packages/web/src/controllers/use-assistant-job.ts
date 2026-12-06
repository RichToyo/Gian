import { useEffect, useState } from 'react';
import { loadPaJob, loadPaJobs, type PaJobDetail } from '../assistants/pa-client.js';

/** How often an open assistant job is re-read while its chat is on screen. */
export const ASSISTANT_JOB_POLL_MS = 4_000;

/**
 * The assistant job whose conversation is `sessionId`, with its Workers and
 * follow-ups, or null for an ordinary chat. An open job is re-read while the
 * chat stays on screen; a finished one is read once.
 */
export function useAssistantJob(sessionId: string | null): PaJobDetail | null {
  const [detail, setDetail] = useState<PaJobDetail | null>(null);

  useEffect(() => {
    setDetail(null);
    if (!sessionId) return;
    const controller = new AbortController();
    let timer: number | undefined;
    let jobId: string | null = null;

    const read = async () => {
      try {
        if (!jobId) {
          const jobs = await loadPaJobs(controller.signal);
          jobId = jobs.find(job => job.sessionId === sessionId)?.id ?? null;
          if (!jobId) return;
        }
        const next = await loadPaJob(jobId, controller.signal);
        if (controller.signal.aborted) return;
        setDetail(next);
        if (next.job.status !== 'done' && next.job.status !== 'cancelled') {
          timer = window.setTimeout(() => { void read(); }, ASSISTANT_JOB_POLL_MS);
        }
      } catch {
        // No assistants on this Host, or a transient failure: the chat
        // simply shows no Workers. An open job retries on the next tick.
        if (jobId && !controller.signal.aborted) {
          timer = window.setTimeout(() => { void read(); }, ASSISTANT_JOB_POLL_MS);
        }
      }
    };
    void read();
    return () => {
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [sessionId]);

  return detail;
}
