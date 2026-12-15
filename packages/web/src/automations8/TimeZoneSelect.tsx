import { useMemo } from 'react';
import { timeZoneLabel, timeZones } from './automations-adapter.js';

/** The Time zone field (C5): every IANA zone, labelled with its UTC offset. */
export function TimeZoneSelect({ value, onChange, disabled, testId = 'auto8-timezone' }: {
  value: string;
  onChange: (zone: string) => void;
  disabled?: boolean;
  testId?: string;
}) {
  const zones = useMemo(() => timeZones(value), [value]);
  return (
    <select className="schedule-input input8" data-testid={testId} value={value} disabled={disabled}
            onChange={event => onChange(event.target.value)}>
      {zones.map(zone => <option key={zone} value={zone}>{timeZoneLabel(zone)}</option>)}
    </select>
  );
}
