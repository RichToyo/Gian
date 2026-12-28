/**
 * What the Go Host answers, for the stand-ins of these tests: the shapes of
 * packages/host-go, written down once. A reply is often the thing itself
 * without a name around it, a moment is a date in words, and what is empty is
 * left out. A stand-in that answers otherwise hides a page that can't read
 * the Host.
 */

/** `POST /api/pa/bots/{id}/asks/{askId}/answer` (internal/pa/http.go `handleAnswerAsk`): the question itself. */
export function answeredAsk(ask: { id: string; botId: string; question: string; options?: string[] }, answer: string) {
  return { ...ask, status: 'answered', answer, createdAt: '2026-12-26T20:01:00.000Z', answeredAt: '2026-12-26T20:05:00.000Z' };
}
