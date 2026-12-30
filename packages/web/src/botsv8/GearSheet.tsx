import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { pauseBot, updateBot, type BotView } from '../bots/bots-client.js';
import { invalidateBot, putBot, refreshBot, useBotActivity } from '../bots/bots-store.js';
import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { AvatarPicker } from '../settings/AvatarPicker.js';
import { useBotLook } from '../identity/looks.js';
import { saveBotAvatar, useSavedLookNote } from '../identity/save-look.js';
import { BotMcpSummary } from '../connectors8/ConnectorsPage.js';
import { GearFirstReply } from './GearFirstReply.js';
import { AgentSwitch, BotDmVisibilityControl, BotRuntimeSettings, BotWorkspaceSelect, ExternalChannelsToggle } from './GearRuntime.js';
import { followSlack } from '../settings/slack-bridge/slack-watch.js';
import { GearSlack } from './GearSlack.js';
import { Button, Input, PageBody, Row, Section } from '../ui/index.js';

/**
 * The bot's settings (I2, mock 4 `--gear`), rendered as a panel of the bot
 * page's unified `PanelSideDrawer` (0.8 UI v2: the same inset card, drag
 * resize, docked title row + close, and floating geometry as Now / Upcoming /
 * History / Memory; the "Bot settings" entry sits with those tabs in the
 * main title row). Avatar (compact Upload | Letter picker, Rev 5), Name,
 * Standing instructions, How it runs, "Allow in other Gians' channels",
 * Connectors & MCP as a **read-only summary** that links to the bot's
 * Connectors tab (Rev 2), and Lifecycle (Pause, Delete…).
 * The title and close button belong to the drawer, so this is the body only.
 */
export function GearSheet({ bot, workspaceName, workspaces, onEditInstructions, onOpenConnectors, onDelete }: {
  bot: BotView;
  workspaceName: string | null;
  workspaces?: ReadonlyArray<{ id: string; name: string }>;
  onEditInstructions: () => void;
  onOpenConnectors: () => void;
  onDelete: () => void;
}) {
  const t = useT();
  const activity = useBotActivity(bot.id);
  const look = useBotLook(bot);
  const lookNote = useSavedLookNote();
  const [pausing, setPausing] = useState(false);
  const [nameDraft, setNameDraft] = useState(bot.name);
  const [savingName, setSavingName] = useState(false);
  const cancelNameRef = useRef(false);
  const savingNameRef = useRef(false);
  const inbound = (activity?.watching ?? []).filter(item => item.kind === 'connector');
  const paused = Boolean(bot.pausedAt || (bot as { paused?: boolean }).paused);

  useEffect(() => {
    setNameDraft(bot.name);
  }, [bot.id, bot.name]);

  const commitName = async () => {
    if (cancelNameRef.current) {
      cancelNameRef.current = false;
      setNameDraft(bot.name);
      return;
    }
    if (savingNameRef.current) return;
    const trimmed = nameDraft.trim();
    if (!trimmed) {
      setNameDraft(bot.name);
      return;
    }
    if (trimmed === bot.name) {
      if (nameDraft !== bot.name) setNameDraft(bot.name);
      return;
    }
    savingNameRef.current = true;
    setSavingName(true);
    try {
      const updated = await updateBot(bot.id, { name: trimmed });
      putBot(updated);
      invalidateBot(updated.id);
      setNameDraft(updated.name);
      // Its app in Slack gets the name, too, where the Host can do that.
      void followSlack(updated.id);
    } catch (error) {
      setNameDraft(bot.name);
      toast({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    } finally {
      savingNameRef.current = false;
      setSavingName(false);
    }
  };

  const togglePause = async () => {
    setPausing(true);
    try {
      const next = await pauseBot(bot.id, !paused);
      putBot(next);
      void refreshBot(bot.id);
    } catch (error) {
      toast({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    } finally { setPausing(false); }
  };

  return (
    <PageBody side label={t('bots8.gear.title').replace('{bot}', bot.name)} testId="gear-sheet">
        <Section>
          <Row label={t('bots8.gear.avatar')}>
            <AvatarPicker name={bot.name} value={look} onChange={next => { void saveBotAvatar(bot.id, next); }} note={lookNote} />
          </Row>
          <Row label={t('bots8.gear.name')} control={(
            <Input
              data-testid="gear-name-input"
              aria-label={t('bots8.gear.name')}
              maxLength={120}
              disabled={savingName}
              value={nameDraft}
              onChange={event => setNameDraft(event.target.value)}
              onBlur={() => { void commitName(); }}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  const input = event.currentTarget;
                  void commitName().finally(() => {
                    input.blur();
                  });
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  cancelNameRef.current = true;
                  setNameDraft(bot.name);
                  event.currentTarget.blur();
                }
              }}
            />
          )} />
        </Section>
        <Section title={t('bots8.gear.instructions')}
                 aside={<Button size="sm" data-testid="gear-edit-instructions" onClick={onEditInstructions}>{t('bots8.gear.edit')}</Button>}>
          <p className="gear8-quote" data-testid="gear-instructions">{bot.instructions || t('bots8.gear.noInstructions')}</p>
        </Section>
        <GearSlack key={bot.id} bot={bot} />
        <Section title={t('bots8.gear.howItRuns')} data-testid="gear-runs">
          <AgentSwitch bot={bot} />
          <BotRuntimeSettings sessionId={bot.sessionId ?? null} first={{ model: bot.modelId, thinking: bot.effort }} />
          <GearFirstReply bot={bot} />
          <BotWorkspaceSelect bot={bot} workspaceName={workspaceName} workspaces={workspaces} />
          <BotDmVisibilityControl botId={bot.id} />
          {typeof bot.allowExternalChannels === 'boolean' && <ExternalChannelsToggle botId={bot.id} initial={bot.allowExternalChannels} />}
        </Section>
        <Section title={t('bots8.gear.connectors')} data-testid="gear-connectors">
          <BotMcpSummary bot={bot} />
          <Row label={t('bots8.gear.inbound')}
               help={inbound.length === 0
                 ? t('bots8.gear.noInbound')
                 : inbound.map(item => `${item.title} · ${item.detail}`).join(' · ')}
               control={(
                 <Button size="sm" data-testid="gear-open-connectors" onClick={onOpenConnectors}>
                   {t('bots8.gear.openConnectors')}<ArrowUpRight aria-hidden />
                 </Button>
               )} />
        </Section>
        <Section title={t('bots8.gear.lifecycle')}>
          <div className="ui-section-acts">
            <Button size="sm" disabled={pausing} data-testid="gear-pause" onClick={() => void togglePause()}>
              {t(paused ? 'bots8.gear.resume' : 'bots8.gear.pause')}
            </Button>
            <Button size="sm" variant="danger-soft" data-testid="gear-delete" onClick={onDelete}>{t('bots8.gear.delete')}</Button>
          </div>
        </Section>
    </PageBody>
  );
}
