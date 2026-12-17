import { useCallback } from 'react';
import type { AnswerAskRequest, Ask, AskResponse } from '../../api/contract';
import { api } from '../../api/http';

export async function answerAskRequest(askId: string, request: AnswerAskRequest): Promise<Ask> {
  const response = await api<AskResponse>(`/asks/${encodeURIComponent(askId)}/answer`, {
    method: 'POST',
    body: JSON.stringify(request),
  });
  return response.ask;
}

export function useAnswerAsk(askId: string): (request: AnswerAskRequest) => Promise<void> {
  return useCallback(async (request: AnswerAskRequest) => {
    await answerAskRequest(askId, request);
  }, [askId]);
}
