// t077-md: Remote Channels (ui/channels.tsx) and Threads (ui/threads.tsx)
// rendered message text as plain pre-wrap text. They now render it with the
// Remote session view's renderer — @gian/chat-ui MarkdownText (react-markdown,
// no raw HTML, the transcript link policy) inside the session's `msg-text md`
// classes. The data flow is unchanged: the same channel/thread reads.
import { readFileSync } from 'node:fs';
import { screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FIXTURE_SCENARIOS } from '../src/scenarios.js';
import { fixtureUuid } from '../src/controller/channel-fixture.js';
import { renderApp } from './render-app.js';

const MARKDOWN = [
  '# Title',
  'Some **bold** and `code` with a [web link](https://example.com).',
  '- one\n  - nested',
  '```ts\nconst a = 1;\n```',
  '<script>window.__pwned = 1</script><img src="x" onerror="window.__pwned = 1"> [bad](javascript:alert(1))',
].join('\n\n');

// The channel/thread reads serve the shared scene: give every post/reply the Markdown above.
vi.mock('@gian/shared/bot-channel-fixtures', async importOriginal => {
  const mod = await importOriginal<typeof import('@gian/shared/bot-channel-fixtures')>();
  const swap = <T,>(value: T): T => {
    if (Array.isArray(value)) return value.map(swap) as T;
    if (!value || typeof value !== 'object') return value;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = swap(item);
    const kind = (value as { kind?: string }).kind;
    if ((kind === 'post' || kind === 'reply') && typeof out.text === 'string') out.text = MARKDOWN;
    return out as T;
  };
  return { ...mod, conversationScene: () => swap(mod.conversationScene()) };
});

function expectSessionMarkdown(body: Element) {
  expect(body).toHaveClass('rw-tp-text', 'msg-text', 'md');
  expect(within(body as HTMLElement).getByRole('heading', { level: 1, name: 'Title' })).toBeInTheDocument();
  for (const tag of ['strong', 'p code', 'ul ul', 'pre code']) expect(body.querySelector(tag), tag).not.toBeNull();
  const web = within(body as HTMLElement).getByRole('link', { name: /web link/ });
  expect(web).toHaveAttribute('href', 'https://example.com');
  expect(web).toHaveAttribute('target', '_blank');
  // Sanitized as in the session: no raw HTML elements, no javascript: href.
  expect(body.querySelector('script, img')).toBeNull();
  expect([...body.querySelectorAll('a')].some(a => (a.getAttribute('href') ?? '').toLowerCase().startsWith('javascript:'))).toBe(false);
  expect((window as { __pwned?: number }).__pwned).toBeUndefined();
}

describe('Remote Channels and Threads render Markdown like the session view', () => {
  it('a channel timeline message', async () => {
    renderApp({ scenario: FIXTURE_SCENARIOS['channel']!, viewport: 'wide' });
    const message = await screen.findByTestId(`rw-cv-${fixtureUuid('question')}`);
    const body = await within(message).findByRole('heading', { level: 1, name: 'Title' }).then(h => h.closest('.rw-tp-text')!);
    expectSessionMarkdown(body);
  });

  it('every message in an open thread', async () => {
    renderApp({ scenario: FIXTURE_SCENARIOS['channel-thread']!, viewport: 'wide' });
    const pane = await screen.findByTestId('rw-thread-pane');
    await within(pane).findAllByRole('heading', { level: 1, name: 'Title' });
    const bodies = [...pane.querySelectorAll('.rw-tp-text')];
    expect(bodies.length).toBeGreaterThan(1);
    for (const body of bodies) expectSessionMarkdown(body);
  });
});

describe('Channels/Threads Markdown CSS guard', () => {
  it('.rw-tp-text sets no font or white-space (pre-wrap would turn Markdown block breaks into blank lines)', () => {
    const css = readFileSync('src/styles/remote-web.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, selector]) => /\.rw-tp-text\b/.test(selector!));
    expect(rules.map(([, selector]) => selector!.trim())).toEqual(['.rw-tp-text']);
    expect(rules[0]![2]).not.toMatch(/(^|;|\s)(font[\w-]*|line-height|white-space)\s*:/);
  });
});
