import { useMemo } from 'react';
import { Select } from '../ui/index.js';
import { timeZoneLabel, timeZones } from './automations-adapter.js';

/** The Time zone field (C5): every IANA zone, labelled with its UTC offset. */
export function TimeZoneSelect({ value, onChange, disabled, testId = 'auto8-timezone' }: {
  value: string;
  onChange: (zone: string) => void;
  disabled?: boolean;
  testId?: string;
}) {
  const zones = useMemo(() => timeZones(value).map(zone => ({ value: zone, label: timeZoneLabel(zone) })), [value]);
  return <Select data-testid={testId} value={value} disabled={disabled} options={zones} onValueChange={onChange} />;
}
