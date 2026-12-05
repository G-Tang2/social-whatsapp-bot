// test/dates.test.js
// Coverage for dates.js: parseTypedDate, formatDisplayDate, and
// isValidDateString.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isValidDateString,
  formatDisplayDate,
  parseTypedDate,
  parseDisplayDate,
  parseDisplayDateForUpdate,
  nextOccurrenceOfSameWeekday,
  parseTimeOfDay,
  parseEndTimeOfDay,
  zonedDateTimeToUtc,
  oneWeekAfter,
  addWeeks,
  addDays,
} = require('../dates');

test('isValidDateString accepts real calendar dates and rejects rollovers', () => {
  assert.equal(isValidDateString('2026-08-20'), true);
  assert.equal(isValidDateString('2026-02-30'), false); // Feb has no 30th
  assert.equal(isValidDateString('not-a-date'), false);
  assert.equal(isValidDateString('2026-8-20'), false); // must be zero-padded
});

test('parseTypedDate resolves DD/MM to the next upcoming occurrence (today counts as upcoming)', () => {
  const reference = new Date(Date.UTC(2026, 7, 13)); // 2026-08-13 (Thursday)
  assert.equal(parseTypedDate('13/08', reference), '2026-08-13'); // today itself -> this year
  assert.equal(parseTypedDate('20/08', reference), '2026-08-20'); // later this year
  assert.equal(parseTypedDate('01/01', reference), '2027-01-01'); // already passed -> next year
});

test('parseTypedDate rejects malformed or non-existent dates', () => {
  const reference = new Date(Date.UTC(2026, 7, 13));
  assert.equal(parseTypedDate('not a date', reference), null);
  assert.equal(parseTypedDate('30/02', reference), null); // Feb 30 doesn't exist
  assert.equal(parseTypedDate('32/01', reference), null); // day out of range
  assert.equal(parseTypedDate(42, reference), null); // wrong type entirely
});

test('formatDisplayDate renders a friendly "Dth Mon Weekday" string with correct ordinal suffixes', () => {
  assert.equal(formatDisplayDate('2026-08-20'), '20th Aug Thu');
  assert.equal(formatDisplayDate('2026-08-01'), '1st Aug Sat');
  assert.equal(formatDisplayDate('2026-08-02'), '2nd Aug Sun');
  assert.equal(formatDisplayDate('2026-08-03'), '3rd Aug Mon');
  assert.equal(formatDisplayDate('2026-08-11'), '11th Aug Tue'); // exception case
});

test('formatDisplayDate passes through null/empty unchanged', () => {
  assert.equal(formatDisplayDate(null), null);
  assert.equal(formatDisplayDate(''), null);
});

test('nextOccurrenceOfSameWeekday: today already IS that weekday - counts as eligible, returns today', () => {
  // 2026-08-20 is a Thursday; reference is also a Thursday one week later.
  const reference = new Date(Date.UTC(2026, 7, 27)); // 2026-08-27, also Thu
  assert.equal(nextOccurrenceOfSameWeekday('2026-08-20', reference), '2026-08-27');
});

test('nextOccurrenceOfSameWeekday: weekday still ahead later this week', () => {
  const reference = new Date(Date.UTC(2026, 7, 16)); // 2026-08-16, Sunday
  assert.equal(nextOccurrenceOfSameWeekday('2026-08-20', reference), '2026-08-20'); // this Thursday
});

test('nextOccurrenceOfSameWeekday: weekday already passed this week - rolls to next week', () => {
  const reference = new Date(Date.UTC(2026, 7, 21)); // 2026-08-21, Friday - Thursday already passed
  assert.equal(nextOccurrenceOfSameWeekday('2026-08-20', reference), '2026-08-27'); // next Thursday
});

test('nextOccurrenceOfSameWeekday: rolls across a month/year boundary correctly', () => {
  const reference = new Date(Date.UTC(2026, 11, 30)); // 2026-12-30, Wednesday
  // 2026-12-31 is a Thursday - one day ahead.
  assert.equal(nextOccurrenceOfSameWeekday('2026-08-20', reference), '2026-12-31');
});

