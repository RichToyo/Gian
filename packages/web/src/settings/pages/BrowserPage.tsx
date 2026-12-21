import type { SystemConfig, ToolPreferences } from '@gian/shared';
import { desktopBridge } from '../../desktop-bridge.js';
import { confirm } from '../../feedback.js';
import { useT } from '../../i18n/index.js';
import { BROWSER_PROFILE_ENTITY_KEY } from '../../operations/browser.js';
import { useOperationDispatchOptional, useOperationPending } from '../../operations/use-operations.js';
import { Button, Card, Row, Section } from '../../ui/index.js';
import type { SettingsPageProps } from '../registry.js';
import { SelectRow, SettingsPageBody, ToggleRow, selectOptions } from './page-kit.js';
import { toolPreferences } from './tool-preferences.js';

/**
 * Settings › Browser (v0.8.2 WS-3b): where links open, the Browser panel's
 * home page and restore, and clearing its data (`browser.clearData`, on
 * the desktop app only). Was the Browser half of General › More › Browser &
 * Terminal (0.7.7 section `browser`).
 */
export function BrowserPage({ config, patch }: SettingsPageProps) {
  return (
    <SettingsPageBody testId="settings8-browser" sections={['browser']} config={config}>
      {loaded => <BrowserBody config={loaded} patch={patch} />}
    </SettingsPageBody>
  );
}

function BrowserBody({ config, patch }: { config: SystemConfig; patch: SettingsPageProps['patch'] }) {
  const t = useT();
  const dispatch = useOperationDispatchOptional();
  const clearing = useOperationPending(BROWSER_PROFILE_ENTITY_KEY, 'browser.clearData');
  const browserAvailable = !!desktopBridge()?.browser;
  const { tools, update } = toolPreferences(config, patch);

  const clearData = () => {
    void confirm({
      title: t('settings.browserData.clear'),
      message: t('settings.browserData.confirm'),
      confirmLabel: t('settings.browserData.clear'),
      danger: true,
    }).then(ok => { if (ok) dispatch?.('browser.clearData', {}); });
  };

  return (
    <>
      <Section id="settings-section-browser" data-settings-section="browser">
        <Card>
          <SelectRow
            label={t('settings.tool.browser.conversationLinks')}
            help={t('settings.tool.browser.conversationHint')}
            value={config.conversation_link_target ?? 'system'}
            options={selectOptions([['system', t('settings.tool.browser.defaultBrowser')], ['gian', t('settings.tool.browser.browserPanel')]])}
            onChange={value => patch({ conversation_link_target: value === 'gian' ? 'gian' : 'system' })}
          />
          <Row
            label={t('settings.tool.browser.home')}
            control={(
              <input
                className="set-input set-input-wide"
                aria-label={t('settings.tool.browser.home')}
                value={tools.browser.home_page}
                placeholder="https://"
                onChange={event => update('browser', { home_page: event.target.value })}
              />
            )}
          />
          <ToggleRow label={t('settings.tool.browser.restore')} checked={tools.browser.restore_last_page} onChange={restore_last_page => update('browser', { restore_last_page })} />
          <SelectRow
            label={t('settings.tool.browser.external')}
            value={tools.browser.external_links}
            options={selectOptions([['gian', t('settings.tool.browser.gian')], ['system', t('settings.tool.browser.system')]])}
            onChange={external_links => update('browser', { external_links: external_links as ToolPreferences['browser']['external_links'] })}
          />
        </Card>
      </Section>

      {browserAvailable && (
        <Section>
          <Card>
            <Row
              label={t('settings.browserData.title')}
              help={t('settings.browserData.help')}
              control={(
                <Button size="sm" variant="danger-soft" disabled={clearing} onClick={clearData}>
                  {clearing ? t('settings.browserData.clearing') : t('settings.browserData.clear')}
                </Button>
              )}
            />
          </Card>
        </Section>
      )}
    </>
  );
}
