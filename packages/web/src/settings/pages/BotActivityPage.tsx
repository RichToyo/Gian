import { ToolActivity } from '../../botsv8/ToolActivity.js';
import { noteBotActivityCapability } from '../bot-activity/capability.js';

const missing = () => noteBotActivityCapability(false);

/** Settings › Bot activity (v0.8.8), only with `features.paLifecycleV2`. */
export function BotActivityPage() {
  return (
    <div data-testid="settings8-bot-activity" data-sections="botActivity">
      <ToolActivity onMissing={missing} />
    </div>
  );
}
