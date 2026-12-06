import { BOT_COLORS, BOT_ICONS, type BotColor, type BotIcon } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { AssistantAvatar } from '../components/AssistantAvatar.js';
import { BOT_ICON_GLYPHS } from './bot-icons.js';

/** Picks a bot's icon (the curated set) and colour (the palette), with a
 *  preview of the tile. */
export function BotLookPicker({ name, seed, icon, color, onChange }: {
  name: string;
  seed?: string;
  icon: BotIcon;
  color: BotColor;
  onChange: (look: { icon: BotIcon; color: BotColor }) => void;
}) {
  const t = useT();
  return (
    <div className="bot-look" data-testid="bot-look">
      <div className="bot-look-preview">
        <AssistantAvatar name={name || t('bot.new')} seed={seed} icon={icon} color={color} size={36} />
        <div className="bot-look-colors" role="radiogroup" aria-label={t('bot.look.color')}>
          {BOT_COLORS.map(option => (
            <button
              key={option}
              type="button"
              role="radio"
              aria-checked={option === color}
              aria-pressed={option === color}
              aria-label={t(`bot.color.${option}`)}
              title={t(`bot.color.${option}`)}
              data-testid={`bot-color-${option}`}
              onClick={() => onChange({ icon, color: option })}
            >
              <span className="assistant-avatar" data-color={option} style={{ width: 18, height: 18 }}>
                <span className="swatch" />
              </span>
            </button>
          ))}
        </div>
      </div>
      <div className="bot-look-icons" role="radiogroup" aria-label={t('bot.look.icon')}>
        {BOT_ICONS.map(option => {
          const Glyph = BOT_ICON_GLYPHS[option];
          return (
            <button
              key={option}
              type="button"
              role="radio"
              aria-checked={option === icon}
              aria-pressed={option === icon}
              aria-label={option.replace(/-/g, ' ')}
              title={option.replace(/-/g, ' ')}
              data-testid={`bot-icon-${option}`}
              onClick={() => onChange({ icon: option, color })}
            >
              <Glyph size={16} aria-hidden />
            </button>
          );
        })}
      </div>
    </div>
  );
}
