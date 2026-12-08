/**
 * Screenshot harness for the bot channel (dev only, `harness/im-channel.html`;
 * never imported by the app). It renders Panel 2 of a channel bot with the
 * real header, status pill, Status panel, channel, thread pane and job cards
 * over the shared contract fixtures, so the mockup scenes can be shot side
 * by side. URL: `?scene=channel|thread|msgthread|ownthread|needs|done|background
 * &theme=warm|dark|light&width=wide|narrow&hover=<entryId>`.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { PaBotActivityView, PaTaskSummary, Session } from '@gian/shared';
import { channelScene, completedChannelScene, needsYouScene } from '@gian/shared/bot-channel-fixtures';
import type { JobCard } from '@gian/shared/bot-channel';
import { ImageZoomContext } from '@gian/chat-ui';
import { ChatHead } from '../../../components/ChatHead.js';
import { ChatStatus } from '../../../components/ChatStatus.js';
import { StatusPanel } from '../../../components/StatusPanel.js';
import { ImageLightbox, type ZoomImage } from '../../../components/ImageLightbox.js';
import { BOT_CHANNEL_PANE_WIDTH, useStatusPanel, setStatusPanelOpen } from '../../../presentation/status-panel.js';
import type { BotDetail, BotView } from '../../bots-client.js';
import { ChannelContext } from '../channel-context.js';
import { fixtureChannelAdapter, type FixtureScene } from '../fixture-adapter.js';
import { useBotChannel } from '../use-bot-channel.js';
import { BotChannel } from '../BotChannel.js';
import { BotThreadPane } from '../BotThreadPane.js';
import { BotBackgroundSection } from '../BotBackground.js';
import '../../../styles/bot-channel.css';

const params = new URLSearchParams(window.location.search);
const scene = params.get('scene') ?? 'channel';
const now = Number(params.get('now') ?? Date.UTC(2026, 11, 8, 9, 40));

const bot: BotView = {
  id: 'release-captain', name: 'Release captain', instructions: '', agentId: 'agent-codex', modelId: 'gpt-5.5', effort: 'high',
  createdAt: 0, sessionId: 'session-release', workspaceId: null, taskId: null, conversationError: null, homeWorkspaceId: null,
  pausedAt: null, deletedAt: null, activity: scene === 'done' ? 'needs_you' : 'working', unseenMessages: 0, activeWorkers: 1,
  openAsks: 2, openWorkItems: 2, icon: 'rocket', color: 'plum',
};
const session = {
  id: 'session-release', name: 'Release captain', status: 'idle', executor: 'codex', agent_id: 'agent-codex',
  agent_name: 'Codex', model: 'gpt-5.5', thinking_effort: 'high', proxy_plugin_id: 'codex',
  context_tokens_used: 96_000, context_window_tokens: 272_000,
} as unknown as Session;
const detail: BotDetail = {
  bot, workItems: [], workers: [], followups: [], asks: [], interactions: [], events: [], automations: [], history: [],
  capabilities: { channelVersion: 1 },
};

function task(card: JobCard): PaTaskSummary {
  return {
    focus: { kind: 'job', botId: bot.id, rootId: card.id }, id: card.jobId, botId: bot.id, title: card.title, goal: card.title,
    state: card.state, startedAt: card.startedAt, updatedAt: card.latestUpdateAt ?? card.startedAt, finishedAt: card.closedAt,
    startedBy: 'owner', currentStep: card.step, workers: { active: card.workers.filter(w => w.state === 'working').length, total: card.workers.length },
    openAsks: card.summary.questionCount, outcome: card.closedAt ? { summary: card.latestUpdate, artifacts: {} as never } : null, historySessionId: null,
  };
}

function activityFor(completed: boolean): PaBotActivityView {
  const cards = (completed ? completedChannelScene : channelScene).items.filter((row): row is JobCard => row.kind === 'job');
  const open = cards.filter(card => card.closedAt === null);
  const done = cards.filter(card => card.closedAt !== null);
  return {
    botId: bot.id, activity: 'working',
    counts: { working: open.length, needsYou: needsYouScene.length, watching: 0 },
    needsYou: completed ? needsYouScene.filter(item => item.focus?.kind !== 'job_question') : needsYouScene,
    working: open.map(task), watching: [], done: done.map(task), memoryUpdatedAt: null,
    context: { used: 96_000, window: 272_000, updatedAt: null },
  };
}

export function ChannelHarness() {
  const fixtureScene: FixtureScene = scene === 'done' ? 'completed' : 'channel';
  const adapter = useMemo(() => fixtureChannelAdapter({
    linked: true,
    scene: fixtureScene,
    images: { 'safari-comparison': '/harness/checkout-trace.png' },
  }), [fixtureScene]);
  const areaRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState<ZoomImage | null>(null);
  useState(() => { setStatusPanelOpen(scene !== 'nostatus'); return null; });
  const statusPanel = useStatusPanel(areaRef, session.id, BOT_CHANNEL_PANE_WIDTH);
  const channelBot = useMemo(() => ({ id: bot.id, name: bot.name, icon: bot.icon, color: bot.color }), []);
  const ctl = useBotChannel({
    adapter, bot: channelBot, statusPanel, scrollRef,
    copy: () => undefined,
    now,
  });
  const activity = useMemo(() => activityFor(scene === 'done'), []);

  // Open the scene's thread or focus once the channel has loaded.
  const started = useRef(false);
  useEffect(() => {
    if (started.current || !ctl.env || !ctl.channel.page) return;
    started.current = true;
    const rootByScene: Record<string, string> = { thread: 'checkout', msgthread: 'morning', ownthread: 'request' };
    const rootId = rootByScene[scene];
    if (rootId) ctl.env.openThread({ rootId });
    if (scene === 'needs') ctl.focus(needsYouScene.find(item => item.focus?.kind === 'channel_question')!.focus!);
    if (scene === 'background') {
      requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('[data-testid="background-background-0"] button')?.click());
    }
    if (params.get('bottom')) requestAnimationFrame(() => {
      if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    });
    const hover = params.get('scrollTo');
    if (hover) requestAnimationFrame(() => {
      const row = scrollRef.current?.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(hover)}"]`);
      if (row && scrollRef.current) scrollRef.current.scrollTop = row.offsetTop - 16;
    });
  }, [ctl]);

  return (
    <ImageZoomContext.Provider value={(src, alt) => setZoom({ src, ...(alt ? { alt } : {}) })}>
      <main className="main hx-main" data-testid="harness">
        <div className="hx-tabs" aria-hidden><span>Release captain</span></div>
        <ChatHead
          session={session}
          scrollRef={scrollRef}
          status={<ChatStatus session={session} items={[]} job={null} bot={detail} activity={activity}
                              open={statusPanel.shown && !ctl.thread} onToggle={ctl.toggleStatus}
                              onShowLastTurn={() => undefined} />}
        />
        <ChannelContext.Provider value={ctl.env}>
          <div className="main-row" ref={areaRef}
               data-status-panel={(statusPanel.shown || ctl.thread) && statusPanel.mode ? statusPanel.mode : undefined}>
            <div className="main-body">
              <div className="main-scroll" ref={scrollRef}>
                {ctl.env && <BotChannel channel={ctl.channel} scrollRef={scrollRef} now={now} flashId={ctl.flashId}
                                        pending={ctl.pending} onRetryPending={ctl.retryPending} />}
              </div>
              <form className="hx-composer" onSubmit={event => {
                event.preventDefault();
                const input = event.currentTarget.elements.namedItem('text') as HTMLInputElement;
                if (input.value.trim()) void ctl.send(input.value);
                input.value = '';
              }}>
                <input name="text" placeholder="Message Release captain" aria-label="Message Release captain" />
                <span className="hx-composer-note">Main composer (unchanged in the app)</span>
              </form>
            </div>
            {ctl.thread && statusPanel.mode ? (
              <BotThreadPane key={ctl.thread.rootId} rootId={ctl.thread.rootId}
                             {...(ctl.thread.focusEntryId ? { focusEntryId: ctl.thread.focusEntryId } : {})}
                             mode={statusPanel.mode} now={now} onClose={ctl.closeThread} />
            ) : statusPanel.shown && statusPanel.mode && (
              <StatusPanel session={session} items={[]} job={null} bot={bot} botDetail={detail} activity={activity}
                           mode={statusPanel.mode} onClose={statusPanel.toggle} onDismiss={statusPanel.dismiss}
                           onShowLastTurn={() => undefined}
                           channel={{ onFocus: ctl.focus, background: <BotBackgroundSection adapter={adapter} now={now} /> }} />
            )}
          </div>
        </ChannelContext.Provider>
      </main>
      <ImageLightbox image={zoom} onClose={() => setZoom(null)} />
    </ImageZoomContext.Provider>
  );
}