test('parseDisplayDate: parses the bot\'s own "Dth Mon Weekday" format back to ISO, resolving the next upcoming occurrence', () => {
  const reference = new Date(Date.UTC(2026, 7, 13)); // 2026-08-13 (Thursday)
  assert.equal(parseDisplayDate('20th Aug Thu', reference), '2026-08-20');
  assert.equal(parseDisplayDate('13th Aug Thu', reference), '2026-08-13'); // today itself -> this year
  assert.equal(parseDisplayDate('1st Jan Fri', reference), '2027-01-01'); // already passed -> next year
});

test('parseDisplayDate: the weekday abbreviation is not required, and not validated against the resolved date', () => {
  const reference = new Date(Date.UTC(2026, 7, 13));
  assert.equal(parseDisplayDate('20th Aug', reference), '2026-08-20');
  assert.equal(parseDisplayDate('20 Aug', reference), '2026-08-20');
  // "Thu" is the WRONG weekday for 2026-08-20 (which is really a Thursday,
  // so use a genuinely wrong one to prove it's not checked) - a stale
  // weekday label left over from a hand-edit shouldn't block the parse.
  assert.equal(parseDisplayDate('20th Aug Mon', reference), '2026-08-20');
});

test('parseDisplayDate: rejects text that doesn\'t start with a day-number-plus-month shape', () => {
  const reference = new Date(Date.UTC(2026, 7, 13));
  assert.equal(parseDisplayDate('No date set', reference), null);
  assert.equal(parseDisplayDate('20/08', reference), null); // typed DD/MM, not this format
  assert.equal(parseDisplayDate('Noble Park', reference), null);
  assert.equal(parseDisplayDate('', reference), null);
  assert.equal(parseDisplayDate(null, reference), null);
  assert.equal(parseDisplayDate('99th Aug', reference), null); // day out of range
  assert.equal(parseDisplayDate('20th Zzz', reference), null); // not a real month
});

// --- parseDisplayDateForUpdate ---------------------------------------
// Regression coverage for a real, reproduced bug: !update round-tripping
// an UNCHANGED, copied-back date header line through plain parseDisplayDate
// (which always resolves the year as "next upcoming occurrence from right
// now") silently bumped it a full year forward the moment the list's real
// date fell into the past relative to whenever the update was sent -
// reporting a spurious "Date: ... changed" and actually applying the wrong
// year, even though the admin never touched the date line, e.g. when just
// renaming someone in the roster. See lib/listParser.js's
// parseHeaderFields() for where this is actually used.

test('parseDisplayDateForUpdate: an UNCHANGED date line (day/month matches the current stored date) round-trips to the EXACT same ISO string, even when "today" has since passed it', () => {
  // The critical case: referenceDate ("now") is AFTER the stored date, so
  // plain "next upcoming occurrence" resolution would wrongly bump this to
  // next year - exactly the bug being regression-tested here.
  const reference = new Date(Date.UTC(2026, 7, 17)); // 2026-08-17 - after the stored 2026-08-09
  assert.equal(parseDisplayDateForUpdate('9th Aug Sun', '2026-08-09', reference), '2026-08-09');
});

test('parseDisplayDateForUpdate: a GENUINE date edit (day/month differs from the current stored date) still resolves via next-upcoming-occurrence, same as a real !date change', () => {
  const reference = new Date(Date.UTC(2026, 7, 13)); // 2026-08-13 (Thursday)
  assert.equal(parseDisplayDateForUpdate('20th Aug Thu', '2026-08-09', reference), '2026-08-20'); // later this year
  assert.equal(parseDisplayDateForUpdate('1st Jan Fri', '2026-08-09', reference), '2027-01-01'); // already passed -> next year
});

