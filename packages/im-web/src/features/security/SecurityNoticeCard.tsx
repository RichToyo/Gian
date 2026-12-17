import { ShieldCheck } from 'lucide-react';
import type { Message } from '../../api/contract';
import { MarkdownText } from '../../components/markdown/MarkdownText';

export function SecurityNoticeCard({ message }: { message: Message }) {
  if (message.kind !== 'security_notice') return <MarkdownText>{message.body}</MarkdownText>;
  return <article className="security-card"><ShieldCheck size={22} /><div><header>New activity <span>SYSTEM</span></header><MarkdownText>{message.body}</MarkdownText><p>If this was you, no action is needed.</p></div></article>;
}
