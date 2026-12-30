import type { ChatFontFamily, SystemConfig } from '@gian/shared';
import { DEFAULT_CHAT_FONT_SIZE, MAX_CHAT_FONT_SIZE, MIN_CHAT_FONT_SIZE, PREVIOUS_DEFAULT_CHAT_FONT_SIZE } from '@gian/shared';
import { BotExchangeCapSetting } from '../../bots/groups/GroupSettings.js';
import { QuickReplySetting } from '../../bots/QuickReplySetting.js';
import { setMinimapEnabled, useMinimapEnabled } from '../../display-prefs.js';
import { useT } from '../../i18n/index.js';
import { Section } from '../../ui/index.js';
import type { SettingsPageProps } from '../registry.js';
import { SelectRow, SettingsPageBody, ToggleRow } from './page-kit.js';

/** Concrete px sizes, and the default up to 0.8.4 (17.5) for who wants it back. */
const CHAT_FONT_SIZE_OPTIONS: readonly number[] = (() => {
  const options: number[] = [];
  for (let px = MIN_CHAT_FONT_SIZE; px <= MAX_CHAT_FONT_SIZE; px += 1) options.push(px);
  options.push(PREVIOUS_DEFAULT_CHAT_FONT_SIZE);
  return options.sort((a, b) => a - b);
})();

const CHAT_FONT_FAMILY_LABEL_KEYS: Record<ChatFontFamily, string> = {
  system: 'settings.chat.font.system',
  macos: 'settings.chat.font.macos',
  manrope: 'settings.chat.font.manrope',
  serif: 'settings.chat.font.serif',
  mono: 'settings.chat.font.mono',
};

/**
 * Settings › Chat (v0.8.2 WS-3b): how conversations look (font size and
 * font, saved with `settings.save`; the message minimap, a display
 * preference on this device) and the bot-to-bot exchange cap while the
 * Host serves channels. Translation is its own item. The global Bots
 * switch is not here: owner decision Q6 moves it to the Agents page header
 * as "Run bots" (WS-4a).
 */
export function ChatPage({ config, patch }: SettingsPageProps) {
  return (
    <SettingsPageBody testId="settings8-chat" sections={['chat']} config={config}>
      {loaded => <ChatBody config={loaded} patch={patch} />}
    </SettingsPageBody>
  );
}

function ChatBody({ config, patch }: { config: SystemConfig; patch: SettingsPageProps['patch'] }) {
  const t = useT();
  const minimapOn = useMinimapEnabled();
  return (
    <>
      <Section id="settings-section-chat" data-settings-section="chat">
        <SelectRow
          id="settings-control-chat.fontSize"
          label={t('settings.chat.fontSize')}
          value={config.chat_font_size ?? DEFAULT_CHAT_FONT_SIZE}
          options={CHAT_FONT_SIZE_OPTIONS.map(size => ({ value: String(size), label: `${size}px` }))}
          onChange={value => patch({ chat_font_size: Number(value) })}
        />
        <SelectRow
          id="settings-control-chat.fontFamily"
          label={t('settings.chat.fontFamily')}
          value={config.chat_font_family ?? 'system'}
          options={(Object.keys(CHAT_FONT_FAMILY_LABEL_KEYS) as ChatFontFamily[]).map(family => ({
            value: family,
            label: t(CHAT_FONT_FAMILY_LABEL_KEYS[family]),
          }))}
          onChange={value => patch({ chat_font_family: value as ChatFontFamily })}
        />
        <ToggleRow
          id="settings-control-chat.minimap"
          label={t('settings.display.minimap')}
          help={t('settings.display.minimap.hint')}
          checked={minimapOn}
          onChange={setMinimapEnabled}
        />
        {/* 0.7.7 channels: only while the Host serves them. */}
        {config.assistants_enabled !== false && <BotExchangeCapSetting />}
        {/* v0.8.6: only while the Host has it. */}
        {config.assistants_enabled !== false && <QuickReplySetting />}
      </Section>
    </>
  );
}
