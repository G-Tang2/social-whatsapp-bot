// lib/autoNewlistScheduler.js
// Periodically checks every configured group's current list and, for any
// group that's turned !autonewlist on, automatically starts NEXT WEEK's
// list as soon as this one's social is assumed to have "ended" - same day
// of the week, same location/courts/time, with the saved !regulars roster
// merged in, posted to the chat exactly like a manual !newlist would be.
// See commands/autonewlist.js for the on/off toggle and autoNewlist.js for
// where that per-group state lives.
//
// Needs a REAL computable start instant, which the list's `date` alone
// isn't - see dates.js's parseTimeOfDay()/zonedDateTimeToUtc(), same
// best-effort parsing of the freeform !time text lib/vacancyReminder.js
// already relies on (nothing else in this codebase parses it). A list
// whose !time doesn't contain a recognizable time is simply skipped, with
// a console warning (see warnUnparseableTimeOnce below), same as vacancy
// reminders.
//
// There's no dedicated END-time/duration FIELD anywhere in this codebase
// (see !time's own doc comments) - "ended" is read from the group's own
// freeform !time text itself when it happens to spell out a real end time
// (e.g. "8pm - 10pm" - see dates.js's parseEndTimeOfDay()), falling back to
// a deliberate approximation only when it doesn't: the computed start
// instant, plus a fixed assumed duration (see lib/config.js's
// AUTO_NEWLIST_DELAY_HOURS/_MS). Each fires
// AT MOST ONCE per list cycle - store.js's autoNewlistCreated flag on the
// CURRENT event, reset back to false whenever newList() starts a fresh one
// - no matter how often checkAutoNewlist() itself runs. See index.js for
// the periodic setInterval that drives this, same "read currentSock fresh
// each tick, tolerate a briefly-null sock between reconnects" pattern as
// lib/lastSeenStatus.js/lib/vacancyReminder.js.
//
// The actual "mark -> newList -> merge !regulars -> post" sequence and the
// per-group sweep loop are shared with lib/cancelledSocialResumeScheduler.js
// (the !cancelsocial auto-resume feature) via lib/scheduledListAdvance.js -
// see that file's own comment for exactly what is (and deliberately isn't)
// shared between the two.

const { getCurrentEvent, markAutoNewlistCreated } = require('../store');
const { parseTimeOfDay, oneWeekAfter } = require('../dates');
const autoNewlist = require('../autoNewlist');
const { computeAssumedEndInstant, advanceToFreshList, sweepAllGroups } = require('./scheduledListAdvance');

const LOG_PREFIX = '[autoNewlistScheduler]';

// Same "warn once per distinct (date, time) combination, not every tick"
// reasoning as lib/vacancyReminder.js's own warnUnparseableTimeOnce -
// in-memory only, a bot restart just re-warns once more.
const warnedUnparseableTime = new Set();
function warnUnparseableTimeOnce(groupId, event) {
  const key = `${groupId}:${event.date}:${event.time}`;
  if (warnedUnparseableTime.has(key)) return;
  warnedUnparseableTime.add(key);
  console.error(
    `${LOG_PREFIX} Group ${groupId} has !autonewlist on, but !time (${event.time ? `"${event.time}"` : 'not set'}) couldn't be read as a real start time - next week's list won't be auto-started until an admin re-sets !time with a recognizable time in it (e.g. "8PM start").`
  );
}

async function checkOneGroup(sock, groupId) {
  if (!autoNewlist.isEnabled(groupId)) return; // feature not turned on for this group

  const event = getCurrentEvent(groupId);
  if (!event.date) return; // no list running at all - nothing to advance

  // A multi-week !cancelsocial (store.js's cancelSocial()) is its own
  // schedule, not the ordinary weekly one this feature advances - without
  // this check, the FIRST cancelled week's assumed end-time passing would
  // make this fire anyway (it has no concept of `cancelledWeeks`) and post
  // a brand new, non-cancelled list after just one week, silently undoing
  // the rest of the cancellation. lib/cancelledSocialResumeScheduler.js
  // owns resuming from a cancellation - defer to it entirely here.
  if (event.cancelled) return;

  if (event.autoNewlistCreated) return; // already handled this cycle

  const parsedTime = parseTimeOfDay(event.time || '');
  if (!parsedTime) {
    warnUnparseableTimeOnce(groupId, event);
    return;
  }

  const endInstant = computeAssumedEndInstant(event.date, parsedTime, event.time);
  if (endInstant === null) return; // malformed stored date - shouldn't happen, but never crash the periodic tick over it
  if (Date.now() < endInstant) return; // social hasn't "ended" yet

  const nextDate = oneWeekAfter(event.date);
  if (!nextDate) return; // shouldn't happen - event.date was already validated by computeAssumedEndInstant above

  await advanceToFreshList(sock, groupId, nextDate, markAutoNewlistCreated, LOG_PREFIX);
}

async function checkAutoNewlist(sock) {
  await sweepAllGroups(sock, checkOneGroup, LOG_PREFIX);
}

module.exports = { checkAutoNewlist };
