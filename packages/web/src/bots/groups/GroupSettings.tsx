/**
 * Settings › Chat: the global bot-to-bot exchange cap for channels (0.7.7,
 * default 3). Shown only while the Host serves channels (its group
 * settings read answers); saved through `group.updateSettings`.
 */
import { useEffect, useState } from 'react';
import { defaultBotExchangeCap } from '@gian/shared';
import { useT } from '../../i18n/index.js';
import { nextClientKey } from '../../conversations/scope-memory.js';
import { readGroupSettings, runUpdateGroupSettings } from '../../operations/groups.js';
import { Row, Select } from '../../ui/index.js';

const CHOICES = [1, 2, 3, 4, 5, 6, 8, 10];

export function BotExchangeCapSetting({ read = readGroupSettings, save = runUpdateGroupSettings }: {
  read?: typeof readGroupSettings;
  save?: (input: { botExchangeCap: number; clientKey: string }) => Promise<{ botExchangeCap: number }>;
}) {
  const t = useT();
  const [cap, setCap] = useState<number | null>(null);
  const [state, setState] = useState<'idle' | 'saving' | 'failed'>('idle');
  useEffect(() => {
    const controller = new AbortController();
    void read(controller.signal).then(settings => { if (!controller.signal.aborted) setCap(settings.botExchangeCap); }, () => undefined);
    return () => controller.abort();
  }, [read]);
  if (cap === null) return null;
  const choices = CHOICES.includes(cap) ? CHOICES : [...CHOICES, cap].sort((a, b) => a - b);
  const change = (next: number) => {
    const before = cap;
    setCap(next);
    setState('saving');
    void save({ botExchangeCap: next, clientKey: nextClientKey() })
      .then(settings => { setCap(settings.botExchangeCap); setState('idle'); }, () => { setCap(before); setState('failed'); });
  };
  return (
    <Row
      id="settings-control-chat.botExchangeCap"
      label={t('groups.settings.cap')}
      help={(
        <>
          {t('groups.settings.capHint')}
          {state === 'failed' && <span className="cv-fail" role="alert"> {t('groups.settings.failed')}</span>}
        </>
      )}
      control={(
        <Select size="sm" aria-label={t('groups.settings.cap')} value={String(cap)} disabled={state === 'saving'}
                data-testid="settings-bot-exchange-cap" onChange={event => change(Number(event.target.value))}>
          {choices.map(value => <option key={value} value={value}>{value === defaultBotExchangeCap ? t('groups.settings.default').replace('{n}', String(value)) : value}</option>)}
        </Select>
      )}
    />
  );
}
