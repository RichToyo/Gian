import { useEffect, useRef } from 'react';
import type { BotView } from '../bots/bots-client.js';
import { dismissToast, toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { readOldSwitches, tell, toldOf, useTold, type OldSwitch } from './agent-permissions.js';
import { listWords } from './AgentSwitches.js';
import { say } from './connector-parts.js';
import { registeredServers } from './connectors-adapter.js';

/**
 * Somebody switched a server off for one bot, and this Host doesn't keep to it
 * any more (v0.8.6): the bot may have the server again. That is said once, over
 * whatever page is open, and stays until it is closed or read under Connectors.
 * Nothing is asked of the Host while no bot has such a switch.
 */
export function useBotSwitchNotice(bots: readonly BotView[] | null, open: () => void): void {
  const t = useT();
  const shown = useRef<{ id: string; old: OldSwitch[] } | null>(null);
  const key = JSON.stringify((bots ?? []).filter(bot => bot.mcpOptOuts?.length).map(bot => [bot.id, bot.mcpOptOuts]));
  useEffect(() => {
    if (key === '[]') return;
    let here = true;
    void readOldSwitches(bots ?? [], registeredServers).then(old => {
      if (!here || old.length === 0) return;
      if (shown.current) dismissToast(shown.current.id);
      const heard = () => tell(old, 'told');
      const names = [...new Set(old.map(({ bot }) => bot.name))];
      const id = toast({
        kind: 'warning', duration: 0, title: t('conn8.old.title'),
        message: say(t, 'conn8.old.over', { bots: names.length > 3 ? say(t, 'conn8.nBots', { n: names.length }) : listWords(names, t) }),
        action: { label: t('conn8.old.open'), run: () => { heard(); open(); } }, onClose: heard,
      });
      shown.current = { id, old };
    });
    return () => { here = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const told = useTold();
  useEffect(() => {
    if (!shown.current?.old.every(toldOf)) return;
    dismissToast(shown.current.id);
    shown.current = null;
  }, [told]);
}
