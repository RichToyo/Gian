/** The clock of the harness: 24 hours, or `&clock=12`. `setClock(12)` in the
 *  console changes it as a change of the Mac's setting does. Import it first. */
import { setClockHours, type ClockHours } from '@gian/shared';

setClockHours(new URLSearchParams(location.search).get('clock') === '12' ? 12 : 24);
(window as unknown as { setClock: (hours: ClockHours) => void }).setClock = setClockHours;
