const prefix = 'im.draft.';
export const draftKey = (userId: string, conversationId: string, rootId?: string) => `${prefix}${userId}:${conversationId}${rootId ? `:${rootId}` : ''}`;
export const readDraft = (key: string) => localStorage.getItem(key) ?? '';
export function writeDraft(key: string, value: string) {
  if (value) localStorage.setItem(key, value);
  else localStorage.removeItem(key);
}
export function clearUserDrafts(userId: string) {
  for (let index = localStorage.length - 1; index >= 0; index--) {
    const key = localStorage.key(index);
    if (key?.startsWith(`${prefix}${userId}:`)) localStorage.removeItem(key);
  }
}
