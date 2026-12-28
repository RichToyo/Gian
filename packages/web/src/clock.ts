/** The clock of the desktop app's windows, for the page and the menu bar panel:
 *  12 or 24 hours as the Mac is set, also when that changes while they are open
 *  (`packages/shared/src/clock.ts`). In a browser its language decides. */
import { setClockHours, type GianClockBridge } from '@gian/shared';

declare global {
  interface Window { gianClock?: GianClockBridge }
}

export function followMacClock(): void {
  const clock = window.gianClock;
  if (clock) {
    setClockHours(clock.hours());
    clock.onChanged(setClockHours);
  } else window.addEventListener('languagechange', () => setClockHours(null));
}
