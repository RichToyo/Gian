import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { clockHours, clockHoursOf, formatClock, formatDayTime, formatShortTime, formatTime, onClockChange, readClock, setClockHours } from '../dist/clock.js';

const now = new Date(2026, 11, 27, 18, 30, 0);
const at = (hour, minute = 5, second = 9, day = 27, year = 2026) => new Date(year, 11, day, hour, minute, second);
/** As it reads: the space before AM and PM is one that doesn't break. */
const read = text => text.replace('\u00a0', ' ');

afterEach(() => setClockHours(null));

test('a time as the Mac is set: 24 hours have two digits each, 12 hours AM and PM', () => {
  setClockHours(24);
  assert.deepEqual([0, 9, 12, 16].map(hour => formatTime(at(hour))), ['00:05', '09:05', '12:05', '16:05']);
  assert.equal(formatTime(at(14).getTime(), true), '14:05:09');
  setClockHours(12);
  assert.deepEqual([0, 9, 12, 16].map(hour => read(formatTime(at(hour)))), ['12:05 AM', '9:05 AM', '12:05 PM', '4:05 PM']);
  assert.equal(read(formatTime(at(14).getTime(), true)), '2:05:09 PM');
  assert.equal(formatTime(at(14)), '2:05\u00a0PM');
});

test('no AM or PM in a margin', () => {
  setClockHours(24);
  assert.equal(formatShortTime(at(16)), '16:05');
  setClockHours(12);
  assert.deepEqual([0, 9, 12, 16].map(hour => formatShortTime(at(hour))), ['12:05', '9:05', '12:05', '4:05']);
});

test('a time alone today, with its day on another, with its year in another', () => {
  const days = () => [formatDayTime(at(9, 0), now), formatDayTime(at(23, 59, 0, 26), now), formatDayTime(at(9, 0, 0, 27, 2025), now), formatDayTime(at(9, 0, 7, 26), now, true)].map(read);
  setClockHours(24);
  assert.deepEqual(days(), ['09:00', 'Dec 26, 23:59', 'Dec 27, 2025, 09:00', 'Dec 26, 09:00:07']);
  setClockHours(12);
  assert.deepEqual(days(), ['9:00 AM', 'Dec 26, 11:59 PM', 'Dec 27, 2025, 9:00 AM', 'Dec 26, 9:00:07 AM']);
});

test('a stored time of the day is written the same way, and what is none stays', () => {
  setClockHours(12);
  assert.deepEqual(['00:00', '07:30', '12:00', '23:59'].map(time => read(formatClock(time))), ['12:00 AM', '7:30 AM', '12:00 PM', '11:59 PM']);
  setClockHours(24);
  assert.deepEqual(['00:00', '7:30', '24:00', ''].map(formatClock), ['00:00', '07:30', '24:00', '']);
});

test('what somebody types is read in both ways and stored in 24 hours', () => {
  for (const hours of [12, 24]) {
    setClockHours(hours);
    assert.deepEqual(['4:05 PM', '4:05\u00a0pm', '4pm', '12 am', '12:30 PM', '4.05 p.m.', '16:05', '1605', '09:30', '00:10', '23'].map(typed => readClock(typed)),
      ['16:05', '16:05', '16:00', '00:00', '12:30', '16:05', '16:05', '16:05', '09:30', '00:10', '23:00']);
    assert.deepEqual(['', 'soon', '24:00', '13 PM', '0 AM', '9:7', '9:75', '4:05 PMX'].map(typed => readClock(typed)), Array(8).fill(null));
  }
});

test('without AM or PM a time stays in the half of the day the field has, if the clock has 12 hours', () => {
  setClockHours(12);
  assert.deepEqual([readClock('4:05', '15:00'), readClock('4:05', '09:00'), readClock('12:30', '15:00'), readClock('12:30', '09:00'), readClock('4:05')], ['16:05', '04:05', '12:30', '00:30', '04:05']);
  setClockHours(24);
  assert.deepEqual([readClock('4:05', '15:00'), readClock('12:30', '09:00')], ['04:05', '12:30']);
});

test('the language and its region decide while nobody says it', () => {
  assert.deepEqual(['en-US', 'en-DE', 'en-GB', 'de-DE', 'en-CA'].map(clockHoursOf), [12, 24, 24, 24, 12]);
  setClockHours(null);
  assert.equal(clockHours(), clockHoursOf());
});

test('a change is told once, to those who still listen', () => {
  setClockHours(24);
  let told = 0;
  const off = onClockChange(() => { told += 1; });
  setClockHours(24);
  assert.equal(told, 0);
  setClockHours(12);
  setClockHours(12);
  assert.deepEqual([told, clockHours()], [1, 12]);
  off();
  setClockHours(24);
  assert.equal(told, 1);
  setClockHours(12);
  setClockHours(/** @type {never} */ ('noon'));
  assert.equal(clockHours(), clockHoursOf());
});