test('parseDisplayDateForUpdate: no current stored date to compare against falls back to next-upcoming-occurrence, same as plain parseDisplayDate', () => {
  const reference = new Date(Date.UTC(2026, 7, 13));
  assert.equal(parseDisplayDateForUpdate('20th Aug Thu', null, reference), '2026-08-20');
  assert.equal(parseDisplayDateForUpdate('20th Aug Thu', '', reference), '2026-08-20');
  assert.equal(parseDisplayDateForUpdate('20th Aug Thu', 'not-a-real-date', reference), '2026-08-20');
});

test('parseDisplayDateForUpdate: rejects text that doesn\'t start with a day-number-plus-month shape, same as plain parseDisplayDate', () => {
  const reference = new Date(Date.UTC(2026, 7, 13));
  assert.equal(parseDisplayDateForUpdate('No date set', '2026-08-09', reference), null);
  assert.equal(parseDisplayDateForUpdate('Noble Park', '2026-08-09', reference), null);
  assert.equal(parseDisplayDateForUpdate('', '2026-08-09', reference), null);
});

test('nextOccurrenceOfSameWeekday: no current date to go off of returns null', () => {
  const reference = new Date(Date.UTC(2026, 7, 16));
  assert.equal(nextOccurrenceOfSameWeekday(null, reference), null);
  assert.equal(nextOccurrenceOfSameWeekday('', reference), null);
  assert.equal(nextOccurrenceOfSameWeekday('not-a-date', reference), null);
});

// --- parseTimeOfDay (lib/vacancyReminder.js's real-world use case) ---

test('parseTimeOfDay: reads the FIRST 12-hour am/pm time in the string as the start time', () => {
  assert.deepEqual(parseTimeOfDay('8PM start'), { hour: 20, minute: 0 });
  assert.deepEqual(parseTimeOfDay('8pm - 10pm'), { hour: 20, minute: 0 });
  assert.deepEqual(parseTimeOfDay('7pm-9pm'), { hour: 19, minute: 0 });
  assert.deepEqual(parseTimeOfDay('8 PM'), { hour: 20, minute: 0 });
});

test('parseTimeOfDay: handles minutes and punctuated am/pm', () => {
  assert.deepEqual(parseTimeOfDay('8:30pm'), { hour: 20, minute: 30 });
  assert.deepEqual(parseTimeOfDay('8.30 p.m.'), { hour: 20, minute: 30 });
});

test('parseTimeOfDay: 12am is midnight (hour 0), 12pm is noon (hour 12)', () => {
  assert.deepEqual(parseTimeOfDay('12am'), { hour: 0, minute: 0 });
  assert.deepEqual(parseTimeOfDay('12pm'), { hour: 12, minute: 0 });
});

test('parseTimeOfDay: falls back to a bare 24-hour "HH:MM" only when no am/pm time is found', () => {
  assert.deepEqual(parseTimeOfDay('20:00 start'), { hour: 20, minute: 0 });
  assert.deepEqual(parseTimeOfDay('18:30'), { hour: 18, minute: 30 });
});

test('parseTimeOfDay: returns null when there is no recognizable time at all - never guesses midnight', () => {
  assert.equal(parseTimeOfDay('start time TBC'), null);
  assert.equal(parseTimeOfDay(''), null);
  assert.equal(parseTimeOfDay(null), null);
  // A bare number with no am/pm and no colon (e.g. a court count leaking
  // in) must not be misread as an hour.
  assert.equal(parseTimeOfDay('6 courts'), null);
});

// --- parseEndTimeOfDay ---

test('parseEndTimeOfDay: reads the SECOND 12-hour am/pm time in the string as the end time', () => {
  assert.deepEqual(parseEndTimeOfDay('8pm - 10pm'), { hour: 22, minute: 0 });
  assert.deepEqual(parseEndTimeOfDay('7pm-9pm'), { hour: 21, minute: 0 });
  assert.deepEqual(parseEndTimeOfDay('8:30pm to 10:30 p.m.'), { hour: 22, minute: 30 });
});

