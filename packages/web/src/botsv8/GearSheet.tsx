import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { pauseBot, updateBot, type BotView } from '../bots/bots-client.js';
import { invalidateBot, putBot, refreshBot, useBotActivity } from '../bots/bots-store.js';
import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { AvatarPicker } from '../settings/AvatarPicker.js';
import { useBotLook } from '../identity/looks.js';
import { saveBotAvatar, useSavedLookNote } from '../identity/save-look.js';
import { BotMcpSummary } from '../connectors8/ConnectorsV8.js';
import { GearCompanyIm } from './BotCompanyIm.js';
import { AgentSwitch, BotDmVisibilityControl, BotRuntimeSettings, BotWorkspaceSelect, ExternalChannelsToggle } from './GearRuntime.js';

/**
 * The bot's settings (I2, mock 4 `--gear`), rendered as a panel of the bot
 * page's unified `PanelSideDrawer` (0.8 UI v2: the same inset card, drag
 * resize, docked title row + close, and floating geometry as Now / Upcoming /
 * History / Memory; the "Bot settings" entry sits with those tabs in the
 * main title row). Avatar (compact Upload | Letter picker, Rev 5), Name,
 * Standing instructions, How it runs, "Allow in other Gians' channels",
 * Connectors & MCP as a **read-only summary** that links to the bot's
 * Connectors tab (Rev 2), and Lifecycle (Pause, Delete…). While this Mac is
 * enrolled in company IM, a Company IM section follows the Name (Rev 6).
 * The title and close button belong to the drawer, so this is the body only.
 */
export function GearSheet({ bot, workspaceName, workspaces, onEditInstructions, onOpenConnectors, onDelete, onOpenCompanyIm }: {
  bot: BotView;
  workspaceName: string | null;
  workspaces?: ReadonlyArray<{ id: string; name: string }>;
  onEditInstructions: () => void;
  onOpenConnectors: () => void;
  onDelete: () => void;
  onOpenCompanyIm?: () => void;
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
    <div className="gear8" role="region" aria-label={t('bots8.gear.title').replace('{bot}', bot.name)} data-testid="gear-sheet">
      <div className="gear8-body">
        <section className="card8">
          <h4 className="cap8">{t('bots8.gear.avatar')}</h4>
          <div className="row8">
            <AvatarPicker name={bot.name} value={look} onChange={next => { void saveBotAvatar(bot.id, next); }} note={lookNote} />
          </div>
          <div className="row8 inset8">
            <div className="row8-text"><strong>{t('bots8.gear.name')}</strong></div>
            <div className="row8-ctl">
              <input
                type="text"
                className="input8"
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
            </div>
          </div>
        </section>
        <GearCompanyIm bot={bot} onOpenSettings={onOpenCompanyIm} />
        <section className="card8">
          <h4 className="cap8">{t('bots8.gear.instructions')}</h4>
          <div className="row8">
            <p className="gear8-quote" data-testid="gear-instructions">{bot.instructions || t('bots8.gear.noInstructions')}</p>
            <div className="row8-ctl"><button type="button" className="btn8" onClick={onEditInstructions}>{t('bots8.gear.edit')}</button></div>
          </div>
        </section>
        <section className="card8" data-testid="gear-runs">
          <h4 className="cap8">{t('bots8.gear.howItRuns')}</h4>
          <AgentSwitch bot={bot} />
          <BotRuntimeSettings sessionId={bot.sessionId ?? null} />
          <BotWorkspaceSelect bot={bot} workspaceName={workspaceName} workspaces={workspaces} />
          <BotDmVisibilityControl botId={bot.id} />
          {typeof bot.allowExternalChannels === 'boolean' && <ExternalChannelsToggle botId={bot.id} initial={bot.allowExternalChannels} />}
        </section>
        <section className="card8" data-testid="gear-connectors">
          <h4 className="cap8">{t('bots8.gear.connectors')}</h4>
          <BotMcpSummary bot={bot} />
          <div className="row8 inset8">
            <div className="row8-text">
              <strong>{t('bots8.gear.inbound')}</strong>
              <span>{inbound.length === 0
                ? t('bots8.gear.noInbound')
                : inbound.map(item => `${item.title} · ${item.detail}`).join(' · ')}</span>
            </div>
            <div className="row8-ctl">
              <button type="button" className="btn8" data-testid="gear-open-connectors" onClick={onOpenConnectors}>
                {t('bots8.gear.openConnectors')}<ArrowUpRight aria-hidden />
              </button>
            </div>
          </div>
        </section>
        <section className="card8">
          <h4 className="cap8">{t('bots8.gear.lifecycle')}</h4>
          <div className="row8">
            <div className="row8-ctl">
              <button type="button" className="btn8" disabled={pausing} data-testid="gear-pause" onClick={() => void togglePause()}>
                {t(paused ? 'bots8.gear.resume' : 'bots8.gear.pause')}
              </button>
              <button type="button" className="btn8 danger8" data-testid="gear-delete" onClick={onDelete}>{t('bots8.gear.delete')}</button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
