import { SettingsTranslation } from '../../translation/SettingsTranslation.js';
import { Section } from '../../ui/index.js';
import type { SettingsPageProps } from '../registry.js';
import { SettingsPageBody } from './page-kit.js';

/**
 * Settings › Translation (v0.8.2 WS-3b): sending and reading language,
 * the provider (an Agent or the OpenAI API with its key in secure
 * storage) and the model, saved with `settings.save` as one `translation`
 * object. Was the Translation section of Settings › Chat.
 */
export function TranslationPage({ config, patch }: SettingsPageProps) {
  return (
    <SettingsPageBody testId="settings8-translation" sections={['translation']} config={config}>
      {loaded => (
        <Section id="settings-section-translation" data-settings-section="translation">
          <SettingsTranslation config={loaded} onPatch={patch} />
        </Section>
      )}
    </SettingsPageBody>
  );
}