test('parseEndTimeOfDay: falls back to a second bare 24-hour "HH:MM" only when no am/pm time is found', () => {
  assert.deepEqual(parseEndTimeOfDay('20:00-22:00'), { hour: 22, minute: 0 });
});

test('parseEndTimeOfDay: returns null when only a start time (no second token) is present', () => {
  assert.equal(parseEndTimeOfDay('8PM start'), null);
  assert.equal(parseEndTimeOfDay('20:00 start'), null);
  assert.equal(parseEndTimeOfDay('start time TBC'), null);
  assert.equal(parseEndTimeOfDay(''), null);
  assert.equal(parseEndTimeOfDay(null), null);
});

test('parseEndTimeOfDay: an am/pm start with no second am/pm token never falls back to a bare number', () => {
  // Only one am/pm token present - the trailing bare number is a court
  // count, not a second time, and must not be misread as an end time.
  assert.equal(parseEndTimeOfDay('8pm start, 6 courts'), null);
});

// --- zonedDateTimeToUtc (lib/vacancyReminder.js's real-world use case) ---

test('zonedDateTimeToUtc: resolves a wall-clock date+time in a non-UTC timezone to the correct absolute instant', () => {
  // Melbourne is UTC+10 in August (southern-hemisphere winter, no DST) -
  // 20:00 local on 26/08 is 10:00 UTC.
  const winter = zonedDateTimeToUtc('2026-08-26', 20, 0, 'Australia/Melbourne');
  assert.equal(winter.toISOString(), '2026-08-26T10:00:00.000Z');
});

test('zonedDateTimeToUtc: correctly accounts for DST (Melbourne is UTC+11 in January)', () => {
  const summer = zonedDateTimeToUtc('2026-01-26', 20, 0, 'Australia/Melbourne');
  assert.equal(summer.toISOString(), '2026-01-26T09:00:00.000Z');
});

test('zonedDateTimeToUtc: a plain UTC timezone needs no adjustment', () => {
  const result = zonedDateTimeToUtc('2026-08-26', 20, 0, 'UTC');
  assert.equal(result.toISOString(), '2026-08-26T20:00:00.000Z');
});

test('zonedDateTimeToUtc: returns null for an invalid date string', () => {
  assert.equal(zonedDateTimeToUtc('not-a-date', 20, 0, 'UTC'), null);
  assert.equal(zonedDateTimeToUtc(null, 20, 0, 'UTC'), null);
});

test('addDays: moves forward or backward across a month/year boundary', () => {
  assert.equal(addDays('2026-08-20', 2), '2026-08-22');
  assert.equal(addDays('2026-08-20', -2), '2026-08-18');
  assert.equal(addDays('2026-08-31', 1), '2026-09-01');
  assert.equal(addDays('2026-01-01', -1), '2025-12-31');
});

test('addDays: 0 days returns the same date unchanged', () => {
  assert.equal(addDays('2026-08-20', 0), '2026-08-20');
});

test('addDays: 7 days matches oneWeekAfter exactly', () => {
  assert.equal(addDays('2026-08-20', 7), oneWeekAfter('2026-08-20'));
});

test('addDays: returns null for an invalid date string', () => {
  assert.equal(addDays('not-a-date', 2), null);
  assert.equal(addDays(null, 2), null);
});

test('addWeeks: 1 week matches oneWeekAfter exactly', () => {
  assert.equal(addWeeks('2026-08-20', 1), oneWeekAfter('2026-08-20'));
});

test('addWeeks: repeated application, including across a month/year boundary', () => {
  assert.equal(addWeeks('2026-08-20', 2), '2026-09-03');
  assert.equal(addWeeks('2026-12-24', 2), '2027-01-07');
});

test('addWeeks: 0 weeks returns the same date unchanged', () => {
  assert.equal(addWeeks('2026-08-20', 0), '2026-08-20');
});

test('addWeeks: returns null for an invalid date string', () => {
  assert.equal(addWeeks('not-a-date', 2), null);
  assert.equal(addWeeks(null, 2), null);
});