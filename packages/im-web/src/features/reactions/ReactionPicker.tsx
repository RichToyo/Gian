import { useState } from 'react';
import type { Reaction } from '../../api/contract';
import { api, isMock } from '../../api/http';

export const PICKER_EMOJI = ['👍', '❤️', '😂', '🎉', '👀', '✅', '🙏'] as const;

export function Reactions({ conversationId, messageId, reactions, onChange }: { conversationId: string; messageId: string; reactions: Reaction[]; onChange: (reactions: Reaction[]) => void }) {
  const [open, setOpen] = useState(false);
  const toggle = async (emoji: string) => {
    const current = reactions.find(item => item.emoji === emoji);
    const on = !current?.mine;
    const next = on
      ? current ? reactions.map(item => item.emoji === emoji ? { ...item, mine: true, count: item.count + 1 } : item) : [...reactions, { emoji, count: 1, mine: true, member_ids: [] }]
      : reactions.map(item => item.emoji === emoji ? { ...item, mine: false, count: Math.max(0, item.count - 1) } : item).filter(item => item.count);
    onChange(next); setOpen(false);
    try {
      if (!isMock) { const result = await api<{ reactions: Reaction[] }>(`/conversations/${conversationId}/messages/${messageId}/reactions`, { method: 'PUT', body: JSON.stringify({ emoji, on }) }); onChange(result.reactions); }
    } catch { onChange(reactions); }
  };
  return <div className="reactions">{reactions.map(reaction => <button key={reaction.emoji} aria-pressed={reaction.mine} onClick={() => void toggle(reaction.emoji)}>{reaction.emoji} {reaction.count}</button>)}<button aria-label="Add reaction" onClick={() => setOpen(!open)}>+</button>{open && <div className="reaction-picker">{PICKER_EMOJI.map(emoji => <button key={emoji} aria-pressed={reactions.some(item => item.emoji === emoji && item.mine)} onClick={() => void toggle(emoji)}>{emoji}</button>)}</div>}</div>;
}
