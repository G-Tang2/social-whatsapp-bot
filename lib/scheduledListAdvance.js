// lib/scheduledListAdvance.js
// Shared mechanics behind lib/autoNewlistScheduler.js's !autonewlist and
// lib/cancelledSocialResumeScheduler.js's !cancelsocial auto-resume - both
// features advance a group's list automatically once a computed "trigger
// date" is assumed to have "ended": the REAL end time, if the group's own
// freeform !time text happens to spell one out (e.g. "8pm - 10pm" - see
// dates.js's parseEndTimeOfDay()), otherwise a fallback of start instant +
// AUTO_NEWLIST_DELAY_MS.
//
// Deliberately factors out only the parts that are genuinely IDENTICAL
// between the two: computing the assumed end instant from an already-
// parsed !time, the mark-before-work -> newList -> refresh weather ->
// merge !regulars -> post -> check payment reminders sequence, and the
// per-group sweep loop. What's NOT shared (on
// purpose, per each file's own file-level comment): the gating condition
// for whether a group is even eligible this tick (the !autonewlist
// toggle vs. current.cancelled/cancelledWeeks), which date counts as the
// "trigger" in the first place, which date the fresh list should resume
// on, and the exact wording of each feature's own unparseable-!time
// warning (different enough - "has !autonewlist on" vs. "is cancelled" -
// that collapsing them into one parametrized message read awkwardly
// without actually removing any real duplication).

const { ALLOWED_GROUPS, TIMEZONE, AUTO_NEWLIST_DELAY_MS } = require('./config');
const { newList } = require('../store');
const { zonedDateTimeToUtc, parseEndTimeOfDay } = require('../dates');
const { formatList } = require('./helpers');
const { addRegularsToCurrentList } = require('../commands/admin');
const { checkPaymentReminders } = require('./paymentReminder');
const { forceWeatherUpdate } = require('./weather');

// Resolves `triggerDate`'s real start instant (via the CALLER's own
// already-parsed `parsedTime` - see dates.js's parseTimeOfDay(), which
// each caller still runs itself so it can warn in its own wording if
// !time isn't parseable at all) into the instant the social is assumed
// to have "ended".
//
// Prefers a REAL end time: if `timeText` (the group's own freeform !time
// string, e.g. "8pm - 10pm") contains a second recognizable time token,
// dates.js's parseEndTimeOfDay() reads it as the actual end-of-social time,
// used as-is instead of guessing. Only when `timeText` is omitted or no end
// time can be read from it does this fall back to the old fixed-duration
// assumption: start + AUTO_NEWLIST_DELAY_MS.
//
// A detected end time earlier in the clock than the start (e.g. "11pm -
// 1am") is assumed to roll over to the following day rather than land
// before the start instant.
//
// Returns null only for a malformed `triggerDate` (shouldn't happen -
// callers validate it first) - deliberately NOT used to signal
// "unparseable !time" too, since that's a different failure the caller
// already knows about by the time this is called.
function computeAssumedEndInstant(triggerDate, parsedTime, timeText) {
  const startInstant = zonedDateTimeToUtc(triggerDate, parsedTime.hour, parsedTime.minute, TIMEZONE);
  if (!startInstant) return null;

  const endTime = parseEndTimeOfDay(timeText || '');
  if (!endTime) return startInstant.getTime() + AUTO_NEWLIST_DELAY_MS;

  const endInstant = zonedDateTimeToUtc(triggerDate, endTime.hour, endTime.minute, TIMEZONE);
  if (!endInstant) return startInstant.getTime() + AUTO_NEWLIST_DELAY_MS; // shouldn't happen - same triggerDate already resolved above

  const ONE_DAY_MS = 24 * 60 * 60 * 1000;
  return endInstant.getTime() > startInstant.getTime() ? endInstant.getTime() : endInstant.getTime() + ONE_DAY_MS;
}

// Starts a fresh list dated `nextDate` for `groupId` - the actual
// "equivalent of !newlist same" sequence both schedulers need once
// they've decided the trigger date has "ended": mark `markCreated` FIRST
// (closing the same narrow race window both tolerate - two overlapping
// ticks before the first tick's await resolves; once newList() below
// replaces state.current wholesale, the feature is naturally self-
// guarding against re-firing anyway), carry location/time/courts forward
// unchanged, merge in the saved !regulars roster, and post the result.
// `logPrefix` (e.g. "[autoNewlistScheduler]") attributes the regulars-
// rejected/post-failed warnings to whichever caller this is.
async function advanceToFreshList(sock, groupId, nextDate, markCreated, logPrefix) {
  markCreated(groupId);
  newList(groupId, nextDate, {});
  // Same immediate refresh commands/admin.js's handleNewlist forces for a
  // typed/AI-mapped !newlist - an auto-started list deserves its weather
  // line right away too, not just whenever lib/weather.js's next
  // scheduled 4pm sweep happens to catch it (real gap: this used to be
  // the one way a list could start with no weather shown at all).
  await forceWeatherUpdate(groupId);
  const { rejected } = addRegularsToCurrentList(groupId, null, true, []);
  if (rejected.length) {
    console.warn(`${logPrefix} Couldn't add everyone from ${groupId}'s regulars roster to the auto-started list:\n${rejected.join('\n')}`);
  }
  try {
    await sock.sendMessage(groupId, { text: formatList(groupId) });
  } catch (err) {
    console.error(`${logPrefix} Failed to post the auto-started list in ${groupId}:`, err.message);
  }

  // Every fresh list - whichever of the two schedulers started it - is
  // also a natural checkpoint for lib/paymentReminder.js's 7-day
  // outstanding-payment reminder (same hook commands/admin.js's
  // handleNewlist uses for the typed/AI-mapped !newlist). See that
  // file's own doc comment for why it's tied to newList() rather than a
  // separate periodic timer.
  await checkPaymentReminders(sock, groupId);
}

// Fire-and-forget per-group sweep shared by checkAutoNewlist()/
// checkCancelledSocialResume() - one group's failure is logged and
// skipped rather than aborting the whole sweep. `checkOneGroup` is the
// caller's own per-group check (gating condition included).
async function sweepAllGroups(sock, checkOneGroup, logPrefix) {
  if (!sock) return; // briefly null between a disconnect and the next reconnect - just skip this tick, the next one will catch up
  for (const groupId of ALLOWED_GROUPS) {
    try {
      await checkOneGroup(sock, groupId);
    } catch (err) {
      console.error(`${logPrefix} Error checking ${groupId}:`, err);
    }
  }
}

module.exports = { computeAssumedEndInstant, advanceToFreshList, sweepAllGroups };
