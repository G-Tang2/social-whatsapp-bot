// index.js
// WhatsApp group list-moderation bot.
//
// Connects to WhatsApp using an unofficial multi-device Web protocol library
// (Baileys). You "log in" by scanning a QR code with WhatsApp on your phone,
// exactly like linking WhatsApp Web/Desktop. No official Business API needed,
// but see the README for the tradeoffs (ToS risk, ban risk) before relying on
// this for anything important.
//
// This file is a thin orchestrator: it owns the Baileys connection
// lifecycle and the top of the message-handling pipeline (guards, spam
// filtering, catch-up gating), then dispatches to the
// per-command handlers in commands/ via a lookup table (see commands/
// index.js) instead of one giant switch statement. All the actual command
// logic, config, and shared helpers live in commands/ and lib/ - see those
// files' own comments for the details. This split (and the automated test
// suite under test/) exists purely to keep the codebase navigable as
// features accumulate; behavior is unchanged from the previous monolithic
// version.
//
// Commands recognized in configured group chats:
//   !in [name]     - add [name] (or your own WhatsApp display name) to the list
//                    add several at once with commas: !in Grace, Henry, Henry+1
//   !out [name]    - remove [name] (or your own name) from the list
//                    also accepts commas: !out Grace, Henry. Anyone can remove
//                    anyone's entry, no restriction.
//                    Bare !in/!out/!paid (no name typed) resolve "you"
//                    by WhatsApp ID, not display name - your WhatsApp push
//                    name doesn't always match the name that ended up on
//                    the list, so matching by ID avoids "you" silently
//                    missing your own entry.
//   !list          - show the current list (plus who still owes payment, if any)
//   !clear         - wipe the current list's entries, keeping its date/
//                    location/courts/time (admins only)
//   !newlist DD/MM [location] | [courts] | [time] - archive the current
//                    list and start a fresh dated one (admins only), e.g.
//                    !newlist 20/08 EBC | 13-18 | 8PM start. Typed as DD/MM
//                    with no year - the year is inferred as the next
//                    upcoming occurrence of that day/month (today counts as
//                    upcoming) - and shown as e.g. "20th Aug Thu". The
//                    location/courts/time part is optional and each of its
//                    three pipe-separated segments carries forward from the
//                    current list if left out (a single segment with no "|"
//                    at all is treated as just the location). Everyone on
//                    the outgoing list is carried over as owing payment
//                    (header set by !paymentlabel, e.g. "$18 please") on the new
//                    list.
//   !date [DD/MM]  - admins only: correct the CURRENT list's date without
//                    starting a new one - unlike !newlist, doesn't archive
//                    anything or touch entries/waitlist/duePayments/
//                    location/courts/time/limit. Same DD/MM typed format
//                    and "next upcoming occurrence" year inference as
//                    !newlist. Run with no text to see the current date
//                    without changing it.
//   !paid [name]   - mark [name] (or your own name) as paid, removing them
//                    from the payment-due list. Also accepts commas.
//   !location [text] - admins only: set the list's location. Works any
//                    time, not just when starting a new list. Carries
//                    forward to future !newlist calls. Run with no text to
//                    see the current location without changing it.
//   !courts [numbers] - admins only: set which courts are booked, e.g.
//                    !courts 13-18 or !courts 1, 2, 5-8. The headcount
//                    shown next to it is computed automatically, and the
//                    participant limit auto-sets to that many times
//                    PLAYERS_PER_COURT (6 by default, e.g. 6 courts -> 36) -
//                    see !limit for overriding that. Works any time,
//                    carries forward to future !newlist calls. Run with no
//                    text to see the current courts without changing them.
//   !time [text]   - admins only: set the start time text, e.g.
//                    !time 8PM start. Works any time, carries forward to
//                    future !newlist calls. Run with no text to see the
//                    current time without changing it.
//   !paymentlabel [text] - admins only: set the payment-due section's header
//                    (e.g. !paymentlabel $20 please). Carries forward to future
//                    !newlist calls. Run with no text to see the current
//                    header without changing it.
//   !limit [number] - admins only: cap the max number of people on the
//                    list (e.g. !limit 20). Before any courts are set, this
//                    defaults to 6 (or DEFAULT_LIMIT from .env); once
//                    !courts is set (or respecified via !newlist), the
//                    limit auto-recalculates to courts × PLAYERS_PER_COURT
//                    instead - !limit still lets you override that any
//                    time, until courts are next respecified. Once the
//                    limit is reached, !in adds people to a waitlist shown
//                    below the attendance list instead of turning them
//                    away - silently, no separate reply, just the posted
//                    list showing them in its Waitlist section. Freeing a
//                    spot - someone leaves, an admin raises/removes the
//                    limit, or a fresh court count raises it - auto-promotes
//                    the next person off the waitlist, and tags them
//                    directly (@mention) so they actually get notified,
//                    not just listed as plain text. Lowering the limit
//                    (directly, or via a
//                    smaller court count) below the current headcount does
//                    the reverse: the most recently added people are moved
//                    onto the waitlist to bring the list back down to the
//                    new limit, in order. Carries forward to future
//                    !newlist calls (the waitlist itself does not). !limit
//                    off removes the cap. Run with no number to see the
//                    current limit without changing it.
//   !allow <count> - admins only: let `count` extra people in from the
//                    front of the waitlist right now, bypassing the limit
//                    for this batch, e.g. !allow 2 moves the first 2
//                    waitlisted people onto the list, tagging each one
//                    (@mention) to let them know. The limit is then
//                    raised to match the new headcount, so it sticks as
//                    the new normal rather than reverting.
//   !spamfilter [on|off] - admins only to change: turn auto-deletion of
//                    stock/crypto spam (see below) on or off for THIS
//                    group. ON by default everywhere - every group gets
//                    this protection automatically and opts OUT per group
//                    instead of in. Run with no argument to see the
//                    current on/off state without changing it.
//   !ai [on|off]   - admins only to change: turn natural-language command
//                    interpretation (see below) on or off for THIS group.
//                    ON by default, same as !spamfilter - but only once
//                    GEMINI_API_KEY is set in .env (a fresh install with no
//                    key configured still defaults every group to off,
//                    since the feature can't do anything without one
//                    anyway; !ai on also refuses with an explanation if a
//                    key isn't configured). Run with no argument to see the
//                    current on/off state without changing it.
//   !help          - show command help
//
// General rule for admin-gated commands (!clear, !newlist, !date, !location,
// !courts, !time, !paymentlabel, !limit, !allow, !spamfilter,
// !ai): if you're authorized, the bot doesn't send a separate "done!" confirmation -
// it just makes the change and posts the
// updated list, which is proof enough. A reply is only sent when you're NOT
// authorized to do what you asked, the command was malformed, or something
// notable happened that isn't obvious from the list alone (e.g. !allow
// couldn't fully satisfy the count you asked for), so the chat only gets
// noisy when something actually needs your attention. !spamfilter is a
// partial exception - see its own handler in commands/ for why it always
// replies. Getting waitlisted on !in is
// NOT one of these notable cases - it's silent, just the posted list
// showing the new Waitlist entry - but getting PROMOTED off the waitlist
// (via !out, !limit, !courts, or !allow) always gets a tagged (@mention)
// message, since that's a status change the promoted person otherwise has
// no way to notice. See lib/helpers.js's formatPromotedMessage() for a note
// on who exactly gets tagged when an admin (not the person themselves)
// added the entry.
//
// Catching up after the bot was offline (e.g. the host computer lost
// internet for a few minutes): WhatsApp queues messages server-side for a
// disconnected device and redelivers them once it reconnects, same as it
// would for a phone that was briefly offline. Baileys tags those
// redelivered messages 'append' instead of 'notify' (a live message).
// Deliberately conservative handling here: only !in, !out, and !paid are
// honored for 'append' messages - the self-service commands where missing
// one is most disruptive to someone trying to join, leave, or pay.
// Everything else from that gap - other commands, plain chat, spam
// filtering - is silently NOT replayed, since re-running an admin command
// or backdating someone's spam status against a message that's no longer
// really "now" could do more harm than the missed message itself. See
// commands/index.js's CATCH_UP_COMMANDS.
//
// Rather than each caught-up !in/!out/!paid immediately posting its own
// reply/updated list as it's processed (which would spam the group with a
// burst of repeated list reposts if several people used the bot during the
// gap), those commands stay quiet individually and the bot instead sends
// ONE combined summary once WhatsApp confirms the whole offline backlog has
// been redelivered (see receivedPendingNotifications in the
// connection.update handler below and lib/catchUpQueue.js's
// setBacklogSynced()) - e.g. "Caught up on 3 messages sent while I was
// offline: !in (Grace): added Grace; ..." - followed by a single fresh list
// post. That pending batch is also mirrored to disk as it's built, so a bot
// process restart (crash, `pm2 restart`, host reboot) before the summary
// gets sent doesn't lose it - it's picked back up and sent once a fresh
// connection is live (see resumePendingFlushes() below). The list changes
// themselves were never at risk either way - store.js commits each one
// synchronously as it's processed, independent of this batching layer; only
// the "here's what you missed" notification could previously go missing.
// See lib/catchUpQueue.js and lib/catchUpSummary.js.
//
// Spam filtering (also separate from the signup list above): the bot can auto-delete two kinds of message - (1) any
// message containing a WhatsApp group invite link (chat.whatsapp.com/...),
// flagged on its own, and (2) messages that look like stock/crypto spam,
// which need BOTH a link AND a finance/crypto keyword (see spam.js's
// SPAM_KEYWORDS) to be treated as spam; either one alone is too common in
// normal chat to safely act on. ON by default for every group - every
// group gets this protection automatically, without an admin having to
// remember to turn it on. An admin can turn it off per group with
// !spamfilter off if a group needs to allow, say, its own invite link to
// circulate. Group admins' own messages are never deleted. Deletion is silent - no bot
// message calls it out, just WhatsApp's normal "this message was deleted"
// in its place - and it requires the bot's own WhatsApp account to be a
// group admin (a WhatsApp-level restriction on deleting others' messages,
// not something this bot can work around); if it isn't, matching messages
// are detected but left in place, and the console logs why. Admin status
// is cached briefly per group (see lib/adminCheck.js) rather than fetched
// fresh on every check, so a promotion/demotion can take up to a minute to
// be reflected.
//
// Natural-language commands (also separate from everything above): once a
// group turns this on with !ai on, @-mentioning the bot with a plain-
// English request (e.g. "@bot put me down for Saturday", "@bot take
// Alice off", "@bot clear the list") gets interpreted via the Gemini API
// and mapped to any of the bot's commands - one of the everyday commands
// (!in/!out/!paid/!list), an admin list-management command (!clear,
// !newlist, !limit, !spamfilter, !update, ...), or !help/!admin - see
// lib/geminiCommand.js's MAPPABLE_COMMANDS/COMMAND_ARG_GUIDE for the full
// list and the actual prompt/schema.
// Admin commands aren't permission-checked by the AI layer at all: they
// dispatch into the exact same handler a typed command would (see
// handleAiMention above), which already refuses a non-admin with the
// same "Only a group admin can..." reply it always gives - so a regular
// member @-mentioning "clear the list" gets told no, same as if they'd
// typed !clear themselves, rather than it happening. Never triggered by a
// message that isn't a genuine @-mention of the bot's own account (so it
// doesn't fire on ordinary conversation just because it sounds list-
// related), and never for a catch-up ('append') message (same reasoning
// as CATCH_UP_COMMANDS - acting on an AI's guess against a message that's
// no longer really "now" is riskier than just missing it). If the
// interpretation is anything less than fully confident, the bot replies
// with the exact !command it thinks was meant and asks the sender to
// send that themselves rather than acting on a guess; if the message
// doesn't look list-related at all, it stays completely silent. ON by
// default for every group once GEMINI_API_KEY is configured in .env (same
// as !spamfilter) - opt out per group with !ai off, admins only. A fresh
// install with no key configured still defaults every group to off, since
// the feature can't do anything without one anyway; see ai.js's file
// comment, lib/config.js, and the README's "Natural-language commands"
// section.
//
// Pasted-list safety net (also separate from everything above): a plain
// chat message that looks like an edited copy of the list (a recognizable
// *Attendance*/*Waitlist*/payment-section shape - see lib/listParser.js's
// parseListSections()) but isn't a real command and doesn't @-mention the
// bot at all would otherwise be silently ignored - an understandable
// mistake (it reads like editing a shared document and sending it back),
// but nothing actually gets recorded. The bot replies with a short heads-up
// pointing them to @-mention it instead, rather than naming !in/!out/!paid
// explicitly - most "I edited the list by hand" mistakes are really just
// someone trying to add/remove themselves or mark themselves paid, and an
// @-mention lets them say that directly instead of picking the right
// command themselves. Always a live ('notify') message only, and only when
// the message doesn't @-mention the bot at all - a message that DOES
// mention the bot is already handled by the branches above instead.
//
// "Last seen" status heartbeat: separate from all of the above, the bot
// also keeps its own WhatsApp profile About text updated with the current
// date/time (e.g. "Last seen: 14 Aug 2026, 3:45 PM"), refreshed immediately
// on every (re)connect and then every LAST_SEEN_STATUS_INTERVAL_MINUTES
// (5 by default) afterwards - see lib/lastSeenStatus.js. This gives anyone
// a way to check the bot's status straight from WhatsApp (open its contact/
// profile) instead of needing terminal/log access to tell whether it's
// actually online and connected right now. On by default; set
// LAST_SEEN_STATUS=false in .env to turn it off, and TIMEZONE to control
// what timezone the displayed time is shown in (defaults to the host
// machine's own timezone - see lib/config.js).

const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestWaWebVersion,
  DisconnectReason,
  toNumber,
  proto,
  jidDecode,
} = require('@whiskeysockets/baileys');
const P = require('pino');
const qrcode = require('qrcode-terminal');
const fs = require('fs');
const path = require('path');

const config = require('./lib/config');
const { getMessageText, formatList, SECTION_DIVIDER, getMentionedJids, getNonBotMentions, getQuotedParticipant, getQuotedMessageText, formatClarifyingQuestion, stripMentionTokens, substituteMentionNames, buildQuotePreviewMsg, normalizeJid, LITERAL_BOT_MENTION_REGEX } = require('./lib/helpers');
const { parseListSections } = require('./lib/listParser');
const { getRegularPlayers, getUndoableState, saveUndoSnapshot, getUndoSnapshot, restoreUndoableState } = require('./store');
const { isGroupAdmin, getParticipantName } = require('./lib/adminCheck');
const { recordBotLid, getKnownBotLid } = require('./lib/botIdentity');
const catchUpQueue = require('./lib/catchUpQueue');
const { updateLastSeenStatus } = require('./lib/lastSeenStatus');
const { checkVacancyReminders } = require('./lib/vacancyReminder');
const { checkAutoNewlist } = require('./lib/autoNewlistScheduler');
const { checkCancelledSocialResume } = require('./lib/cancelledSocialResumeScheduler');
const { checkAllGroupsInactivity, msUntilNextDailyTime, INACTIVITY_CHECK_HOUR } = require('./lib/inactivityCheck');
const { updateAllGroupsWeather, WEATHER_UPDATE_HOUR } = require('./lib/weather');
const { interpretMessage, formatTodayForPrompt, formatRegularPlayersForPrompt } = require('./lib/geminiCommand');
const spam = require('./spam');
const welcome = require('./welcome');
const ai = require('./ai');
const activity = require('./activity');
const { commands, rawCommands, CATCH_UP_COMMANDS } = require('./commands');

const {
  AUTH_DIR,
  ALLOWED_GROUPS,
  COMMAND_PREFIX,
  DEBUG,
  BAILEYS_LOG_LEVEL,
  LAST_SEEN_STATUS_ENABLED,
  LAST_SEEN_STATUS_INTERVAL_MS,
  VACANCY_REMINDER_INTERVAL_MS,
  TIMEZONE,
  LIVE_MESSAGE_MAX_AGE_MS,
  RESYNC_PAGE_SIZE,
  RESYNC_MAX_PAGES,
  RESYNC_FETCH_TIMEOUT_MS,
  CIPHERTEXT_RECOVERY_THRESHOLD,
} = config;

// Real bug report: a corrupted WhatsApp session (the Signal protocol's
// "double ratchet" state desynced from what the sender's phone expects -
// see the README's "Running more than one deployment" section for the
// most common cause, two processes having touched the same `auth_info` at
// once) throws deep inside Baileys' own decryption internals
// (node_modules/libsignal), surfacing here as a bare, unexplained stack
// trace right before the process exits. Restarting does NOT fix this on
// its own - the same undecryptable message is simply redelivered on
// reconnect, so the exact same crash repeats on every restart until pm2's
// own `max_restarts` gives up and the bot goes down for good.
//
// Matched against `${err.name} ${err.message}` (NOT just `err.message`
// alone - see below), against every known error signature this actually
// shows up as (not just one exact string - libsignal throws several
// different messages for the same underlying desync):
//   - `new Error('Bad MAC')` (crypto.js) - a plain Error, message IS the
//     whole thing, matches `err.message` alone fine.
//   - `new MessageCounterError('Key used already or never filled')`
//     (session_cipher.js/errors.js) - `err.message` is just "Key used
//     already or never filled"; "MessageCounterError" only ever lives in
//     `err.name` (standard Error-subclass behavior - the class name is
//     NEVER part of `.message` itself, only what `.toString()`/console
//     formatting prepends). Verified directly against
//     node_modules/libsignal/src/errors.js.
//   - `new SessionError('Over 2000 messages into the future!')`
//     (session_cipher.js) - same deal: `err.message` has no "SessionError:
//     " prefix at all, that's purely a display convention, so a pattern
//     requiring it could never match the real field.
// A real bug this fixes: matching only `err.message` (an earlier version
// of this exact check) meant 2 of these 3 patterns could never actually
// fire against a real thrown error - this hint had effectively never
// worked for anything but a bare "Bad MAC".
//
// Deliberately does NOT include "Closing open session in favor of
// incoming prekey bundle" (session_builder.js) - verified that's a plain
// `console.warn`, never a thrown Error at all, so there's no `err` for it
// to ever match against here; it's routine session-replacement logging,
// not a crash signal (see the README's "Vacancy warnings"... no, see
// "Running more than one deployment" for the full explanation of what it
// does and doesn't mean on its own).
const SESSION_DESYNC_ERROR_PATTERNS = [
  /Bad MAC/,
  /MessageCounterError/,
  /Over \d+ messages into the future/,
];

// Every one of libsignal's `SessionCipher` operations (decrypt, encrypt,
// session init - see session_cipher.js's `queueJob()` calls) runs through
// queue_job.js's `_asyncQueueExecutor`, which names its async frame after
// `this.addr.toString()` - the exact Signal protocol address
// ("<id>.<deviceId>", e.g. "212004736348198.0") for whichever peer the
// operation is for. That's why a crash from in here always has a stack
// frame literally reading `at async <address> [as awaitable]` - and,
// verified against node_modules/@whiskeysockets/baileys/lib/Signal/
// libsignal.js and lib/Utils/use-multi-file-auth-state.js, that SAME
// address string is the exact key Baileys persists the session under:
// `session-<address>.json` in `auth_info`. So this one regex is enough
// to go straight from "here's the crash" to "here's the ONE file that's
// corrupted" - see attemptSessionAutoRecovery() below, which acts on it.
const SIGNAL_ADDRESS_FROM_STACK = /\bat async ([\w.]+) \[as awaitable\]/;

function sessionDesyncMatch(err) {
  const name = (err && err.name) || '';
  const message = (err && err.message) || String(err);
  const combined = `${name} ${message}`;
  return SESSION_DESYNC_ERROR_PATTERNS.some((pattern) => pattern.test(combined));
}

// Renames (never deletes outright - keeps the evidence, and the rename
// itself is reversible) just the ONE named session file, so the next
// Signal exchange with that ONE peer starts a fresh handshake instead of
// repeating the exact same undecryptable-message failure forever. Shared
// by attemptSessionAutoRecovery (stack-trace-derived address, below) and
// attemptSessionAutoRecoveryForJid (JID-derived address, further below) -
// both just need to land on the right `session-<address>.json` name
// first; the actual file operation and its logging are identical either
// way. `successDetail` is appended to the success log line so each
// caller can describe what happens NEXT in its own words (a crash's "next
// reconnect" vs. CIPHERTEXT's "next message from this sender"). Returns
// the recovered file's basename on success, or null if there was nothing
// to act on (file already gone, or the rename itself failed).
function renameCorruptedSessionFile(fileName, successDetail) {
  const filePath = path.join(AUTH_DIR, fileName);
  if (!fs.existsSync(filePath)) return null;

  const backupPath = `${filePath}.auto-recovered-${Date.now()}`;
  try {
    fs.renameSync(filePath, backupPath);
    console.error(`[bot] Auto-recovery: renamed corrupted session file ${fileName} out of the way (backed up as ${path.basename(backupPath)}) - ${successDetail}`);
    return fileName;
  } catch (recoveryErr) {
    console.error(`[bot] Auto-recovery attempt failed for ${fileName} - falling back to the manual fix below:`, recoveryErr.message);
    return null;
  }
}

// Identifies the one session file from THIS SPECIFIC crash's own stack
// trace (see SIGNAL_ADDRESS_FROM_STACK above) and hands it to
// renameCorruptedSessionFile. Previously this required a human to notice
// the crash, read the Troubleshooting section, and manually `mv` the
// right file - this does the same targeted fix automatically, right as
// the crash is being handled, before pm2's restart.
//
// Deliberately narrow: never a blanket "wipe auth_info" action, and a
// missing/unreadable stack trace just means nothing happens here, falling
// back to the plain hint below rather than guessing. Returns the
// recovered file's basename on success, or null if there was nothing to
// act on (no address found in the stack, or no matching file on disk).
function attemptSessionAutoRecovery(err) {
  const stack = (err && err.stack) || '';
  const addressMatch = SIGNAL_ADDRESS_FROM_STACK.exec(stack);
  if (!addressMatch) return null;
  return renameCorruptedSessionFile(`session-${addressMatch[1]}.json`, 'the next reconnect will start a fresh handshake with this one peer.');
}

// Same "<user>.<device>" address shape SIGNAL_ADDRESS_FROM_STACK reads out
// of a crash's stack trace, computed directly from a JID instead - for the
// CIPHERTEXT case below, which never crashes (Baileys catches the
// decryption failure internally - see decode-wa-message.js's own catch
// block), so there's no stack trace to read one out of in the first
// place. Mirrors Baileys' own jidToSignalProtocolAddress() exactly (see
// node_modules/@whiskeysockets/baileys/lib/Signal/libsignal.js: `new
// libsignal.ProtocolAddress(user, device || 0)`, whose `.toString()` is
// verified to produce this same "<user>.<device>" string) - that's the
// literal key Baileys persists the session under, so computing it
// ourselves from the sender's JID is enough to land on the exact right
// file without needing Baileys to tell us. Returns null for a JID that
// doesn't even parse (shouldn't happen for a real message's own
// msg.key.participant).
function signalAddressForJid(jid) {
  const decoded = jidDecode(jid);
  if (!decoded || !decoded.user) return null;
  return `${decoded.user}.${decoded.device || 0}`;
}

// groupId-independent (a Signal session is per-DEVICE, not per-group) count
// of CONSECUTIVE undecryptable messages from each sender JID since their
// last successfully-decrypted one - see handleMessage's messageStubType
// CIPHERTEXT handling, the only reader/writer. In-memory only, like the
// other pure runtime state in this file - a restart just starts counting
// from 0 again, which is fine: the threshold is about catching a session
// that's STILL broken after several real-world attempts, not about
// surviving a restart.
const ciphertextFailureCounts = new Map();

// Senders for whom CIPHERTEXT_RECOVERY_THRESHOLD has already been reached
// once AND the rename attempt found nothing left to act on (the file was
// already gone - i.e. a PRIOR streak already tried this exact fix and it
// didn't actually re-establish a session, so the same failure just keeps
// recurring). Real bug report: without this, handleCiphertextStatus logged
// a full diagnostic line for literally every single subsequent failed
// message forever - accurate, but pure noise once we already know the
// one automatic fix available has been tried and the session is still
// stuck (nothing short of a manual re-link - see the README - will change
// that). Same "warn once per condition, not every tick" reasoning as e.g.
// autoNewlistScheduler's own warnUnparseableTimeOnce, just keyed by
// sender instead of by group. Cleared the moment any message from that
// sender decrypts successfully (see resetCiphertextFailureCount) - a
// genuinely fresh problem, or the SAME sender after a manual re-link, logs
// at full volume again from scratch.
const ciphertextRecoveryExhausted = new Set();

// Called for every message from `jid` that DID decrypt successfully -
// clears any accumulated CIPHERTEXT failure streak, so an isolated blip
// (one dropped message in an otherwise healthy session) never slowly
// creeps toward CIPHERTEXT_RECOVERY_THRESHOLD purely from unrelated,
// long-ago failures. Also lifts the "already exhausted, stay quiet" state
// above, since a successful decrypt is proof the session is healthy again.
function resetCiphertextFailureCount(jid) {
  if (ciphertextFailureCounts.has(jid)) ciphertextFailureCounts.delete(jid);
  if (ciphertextRecoveryExhausted.has(jid)) ciphertextRecoveryExhausted.delete(jid);
}

// Called for every message from `jid` that FAILED to decrypt
// (messageStubType CIPHERTEXT), UNLESS ciphertextRecoveryExhausted already
// has `jid` (see handleCiphertextStatus, which skips calling this at all
// in that case - nothing left to attempt). Counts consecutive failures for
// that one sender and, once CIPHERTEXT_RECOVERY_THRESHOLD is reached,
// auto-renames their session file via renameCorruptedSessionFile - the
// same fix a human would otherwise have to apply by hand from the
// README's Troubleshooting section. Deliberately NOT triggered on the
// very first failure: Baileys already auto-requests a resend for every
// CIPHERTEXT message on its own (see sendRetryRequest in
// messages-recv.js), which resolves the ordinary transient case without
// any of this - forcing a full fresh handshake is a bigger hammer, only
// worth reaching for once that built-in retry has clearly stopped
// helping.
//
// Returns `{ reachedThreshold, recoveredFile }`: `reachedThreshold` is
// true only on the ONE call per streak that actually attempted recovery
// (regardless of whether it found a file to rename) - the caller uses
// this to decide whether to mark the sender ciphertextRecoveryExhausted.
// `recoveredFile` is the renamed file's basename, or null if the
// threshold hasn't been reached yet, or was reached but there was nothing
// to rename (already gone from an earlier attempt).
function recordCiphertextFailureAndMaybeRecover(jid) {
  const count = (ciphertextFailureCounts.get(jid) || 0) + 1;
  if (count < CIPHERTEXT_RECOVERY_THRESHOLD) {
    ciphertextFailureCounts.set(jid, count);
    return { reachedThreshold: false, recoveredFile: null };
  }

  ciphertextFailureCounts.delete(jid); // reset regardless of outcome - don't re-attempt every single message from here on if the file's simply gone already
  const address = signalAddressForJid(jid);
  const recoveredFile = address
    ? renameCorruptedSessionFile(
        `session-${address}.json`,
        'the next message from this sender will start a fresh handshake instead of repeating the same decryption failure.'
      )
    : null;
  return { reachedThreshold: true, recoveredFile };
}

// Tracks/reacts to Signal decrypt health for EVERY incoming message,
// regardless of chat type. Deliberately called from the messages.upsert
// listener itself (below), NOT from inside handleMessage - handleMessage
// returns immediately for anything that isn't a group chat (see its own
// "only moderate group chats" check), but a decrypt failure can happen for
// ANY chat Baileys delivers an event for, including the account's own
// self pn<->lid "peer" exchanges, which have no groupId at all. Real bug
// report: an earlier version of this lived inside handleMessage, so a
// self-peer CIPHERTEXT (a real production log showed exactly this -
// address matching the bot's OWN lid from creds.json, not a contact's)
// silently bailed out at that very same check before ever reaching it,
// making the whole feature dead code for the one case that actually
// needed it.
//
// A message that failed to decrypt (messageStubType CIPHERTEXT) looks
// IDENTICAL to a harmless reaction or protocol message otherwise - both
// have no real msg.message - which is why this, not handleMessage's own
// `!msg.message` check, is the one place that actually tells them apart.
//
// By the time this fires, Baileys has ALREADY auto-requested a resend
// from the sender's own phone (see node_modules/@whiskeysockets/baileys/
// lib/Socket/messages-recv.js's sendRetryRequest) - that alone fixes the
// ordinary one-off case, so recordCiphertextFailureAndMaybeRecover only
// actually forces a fresh handshake once CIPHERTEXT_RECOVERY_THRESHOLD
// consecutive failures have piled up for this one sender (see its own
// doc comment for why not on the very first failure).
//
// A GROUP chat's logging/recovery stays scoped to ALLOWED_GROUPS, same
// "two deployments sharing one WhatsApp account both see every group's
// traffic regardless of either one's own configured groups" reasoning as
// the DEBUG log in handleMessage. A NON-group chat (the self pn<->lid
// case, or an actual DM) has no groupId to scope by at all, and - per the
// README's "Running more than one deployment" section - each deployment's
// own Signal session state is never actually shared with another
// deployment anyway, even when they share one WhatsApp account, so it's
// always handled regardless of ALLOWED_GROUPS.
function handleCiphertextStatus(msg) {
  const senderJid = msg.key.participant || msg.key.remoteJid;
  if (!senderJid) return;

  if (msg.messageStubType !== proto.WebMessageInfo.StubType.CIPHERTEXT) {
    resetCiphertextFailureCount(senderJid); // decrypted fine (even if content-less, e.g. a reaction) - any earlier failure streak for this sender is over
    return;
  }

  const groupId = msg.key.remoteJid;
  const isGroupChat = Boolean(groupId && groupId.endsWith('@g.us'));
  if (isGroupChat && !ALLOWED_GROUPS.includes(groupId)) return;

  // Already tried the one automatic fix available for this sender, and it
  // didn't actually clear the problem (see ciphertextRecoveryExhausted's
  // own doc comment) - every message after that point is the SAME already-
  // reported failure, not new information, so stay quiet rather than
  // logging it again. A manual re-link (or the sender's own session
  // spontaneously recovering) is what lifts this, via
  // resetCiphertextFailureCount on the next successful decrypt.
  if (ciphertextRecoveryExhausted.has(senderJid)) return;

  const chatDescription = isGroupChat ? ` in ${groupId}` : " (not a group chat - likely the account's own self pn<->lid session)";
  const { reachedThreshold, recoveredFile } = recordCiphertextFailureAndMaybeRecover(senderJid);

  if (!reachedThreshold) {
    console.log(
      `[bot] Couldn't decrypt a message from ${senderJid}${chatDescription} - a Signal session desync for that sender. Baileys already auto-requested a resend; if it doesn't come through on its own, ask them to send it again. (see the README's "Running more than one deployment"/Troubleshooting sections if this keeps happening for the same person).`
    );
    return;
  }

  ciphertextRecoveryExhausted.add(senderJid); // whether or not a file was actually found below, this is everything automatic recovery can do - further failures for this sender go quiet until a success resets it
  console.log(
    recoveredFile
      ? `[bot] Couldn't decrypt a message from ${senderJid}${chatDescription} - a Signal session desync for that sender. Auto-recovered by renaming ${recoveredFile} after repeated failures from this sender. (see the README's "Running more than one deployment"/Troubleshooting sections if this keeps happening for the same person).`
      : `[bot] Still can't decrypt messages from ${senderJid}${chatDescription} after already attempting auto-recovery (no session file was left to rename - a prior attempt already tried this) - the session is likely stuck and needs a manual re-link to actually fix (see the README's "Running more than one deployment"/Troubleshooting sections). Further failures from this sender won't be logged again until one succeeds.`
  );
}

function logSessionDesyncHintIfMatched(err) {
  if (!sessionDesyncMatch(err)) return;
  const recoveredFile = attemptSessionAutoRecovery(err);
  if (recoveredFile) {
    console.error(
      `[bot] This was a corrupted WhatsApp session (Signal protocol state desync) for one specific peer - already auto-recovered by renaming ${recoveredFile}, so the upcoming restart should come back clean. If the exact same crash repeats anyway, see the README's "Running more than one deployment"/Troubleshooting sections for the full manual fix.`
    );
  } else {
    console.error(
      '[bot] This looks like a corrupted WhatsApp session (Signal protocol state desync) - restarting will NOT fix it on its own, the same crash will repeat. Auto-recovery couldn\'t identify which session file to fix (see the stack trace above) - see the README\'s "Running more than one deployment"/Troubleshooting sections: pm2 stop this deployment, rename (don\'t delete outright) its auth_info folder, pm2 restart, then scan the fresh QR code shown in pm2 logs.'
    );
  }
}

// Last-resort safety net. Without these, a single unexpected rejection or
// thrown error ANYWHERE (e.g. a reconnect attempt failing right after the
// host machine wakes from sleep, before its network is back up) crashes the
// whole process on modern Node - and since nothing here restarts it, the
// bot just stays dead until a human notices. We log loudly and exit(1)
// rather than trying to limp on with potentially-corrupted state; if you
// run this under pm2 (see ecosystem.config.js/README - `pm2 start
// ecosystem.config.js`), pm2's autorestart brings it straight back up
// within a few seconds. Without a process supervisor like pm2, an exit
// here is still final - it just fails loudly in the logs instead of
// silently, which is the best a single Node process can do for itself.
process.on('unhandledRejection', (err) => {
  console.error('[bot] Unhandled promise rejection - exiting so a process supervisor (e.g. pm2) can restart cleanly:', err);
  logSessionDesyncHintIfMatched(err);
  process.exit(1);
});
process.on('uncaughtException', (err) => {
  console.error('[bot] Uncaught exception - exiting so a process supervisor (e.g. pm2) can restart cleanly:', err);
  logSessionDesyncHintIfMatched(err);
  process.exit(1);
});

// Holds whatever socket start() most recently created, so the module-scope
// last-seen-status interval below (which lives outside start() so it isn't
// recreated - and stacked - on every reconnect) always has a live socket to
// use. Guard against null in the interval callback: it's briefly null while
// a fresh connection is being established after a reconnect.
let currentSock = null;

// Reconnect backoff state (see scheduleReconnect() below). Deliberately
// module-scope, not local to start() - it needs to persist and accumulate
// across repeated failed reconnect attempts, and reset only once a
// connection actually succeeds.
let reconnectAttempts = 0;
let reconnectTimer = null;
const MAX_RECONNECT_DELAY_MS = 30000;

// Resolves/rejects an in-flight on-demand history request (see !resync in
// commands/resync.js and resyncGroupHistory() below) keyed by the id of
// the request message fetchMessageHistory() itself sent - WhatsApp's own
// phone-side response echoes that same id back as peerDataRequestSessionId
// on the resulting 'messaging-history.set' event, which is the only way to
// match that event back to the specific fetchMessageHistory() call that
// triggered it (Baileys fires 'messaging-history.set' for every kind of
// history sync, not just ones we asked for ourselves).
const pendingHistoryRequests = new Map(); // msgId -> (messages: WAMessage[]) => void

// The other half of what finally made !resync's on-demand requests
// actually get a response: a real console trace showed the linked phone
// replying with a Signal-session "retry" (an ordinary, expected hiccup -
// the same kind of thing attemptSessionAutoRecovery below already handles
// for INCOMING messages) for the exact message id fetchMessageHistory()
// had just sent, followed by Baileys logging "recv retry request, but
// message not available" and giving up - because Baileys' own retry
// mechanism depends entirely on the `getMessage` callback in
// makeWASocket()'s config (DEFAULT_CONNECTION_CONFIG's own default is
// `async () => undefined`, i.e. "never anything to resend") to look back
// up what it just sent, and this bot never provided one. The phone's
// retry request then had nothing decryptable to actually act on, so it
// never got anywhere close to answering - indistinguishable, from
// everywhere else in this codebase, from the phone being genuinely
// unreachable. Deliberately narrow: caches ONLY the on-demand history
// request messages this bot itself sends (see fetchOnDemandHistoryPage()
// below, which populates and clears this), not a general-purpose "resend
// any message" cache - !resync is the only thing this bot ever sends that
// plausibly needs a retry to actually succeed.
const pendingHistoryRequestMessages = new Map(); // msgId -> proto.IMessage

// Diagnostic only - counts raw 'append' (offline-queue redelivery)
// messages.upsert events Baileys actually fires between
// receivedPendingNotifications going false and true on a given reconnect,
// so the console shows whether WhatsApp redelivered anything at all for an
// outage, rather than that being indistinguishable from "it redelivered
// them but something downstream silently ate them." Reset at the start of
// each reconnect's backlog sync; logged once it completes.
let pendingAppendCount = 0;

// How much of a message's text the "[debug] incoming message" log (see
// handleMessage below) previews before truncating with a "(+N more
// chars)" marker - keeps one unusually long message (a pasted !update
// list, a wall-of-text spam message) from pushing the rest of that line
// off-screen, while still showing enough to recognize what it was.
const DEBUG_TEXT_PREVIEW_LENGTH = 150;

// Whether this file is actually the process entry point (`node index.js`,
// including under pm2) rather than require()'d by a test file - every
// e2e test requires index.js as a module to drive it against a FAKE
// Baileys socket with no real underlying OS handle (see
// test/e2e.test.js's own comment on why it injects a fake
// @whiskeysockets/baileys before requiring index.js). Used below to
// decide whether the reconnect timer is allowed to keep the process
// alive on its own.
const isMainModule = require.main === module;

// Schedules a reconnect after an exponential-backoff delay (1s, 2s, 4s, ...
// capped at MAX_RECONNECT_DELAY_MS), instead of retrying instantly. This
// matters most right after the host machine wakes from sleep: the network
// interface (Wi-Fi association, DHCP, DNS) often isn't fully back for a few
// seconds, so an immediate retry is likely to fail too - a tight instant-
// retry loop just hammers both the network and WhatsApp's servers with
// back-to-back connection attempts instead of giving things a moment to
// settle. `start()`'s own rejection is caught here (not left unhandled),
// and a failed attempt reschedules itself with the next backoff step -
// this is what actually keeps the bot trying to reconnect indefinitely
// instead of dying on the first failed attempt. The reconnectTimer guard
// prevents multiple overlapping reconnect chains from stacking up if
// several 'close' events fire in a burst (e.g. Wi-Fi flapping while it
// reassociates after wake).
function scheduleReconnect() {
  if (reconnectTimer) return; // a reconnect is already queued - don't stack another
  const delay = Math.min(MAX_RECONNECT_DELAY_MS, 1000 * 2 ** reconnectAttempts);
  reconnectAttempts += 1;
  console.log(`[bot] Reconnecting in ${Math.round(delay / 1000)}s (attempt ${reconnectAttempts})...`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    start().catch((err) => {
      console.error('[bot] Reconnect attempt failed:', err.message);
      scheduleReconnect();
    });
  }, delay);
  // Real bug report: a FRESH process (just launched to scan a new QR
  // code) that hits an immediate close - e.g. the normal "515 restart
  // required" WhatsApp sends right after a successful first-time pairing
  // scan - used to silently die right here instead of actually
  // reconnecting a second later. The comment this replaces claimed
  // unref()'ing "has no effect on the deployed bot" - wrong: in real
  // production, the ONLY thing keeping the process alive at all is the
  // live WebSocket connection itself (a real OS-level handle); every
  // OTHER timer in this file (see e.g. the last-seen-status interval
  // below) is unref'd too, on the same assumption. The instant the
  // socket closes, NOTHING is left ref'd except this timer - so
  // unref'ing it too left a dead silence: Node sees an empty event loop
  // and exits immediately, without ever waiting the 1s for this to fire,
  // dropping the operator straight back to their shell prompt with no
  // further log output and no actual reconnect. This was never a problem
  // once a connection had been open at least once and other work was
  // still in flight at the moment of a later disconnect (which is why it
  // went unnoticed in ongoing operation) - but a dead certainty on a
  // fresh start with nothing else happening yet.
  //
  // Only unref'd when require()'d by a test (isMainModule false - see its
  // own doc comment above) - every e2e test drives this against a FAKE
  // socket with no real underlying OS handle at all, so unref'ing here is
  // what lets `node --test` exit cleanly once its tests finish, exactly
  // the original comment's "tests" case. The real, directly-run process
  // needs the opposite: this timer MUST be able to keep the event loop
  // alive on its own through a gap with no live socket, which is the
  // whole point of a reconnect timer in the first place.
  if (isMainModule) return;
  if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
}

// Cross-checks a 'notify'-tagged message against its OWN timestamp before
// trusting it as genuinely live - see LIVE_MESSAGE_MAX_AGE_MS's doc comment
// (lib/config.js) for the real bug this guards against: WhatsApp/Baileys
// occasionally redelivers (or relabels) an already-handled message as
// 'notify' well after the fact, making the bot fully "wake up" and respond
// to something long since resolved, sometimes hours later. A genuinely
// live message is never more than a few seconds old by the time it reaches
// here, so anything older than LIVE_MESSAGE_MAX_AGE_MS gets treated as if
// it had arrived 'append' instead - the same conservative, quiet,
// self-service-commands-only handling a real offline-backlog redelivery
// already gets (see handleMessage's catch-up gate below), rather than the
// full live pipeline (reactions, natural-language interpretation, replies,
// list reposts) firing for something that isn't actually current anymore.
// 'append' is passed through unchanged - it's already the conservative
// path, and messageTimestamp on a genuine backlog redelivery is expected
// to be old, so there's nothing to cross-check there. No usable timestamp
// at all (missing/zero - toNumber() defaults to 0, see Baileys' own
// generics.js) leaves `type` as given rather than guessing either way.
function effectiveUpsertType(msg, type) {
  if (type !== 'notify') return type;
  const timestampSeconds = toNumber(msg.messageTimestamp);
  if (!timestampSeconds) return type;
  const ageMs = Date.now() - timestampSeconds * 1000;
  return ageMs > LIVE_MESSAGE_MAX_AGE_MS ? 'append' : type;
}

// groupId -> { msg, senderId, senderName } for the single most recently
// processed LIVE ('notify') message in that group - see handleMessage's
// population of this and handleMessageEdit below, which is the only
// reader. Deliberately just the one most recent message, not a history:
// this is what lets "someone edited their message" actually work (see
// handleMessageEdit's doc comment) - a WhatsApp edit-notification event
// carries neither the sender's pushName nor (crucially) a `type` of its
// own to compare against, so this cache is what makes "is this edit for
// the thing I'd actually let get reprocessed" answerable at all, and
// "editing anything other than your own last message isn't supported" is
// the same deliberately narrow, single-level scope store.js's own undo
// mechanism already commits to (see its file-level comment) - reusing
// that scope here, rather than inventing a deeper one, is what keeps
// undo-then-reprocess actually SAFE to do automatically (see
// handleMessageEdit). In-memory only, like reconnectAttempts/the other
// pure runtime state in this file - doesn't survive a restart, but the
// window where that would actually matter (a message edited in the
// instant before a restart) is vanishingly narrow.
const lastLiveMessageByGroup = new Map();

// Handles ONE entry of Baileys' 'messages.update' event - the channel a
// message EDIT (not a brand new message) arrives on, entirely separate
// from 'messages.upsert' (see effectiveUpsertType above, which only ever
// sees genuinely new messages). `key` identifies which message was
// edited (same id as when it first arrived - WhatsApp edits are
// in-place, not a new message); `update.message.editedMessage.message`
// is the NEW content, in the exact same shape getMessageText() already
// knows how to read off a normal message. Anything else in `update`
// (delivery receipts, a reaction being added, ...) has no
// `editedMessage` and is silently ignored - this function only exists
// for edits.
//
// Real bug this fixes: without this, editing a message the bot already
// acted on does nothing at all - the bot only ever saw (and acted on)
// the ORIGINAL text, and has no way to know it was corrected afterward.
// Per the user's own request: an edit should UNDO whatever the original
// processing of that exact message changed (if anything - plenty of
// messages, e.g. an unrecognized typo, change nothing at all) and then
// process the edited text as if it had just arrived live.
//
// Deliberately narrow: only the group's single most recently seen LIVE
// message (see lastLiveMessageByGroup above) is eligible. Editing
// anything else - an older message, or one from a different group/chat -
// is silently ignored (just logged) rather than attempted, because
// safely reversing "whatever THIS specific message did" requires it to
// still be the CURRENT undo target (store.js's undo is single-level, not
// a per-message history - see its file-level comment); if something else
// has changed the group's state since, blindly restoring an older
// snapshot would wipe that out too, which is worse than not reprocessing
// the edit at all.
async function handleMessageEdit(sock, key, update) {
  const editedMessage = update && update.message && update.message.editedMessage && update.message.editedMessage.message;
  if (!editedMessage) return; // not an edit - some other kind of update (a delivery receipt, a reaction, ...)

  const groupId = key.remoteJid;
  if (!groupId || !groupId.endsWith('@g.us')) return; // only group chats are moderated at all
  if (key.fromMe) return; // same "ignore our own messages" rule as a fresh message
  if (ALLOWED_GROUPS.length && !ALLOWED_GROUPS.includes(groupId)) return;

  const cached = lastLiveMessageByGroup.get(groupId);
  if (!cached || cached.msg.key.id !== key.id) {
    console.log(
      `[bot] Ignored an edit in ${groupId} to a message that isn't the most recent one I saw - only the very last live message in a group can be edited-and-reprocessed (see the README's "Editing a message" section).`
    );
    return;
  }

  // Undo whatever the ORIGINAL processing of this exact message changed,
  // if anything - only safe because the check just above confirms this is
  // still the group's single most recent live message, i.e. nothing else
  // has happened since that a blind restore could clobber. Reprocessing
  // dispatches through the exact same permission-checked handlers a fresh
  // message would (see below) - an edit into an admin-only command from a
  // non-admin still gets refused exactly as if it had been typed fresh,
  // so this can never be used to bypass anything.
  const undoEntry = getUndoSnapshot(groupId);
  if (undoEntry && undoEntry.sourceMessageId === key.id) {
    restoreUndoableState(groupId, undoEntry.snapshot);
  }

  // Reprocess as if the edited text had just arrived live. Re-using the
  // cached msg (rather than only `update`) is what supplies pushName and
  // every other field getMessageText()/handleMessage() expect that a bare
  // 'messages.update' payload doesn't carry - only `message` (the actual
  // content) and `messageTimestamp` genuinely change on an edit.
  const editedMsg = {
    ...cached.msg,
    message: editedMessage,
    messageTimestamp: toNumber(update.messageTimestamp) || cached.msg.messageTimestamp,
  };
  await handleMessage(sock, editedMsg, 'notify');
}

// Greets whoever just joined a moderated group - see welcome.js for the
// per-group on/off toggle (!welcome, ON by default) and Baileys'
// 'group-participants.update' event (registered in start() below) for
// where `update` (an { id, author, participants, action } object) comes
// from. Only `action === 'add'` is a join - 'remove'/'promote'/'demote'
// fire the same event for leaving/admin changes, which this ignores
// entirely (no message, nothing recorded).
//
// `participants` can hold more than one JID at once - WhatsApp batches
// several people joining together (an admin adding a few people in one
// go, or a burst of invite-link joins) into a single event - so this
// sends ONE combined, tagged welcome covering everyone in the batch,
// rather than one message per person.
async function handleGroupParticipantsUpdate(sock, update) {
  const { id: groupId, action, participants } = update;
  if (action !== 'add') return; // only a join is welcomed - not a remove/promote/demote
  if (!groupId || !groupId.endsWith('@g.us')) return; // only group chats are moderated at all
  if (ALLOWED_GROUPS.length && !ALLOWED_GROUPS.includes(groupId)) return;
  if (!welcome.isEnabled(groupId)) return;

  // The bot's own account shows up in `participants` too, the moment it's
  // first added to a group (it's "joining" right along with everyone
  // else in that same event) - filtered out so it never welcomes itself.
  // Same three-candidate comparison messageMentionsBot() (below) already
  // needs, for the same classic-JID-vs-LID reason - including the
  // self-learned getKnownBotLid() fallback, for a connection where
  // sock.user.lid itself hasn't populated yet - see that function's own
  // doc comment.
  const botJids = [sock?.user?.id, sock?.user?.lid, getKnownBotLid(groupId)].filter(Boolean).map(normalizeJid);
  const newcomers = (participants || []).filter((jid) => !botJids.includes(normalizeJid(jid)));
  if (!newcomers.length) return;

  // Deliberately points people at typing their own NAME along with the
  // command (e.g. "!in John"), rather than the bare "!in" shortcut that
  // signs someone up under whatever their WhatsApp push name happens to
  // be - a fresh member's push name is often a nickname, emoji, or
  // something that doesn't read well on the posted list, so a real name
  // typed up front keeps the list itself tidy from the start. Also
  // written as if natural-language commands are definitely on (no "if
  // this group has it turned on" hedge) - a deliberate simplification;
  // in a group where !ai is actually off, that one sentence just won't
  // do anything if followed, same as any other unrecognized mention.
  const tags = newcomers.map((jid) => `@${jid.split('@')[0]}`).join(' ');
  const text =
    `👋 Welcome, ${tags}!\n\n` +
    `I'm Snoopy, running the signup list here. Type ${COMMAND_PREFIX}in followed by your name to join the next social - e.g. ${COMMAND_PREFIX}in John - or just @-mention me and tell me, like "add John". ${COMMAND_PREFIX}out <name> to leave, ${COMMAND_PREFIX}paid once you've paid up. ${COMMAND_PREFIX}help any time for the full rundown.\n\n` +
    `Here's the current list:\n\n${formatList(groupId)}`;

  try {
    await sock.sendMessage(groupId, { text, mentions: newcomers });
  } catch (err) {
    console.error(`[bot] Failed to send the welcome message in ${groupId}:`, err.message);
  }
}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  // fetchLatestBaileysVersion() returns a version baked into Baileys' own
  // source rather than asking WhatsApp, so it can go stale and get the
  // connection rejected with statusCode 405 ("Connection Failure") -
  // fetchLatestWaWebVersion() reads the real current version straight from
  // web.whatsapp.com instead. See WhiskeySockets/Baileys#2943.
  const { version } = await fetchLatestWaWebVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger: P({ level: BAILEYS_LOG_LEVEL }),
    // We handle QR display ourselves below via the connection.update event.
    printQRInTerminal: false,
    // Baileys' own default (not DEFAULT_CONNECTION_CONFIG's permissive
    // () => true, but a stricter override in Socket/index.js tied to the
    // syncFullHistory flag, which this bot deliberately leaves off)
    // silently discards EVERY history-sync notification unless
    // syncFullHistory is set - including the response to this bot's OWN
    // on-demand fetchMessageHistory() request from !resync (see
    // resyncGroupHistory() below), which otherwise times out with zero
    // trace even though the linked phone genuinely answered. Only
    // ON_DEMAND is let through here - RECENT/FULL/INITIAL_BOOTSTRAP/
    // PUSH_NAME stay suppressed, same as before, so a fresh pairing still
    // doesn't auto-download the whole chat history.
    shouldSyncHistoryMessage: (msg) => msg.syncType === proto.Message.HistorySyncNotification.HistorySyncType.ON_DEMAND,
    // Lets a Signal-session retry for one of !resync's own on-demand
    // history requests actually succeed - see pendingHistoryRequestMessages'
    // own doc comment above for why this bot needs this at all (Baileys'
    // default is `async () => undefined`, i.e. never anything to resend).
    getMessage: async (key) => pendingHistoryRequestMessages.get(key.id),
  });

  currentSock = sock;

  sock.ev.on('creds.update', saveCreds);

  // The response half of fetchMessageHistory() (see resyncGroupHistory()
  // below, used by !resync in commands/resync.js) - Baileys fires this for
  // EVERY kind of history sync (initial pairing bootstrap, the periodic
  // "recent"/"full" syncs, on-demand ones like ours), so this only reacts
  // to the ON_DEMAND syncType, and only when its peerDataRequestSessionId
  // matches something we're actually still waiting on (see
  // pendingHistoryRequests' own doc comment above) - any other history
  // sync notification is silently ignored here, exactly as before this
  // feature existed.
  sock.ev.on('messaging-history.set', ({ syncType, messages, peerDataRequestSessionId }) => {
    if (syncType !== proto.HistorySync.HistorySyncType.ON_DEMAND) return;
    const resolve = pendingHistoryRequests.get(peerDataRequestSessionId);
    // Diagnostic only - !resync timing out ("couldn't reach the linked
    // phone") is ambiguous between two very different causes: the phone
    // genuinely never answered, or it DID answer but this peerDataRequest-
    // SessionId didn't match anything in pendingHistoryRequests (which
    // would mean the id correlation this feature relies on - unverified
    // against a real WhatsApp server, since Baileys' own request protobuf
    // has no explicit "session id" field we set ourselves - is wrong, and
    // EVERY !resync would time out regardless of the phone). This line
    // tells the two apart: it fires on every on-demand response Baileys
    // delivers, matched or not, whereas the resync timeout path never
    // knows a response arrived at all.
    console.log(`[bot] Received an on-demand history response (${(messages || []).length} message(s), session ${peerDataRequestSessionId}) - ${resolve ? 'matched a pending !resync request' : 'did NOT match any pending request (see fetchOnDemandHistoryPage\'s own request-id logging)'}.`);
    if (!resolve) return;
    pendingHistoryRequests.delete(peerDataRequestSessionId);
    resolve(messages || []);
  });

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr, receivedPendingNotifications } = update;

    // Baileys emits this as its own standalone connection.update - false
    // right as a connection attempt starts (fresh login or reconnect
    // alike), true once WhatsApp confirms every message queued while the
    // bot was offline has been fully redelivered. Forwarded to
    // lib/catchUpQueue.js so it knows when it's actually safe to flush a
    // batched catch-up summary, instead of just guessing "done" from a
    // few seconds of silence - see that file's setBacklogSynced() for why
    // that guess alone could split one reconnect's backlog into two
    // separate summary messages.
    if (receivedPendingNotifications === false) {
      pendingAppendCount = 0;
      catchUpQueue.setBacklogSynced(false);
    } else if (receivedPendingNotifications === true) {
      console.log(`[bot] WhatsApp backlog sync complete - ${pendingAppendCount} offline message(s) redelivered this reconnect.`);
      catchUpQueue.setBacklogSynced(true);
    }

    if (qr) {
      console.log('\n[bot] Scan this QR code with WhatsApp (Linked Devices > Link a Device):\n');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      // A real, successful connection - reset the backoff so the NEXT time
      // this drops (e.g. another sleep/wake cycle), reconnecting starts
      // fresh at a 1s delay again rather than picking up wherever a much
      // earlier, unrelated run of failures left off.
      reconnectAttempts = 0;
      console.log('[bot] Connected to WhatsApp.');
      // Picks back up any catch-up summary batch that was left buffered
      // without a working socket - either loaded from disk at process
      // startup (a previous run was killed/restarted before it could send),
      // or left over from a flush attempt that found no live connection
      // (see lib/catchUpQueue.js's flush()). Safe to call on every
      // (re)connect, including ones with nothing pending.
      catchUpQueue.resumePendingFlushes(() => currentSock);
      if (LAST_SEEN_STATUS_ENABLED) {
        // Refresh immediately on every (re)connect rather than waiting up
        // to LAST_SEEN_STATUS_INTERVAL_MS for the next timer tick below -
        // otherwise the About text could sit stale for minutes right after
        // a reconnect, which is exactly when it's most useful to be current.
        updateLastSeenStatus(sock);
      }
      if (!ALLOWED_GROUPS.length) {
        console.log(
          '[bot] ALLOWED_GROUPS is not set - the bot will log group JIDs it sees but will not moderate any group yet.'
        );
        console.log('[bot] Send any message in the target group, then check the logs for its JID.');
      } else {
        console.log('[bot] Moderating groups:', ALLOWED_GROUPS.join(', '));
      }
    }

    if (connection === 'close') {
      // Clear currentSock immediately - this socket is dead either way, and
      // we'd rather the last-seen-status interval (see below) skip a beat
      // than try to send through a closed connection.
      currentSock = null;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      console.log('[bot] Connection closed.', { statusCode, loggedOut });
      if (loggedOut) {
        console.log('[bot] Session logged out. Delete the auth_info folder/volume and re-scan the QR code to relink.');
      } else {
        // Backoff + error handling lives in scheduleReconnect() - a bare
        // `start()` here would leave any reconnect failure (e.g. the
        // network not being back yet right after the host wakes from
        // sleep) as an unhandled promise rejection, which crashes the
        // whole process on modern Node with nothing left to bring it back.
        scheduleReconnect();
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    // 'notify' = a genuinely live, just-arrived message. 'append' = WhatsApp
    // redelivering a message from its server-side offline queue because
    // this device (the bot) was disconnected when it first arrived - see
    // node.attrs.offline in Baileys' messages-recv.js, which is what
    // decides between the two. Both are let through here; handleMessage
    // itself is what treats 'append' far more conservatively (see below).
    if (type !== 'notify' && type !== 'append') return;
    if (type === 'append') pendingAppendCount += messages.length;

    for (const msg of messages) {
      try {
        handleCiphertextStatus(msg); // every chat type, not just groups - see its own doc comment for why this can't live inside handleMessage
        await handleMessage(sock, msg, effectiveUpsertType(msg, type));
      } catch (err) {
        console.error('[bot] Error handling message:', err);
      }
    }
  });

  // A message EDIT, not a new message - see handleMessageEdit's own doc
  // comment above for the full mechanism (undo-then-reprocess) and why
  // it's deliberately scoped to only the group's single most recent live
  // message.
  sock.ev.on('messages.update', async (updates) => {
    for (const { key, update } of updates) {
      try {
        await handleMessageEdit(sock, key, update);
      } catch (err) {
        console.error('[bot] Error handling message edit:', err);
      }
    }
  });

  // Fires for every membership/admin-status change in a group - joins,
  // leaves, promotions, demotions - see handleGroupParticipantsUpdate's own
  // doc comment for how it narrows this down to just "someone joined."
  sock.ev.on('group-participants.update', async (update) => {
    try {
      await handleGroupParticipantsUpdate(sock, update);
    } catch (err) {
      console.error('[bot] Error handling group-participants.update:', err);
    }
  });
}

// Whether `msg` either @-mentions the bot's own WhatsApp account OR is a
// WhatsApp "reply" (the quote-reply feature, not a mention token) to a
// message the bot itself previously sent - both count as the sender
// directly addressing the bot, and are the trigger condition for
// natural-language command interpretation (see lib/geminiCommand.js). A
// reply naturally follows on from whatever the bot just said, with no
// "@Snoopy" typed anywhere in it, so treating it as equivalent to an
// explicit mention lets a back-and-forth conversation (bot replies, sender
// taps Reply and types "remove me instead") work without re-mentioning the
// bot every single time - see getQuotedParticipant() (lib/helpers.js) for
// how the reply's original-sender JID is read. sock.user.id includes a
// device-id suffix (e.g. "1234567890:12@s.whatsapp.net") that neither
// mentionedJid nor a reply's quoted participant ever carry, hence the
// normalizeJid() on both sides.
//
// WhatsApp has two parallel addressing formats for the same account:
// the classic phone-number JID ("...@s.whatsapp.net", what sock.user.id
// always is) and the newer privacy "LID" JID ("...@lid", a different
// numeric ID for the same account). Which one a client puts in
// contextInfo.mentionedJid/contextInfo.participant depends on that
// group's/that sender's settings - some groups send the classic JID,
// others send the LID one. Baileys is SUPPOSED to expose the bot's own
// LID as sock.user.lid (populated after connecting, alongside
// sock.user.id), so both are checked here - comparing only sock.user.id
// would silently never match in LID-addressed groups, making the bot look
// unaddressed but never actually trigger.
//
// Real bug: sock.user.lid isn't always actually populated even in a group
// that's clearly LID-addressed (a real production log showed
// sock.user.lid staying undefined all connection long, while every
// mention/participant in that same group was a genuine "@lid" address) -
// so when sock.user.lid is missing, this also checks against
// lib/botIdentity.js's getKnownBotLid(groupId): the bot's own lid, as
// self-learned from its own OUTGOING messages in that group (see
// handleMessage's recordBotLid() call, right where a fromMe message is
// otherwise discarded) - confirmed directly from that same production log
// to be exactly what WhatsApp itself reports as the sender on any message
// the bot sends there. (An earlier version of this fix tried asking
// sock.groupMetadata() for the bot's own participant entry instead - that
// turned out to be unreliable in a fully lid-migrated group, where the
// participant list exposes everyone's lid but no longer a reliable
// phone-number cross-reference to match sock.user.id against, so "which
// participant is me" couldn't actually be determined that way.)
//
// `text` (optional - every real call site has it already computed, see
// each one's own scope) additionally catches a literal "@Snoopy" TYPED as
// plain text rather than a real, JID-based mention selected from
// WhatsApp's own contact picker - real bug report: some clients/typing
// patterns leave the "@Snoopy" the sender sees on screen as plain
// characters, with no actual mentionedJid/participant behind it at all,
// so the checks above never catch it even though the sender clearly meant
// to address the bot. See LITERAL_BOT_MENTION_REGEX's own doc comment
// (lib/helpers.js) for why this can never accidentally match a GENUINE
// mention's own raw text (which is always "@<phone number>", never the
// literal word "Snoopy"). Checked independently of `candidates` above
// (which needs a live, connected sock.user - this doesn't), so a literal
// mention still works even in the narrow window right after a fresh
// connection before that's populated.
//
// `groupId` (optional) is only needed for the getKnownBotLid() fallback
// above - every real call site already has it in scope (or, for the one
// call site before `groupId` itself is computed, the equivalent
// msg.key.remoteJid) except tests that don't care about this specific
// edge case, which can omit it and simply skip the fallback.
function messageMentionsBot(sock, msg, text, groupId) {
  const mentioned = getMentionedJids(msg);
  const quotedParticipant = getQuotedParticipant(msg);

  const candidates = [sock?.user?.id, sock?.user?.lid, groupId && getKnownBotLid(groupId)]
    .filter(Boolean)
    .map(normalizeJid);
  if (candidates.length) {
    if (mentioned.some((jid) => candidates.includes(normalizeJid(jid)))) return true;
    if (quotedParticipant && candidates.includes(normalizeJid(quotedParticipant))) return true;
  }

  return typeof text === 'string' && LITERAL_BOT_MENTION_REGEX.test(text);
}

// Shown for every @-mention that DOESN'T end in a confident, dispatched
// command - command 'none' (not list-related), confidence 'low' (a guess
// the model itself isn't sure of), or a failed/unparseable Gemini API call
// all collapse to this one plain reply rather than three different
// behaviors. Deliberately does NOT show a guessed !command (a previous
// version of this feature did, as a "did you want this?" confirmation) -
// showing a specific guess is itself a form of guessing, and a flat "I'm
// not capable of doing that" is a clearer signal to just rephrase or use
// the real command. See handleAiMention below for why this is ALWAYS sent in these
// cases rather than sometimes staying silent.
const AI_NOT_UNDERSTOOD_REPLY = `Ooh, that one's got me stumped! I'm not capable of doing that (shocking, I know) - try rephrasing, or use ${COMMAND_PREFIX}help (or ${COMMAND_PREFIX}admin) to see the exact commands I understand.`;

// Shown once, the FIRST time interpretMessage() (lib/geminiCommand.js)
// comes back timedOut for a live @-mention - see handleAiMention below,
// which then keeps silently retrying the SAME request in the background
// until it actually succeeds (or comes back with some other, non-timedOut
// outcome - a real error, a usable interpretation, etc.), rather than
// giving up and asking the sender to resend it. Real request: Gemini can
// just be slow sometimes, and the sender would rather wait than have to
// notice the bot gave up, re-read a "try again" reply, and retype the
// exact same message themselves. Deliberately brief and formal, no error
// detail dumped here (the real reason is still logged server-side on
// every individual failed attempt, for whoever's running the bot to
// notice if it never recovers) - the sender doesn't need the technical
// detail for something that isn't asking them to do anything.
function formatAiStillWorkingReply() {
  return "Still processing your request - this is taking longer than usual. No action needed; I'll post the result once it's done.";
}

// Shown instead of AI_NOT_UNDERSTOOD_REPLY specifically when
// interpretMessage() (lib/geminiCommand.js) genuinely failed to get a
// usable Gemini response at all (its `{ error }` shape - `{ message,
// code, status }`, a real thrown error, e.g. a misconfigured/invalid API
// key, a malformed request, a non-transient API failure) rather than
// Gemini answering but the request being too uncertain to act on. Real
// bug report: these two completely different situations - "I broke"
// versus "I don't understand you" - used to look IDENTICAL to the
// sender, hiding a genuine outage/misconfiguration behind a reply that
// reads like a user mistake. Includes the raw error text directly -
// unlike UNEXPECTED_ERROR_REPLY below, which deliberately hides internal
// detail for a command-handler crash, this is specifically Gemini's own
// reported reason, which is exactly what whoever's running the bot needs
// to diagnose it (e.g. recognizing a bad/expired API key at a glance)
// rather than having to go dig through server logs for it.
function formatAiErrorReply(error) {
  const statusLine = error.status ? `Gemini status: ${error.status}\n` : '';
  return `Ooh, hit a snag talking to Gemini:\n${SECTION_DIVIDER}\n${statusLine}Error message: ${error.message}\n\nTry again in a bit, or use typed commands - see ${COMMAND_PREFIX}help (or ${COMMAND_PREFIX}admin). Let an admin know if it keeps happening.`;
}

// Shown when a command handler (typed or AI-dispatched) throws instead of
// completing normally - a bug, a transient network failure talking to
// WhatsApp/Gemini, whatever. Without this, the sender previously just got
// silence: the error was only ever logged server-side (see the top-level
// try/catch around handleMessage() in start()'s messages.upsert listener),
// which is fine as a last-resort safety net for background/non-command
// processing, but leaves someone who typed a real command with no way to
// tell "the bot ignored me" apart from "the bot is broken right now."
// Deliberately vague about the cause (no stack trace/error message leaked
// into the group) - the real detail goes to the console for whoever's
// running the bot to investigate.
const UNEXPECTED_ERROR_REPLY = "Uh oh, tripped over my own paws there - something went wrong on my end handling that. Try again in a bit, and let an admin know if it keeps happening.";

// Handles a live, non-"!"-prefixed message that @-mentioned the bot, in a
// group that has !ai turned on (see the call site in handleMessage below
// for the other trigger conditions). Asks Gemini to interpret it as ONE OR
// MORE of MAPPABLE_COMMANDS (see lib/geminiCommand.js's RESPONSE_SCHEMA/
// SYSTEM_PROMPT "MULTIPLE ACTIONS" rules) - every command the bot has, no
// exceptions: the everyday commands, every admin list-management one
// (including !update, see that file's comment for how a pasted list is
// recognized), and !help/!admin. A single @-mention can bundle several
// distinct requests together (e.g. "start a new list for Sunday, cap it at
// 12, and add Derek/Ellen/Frank to it" is three separate requests), so
// interpretMessage() returns an ORDERED actions array, not
// just one - each item is judged and dispatched independently:
//  - No interpretation at all (a failed/unparseable API call), or the
//    array has no action with command !== 'none' and confidence 'high':
//    if the model returned at least one low-confidence action with a real
//    command and its own `question` (see RESPONSE_SCHEMA's doc comment in
//    lib/geminiCommand.js), reply with THAT question instead of guessing
//    or staying silent - telling the sender to reply to it (see
//    formatClarifyingQuestion below), which messageMentionsBot() already
//    treats as addressing the bot again, continuing the exchange with
//    `priorBotMessage` context (see handleAiMention below). No question
//    available, but the model DID mark the (sole) action 'none' with a
//    real `offTopicReply` (see RESPONSE_SCHEMA's doc comment in
//    lib/geminiCommand.js): reply with that instead, sent verbatim - a
//    genuine, direct response to whatever off-topic thing was actually
//    said, in Snoopy's own voice - rather than the generic "I'm not
//    capable of doing that", which reads oddly for ordinary small talk.
//    Neither a question nor an offTopicReply available falls back to the
//    plain AI_NOT_UNDERSTOOD_REPLY. Being @-mentioned always gets SOME
//    reply now either way - the sender should never be left wondering
//    whether the bot even saw their message, the same way an unrecognized
//    "!command" would previously just vanish with no feedback at all.
//    Gemini simply not responding in time (interpretation.timedOut - see
//    that function's own doc comment) is NOT one of the outcomes judged
//    here at all - see the retry loop right at the top of handleAiMention
//    below, which keeps calling interpretMessage() with the SAME request
//    until it stops timing out, after telling the sender once
//    (formatAiStillWorkingReply) that it's taking longer than usual. By
//    the time execution reaches this point, `interpretation` is always
//    either a genuine, non-timed-out result or a non-transient error.
//  - Each action with command !== 'none' and confidence 'high' dispatches
//    straight to the real command handler (commands/list.js or
//    commands/admin.js/etc.), exactly as if that !command had been typed -
//    reuses all of its existing validation/permission-checking/reply logic
//    rather than duplicating any of it here. This is what enforces "admin
//    commands only for admins": every admin-gated handler already checks
//    isGroupAdmin() itself and replies with the same "Only a group admin
//    can..." message it would give a non-admin's typed command, so a
//    non-admin @-mentioning an admin request gets that same refusal rather
//    than the action happening. Dispatched ONE AT A TIME, in the order
//    given (awaited in sequence, not in parallel) - later actions can
//    depend on earlier ones actually having happened first (e.g. an "in"
//    action adding people to a list a preceding "newlist" action just
//    created), and each already replies/reposts the
//    list on its own via `reply`/`postList` (same as if you'd typed each
//    command one after another yourself) - there's no separate combined
//    reply here.
//  - Any action with command 'none' or confidence 'low' inside an
//    otherwise-dispatchable batch is silently skipped if it has neither a
//    `question` nor an `offTopicReply` (same "never guess out loud"
//    philosophy as before), but a low-confidence action WITH a question,
//    or a 'none' action WITH an offTopicReply, gets its own follow-up
//    reply after the batch finishes (see the needsClarification/
//    offTopicReplies loops at the end of handleAiMention below) - e.g.
//    "Megan paid, and sign up the new guy" dispatches the "paid" half
//    and separately asks about the unclear "in" half, and "how do I make
//    a sandwich, also sign me up" dispatches the "in" half and separately
//    answers the sandwich question, rather than silently dropping either.
//    Only if EVERY action in the array is undispatchable does the whole
//    mention fall back to AI_NOT_UNDERSTOOD_REPLY/a clarifying
//    question/an offTopicReply per the bullet above.
// formatClarifyingQuestion moved to lib/helpers.js so commands/list.js can
// share it too, for its own "which one, though?" disambiguation prompts.

// Shared setup for a natural-language @-mention interpretation call -
// used by both handleAiMention (the live path, below) and
// handleAiMentionCatchUp (the offline-backlog path, further below), so
// the two stay in lockstep on exactly what context the model sees rather
// than risking them silently drifting apart.
//
// Async (unlike before) specifically to resolve non-bot mentions' own
// WhatsApp names below - see the tagging comment just under `mentioned`.
async function buildAiMentionPromptContext({ sock, msg, groupId, text }) {
  const mentioned = getMentionedJids(msg);
  // If `msg` is a WhatsApp reply to one of the BOT'S OWN messages
  // specifically (not just any reply), pass that message's text through as
  // context - see lib/geminiCommand.js's buildPrompt() `priorBotMessage`
  // doc comment. Computed up here (moved up from further below) since the
  // tagging substitution just below needs `botJids` too. Includes the
  // self-learned getKnownBotLid() fallback (same three-candidate list as
  // messageMentionsBot()) for a connection where sock.user.lid itself
  // hasn't populated yet - without it, the bot's own mention could leak
  // into `nonBotMentions` below and get wastefully "resolved" and
  // substituted as if it were a real tagged person.
  const botJids = [sock?.user?.id, sock?.user?.lid, getKnownBotLid(groupId)].filter(Boolean).map(normalizeJid);
  const quotedParticipant = getQuotedParticipant(msg);
  const priorBotMessage = quotedParticipant && botJids.includes(normalizeJid(quotedParticipant))
    ? getQuotedMessageText(msg) || undefined
    : undefined;

  // Real request: "@Snoopy add @Grace" needs to reach the model as a
  // real, nameable request, not silence - stripMentionTokens below
  // removes EVERY mention (it has to, for the bot's OWN mention, which
  // the sender necessarily included to trigger this at all), so a
  // non-bot mention has to be substituted with an actual name FIRST, or
  // the model would see nothing but a bare "add" with no indication
  // anyone was even named. Resolved the same way commands/list.js's
  // handleIn resolves a bare-mentioned add (lib/adminCheck.js's
  // getParticipantName - their real "notify" name, or their raw phone
  // number as a last resort) - once substituted, the model just sees an
  // ordinary name ("add Grace") and needs no awareness of tagging at
  // all. The REAL mention is still there, untouched, on `msg` itself -
  // handleAiMention dispatches through the exact same rawCommands
  // handlers (commands/list.js's handleIn included) a typed command
  // would, reading `ctx.msg`'s own mentions directly for its own "one
  // name + one mention" tagging check, same as a typed "!in" would -
  // this substitution only concerns what the MODEL sees, never what
  // actually gets dispatched.
  const nonBotMentions = getNonBotMentions(mentioned, sock, groupId);
  const jidToName = {};
  for (const jid of nonBotMentions) {
    jidToName[jid] = await getParticipantName(sock, groupId, jid);
  }
  const textWithNamesSubstituted = substituteMentionNames(text, jidToName);
  // The bot's OWN mention(s) - never substituted above (it's not in
  // `nonBotMentions`) - still need stripping out entirely, same as
  // before this change: the model has no use for its own "@<number>".
  const botMentionTokens = mentioned.filter((jid) => botJids.includes(normalizeJid(jid)));
  const cleanedText = stripMentionTokens(textWithNamesSubstituted, botMentionTokens);
  // Same numbered Attendance/Waitlist/payment-due text the group is
  // actually looking at - lets the model resolve "remove 1-3"-style
  // position references against real current numbering, rather than
  // guessing blind. See lib/geminiCommand.js's buildPrompt()/SYSTEM_PROMPT.
  const listText = formatList(groupId);
  // Lets the model resolve a relative date reference ("next Wednesday",
  // "tomorrow") for a "newlist"/"date" request into a real DD/MM - see
  // lib/geminiCommand.js's formatTodayForPrompt()/SYSTEM_PROMPT RELATIVE
  // DATES rules. Resolved against the group's configured TIMEZONE (see
  // lib/config.js), same as lib/lastSeenStatus.js's own "what day/time is
  // it right now" logic, rather than the server's own local time/UTC.
  const todayLabel = formatTodayForPrompt(new Date(), TIMEZONE);
  // Lets the model tell "add the regular players" (uses the group's saved
  // roster) apart from "these are the regular players: ..." (redefines it)
  // - see lib/geminiCommand.js's formatRegularPlayersForPrompt()/
  // SYSTEM_PROMPT's REGULAR PLAYERS paragraph, and commands/admin.js's
  // !regulars for how the roster itself is stored/managed.
  const regularPlayersText = formatRegularPlayersForPrompt(getRegularPlayers(groupId));
  return { cleanedText, listText, todayLabel, regularPlayersText, priorBotMessage };
}

async function handleAiMention({ sock, msg, groupId, senderId, senderName, text, reply, postList }) {
  const { cleanedText, listText, todayLabel, regularPlayersText, priorBotMessage } = await buildAiMentionPromptContext({ sock, msg, groupId, text });
  let interpretation = await interpretMessage(cleanedText, { listText, todayLabel, regularPlayersText, priorBotMessage, senderName });

  // Gemini being slow/transiently unavailable (interpretMessage()'s own
  // `timedOut: true` - see its doc comment in lib/geminiCommand.js) is NOT
  // treated as a final answer here - real request: the sender would
  // rather wait than have to notice a "try again" reply and retype the
  // same message. Tell them ONCE (formatAiStillWorkingReply above) that
  // it's taking longer than usual and there's nothing for them to do, then
  // keep calling interpretMessage() with the exact SAME request (same
  // cleanedText/listText/etc - the state the message was actually sent
  // against) until it comes back with something OTHER than timedOut: a
  // genuine error, a usable interpretation, anything - at which point
  // every path below runs exactly as it always has, "retried a few times
  // first" being invisible from there on. Each individual attempt already
  // logs its own failure server-side (see interpretMessage()'s console.error
  // calls), so a Gemini outage that never recovers is still visible there
  // even though the sender was only told about it the one time.
  if (interpretation && interpretation.timedOut) {
    await reply(formatAiStillWorkingReply());
    while (interpretation && interpretation.timedOut) {
      interpretation = await interpretMessage(cleanedText, { listText, todayLabel, regularPlayersText, priorBotMessage, senderName });
    }
  }

  // Real bug report: a live @-mention finished with no visible trace at
  // all in the group - no dispatched change, no reply text, no error -
  // even though every code path below is supposed to guarantee SOME
  // visible output (a dispatched command, a reply, or the generic
  // fallback). Logging the raw interpretation here (gated by the same
  // DEBUG flag as index.js's own "[debug] incoming message" log) makes it
  // possible to see exactly what Gemini actually returned for a given
  // message - e.g. confirming whether it was mapped to the WRONG command
  // (a plausible misread this bot can't fully rule out from behavior
  // alone), came back with an unexpected shape, or something else - rather
  // than reasoning about it blind after the fact.
  //
  // Real bug report: this used to log only `text`/`interpretation` - a
  // misclassification couldn't be reproduced afterward without guessing at
  // the exact listText/todayLabel/regularPlayersText/priorBotMessage that
  // were actually fed into the prompt at the time (the CURRENT LIST in
  // particular changes every time someone joins/leaves/pays), so
  // re-running interpretMessage() later against a hand-reconstructed
  // approximation of the list routinely came back with the CORRECT
  // answer, proving nothing about what actually went wrong live. Logging
  // the exact prompt inputs alongside the result means a future misfire
  // can be replayed byte-for-byte instead of reconstructed from memory/a
  // screenshot.
  if (DEBUG && ALLOWED_GROUPS.includes(groupId)) {
    // console.log's default object-inspection depth is 2 - interpretation.
    // actions[N] (the actual command/argText/confidence/question this is
    // FOR) sits one level deeper than that, so passing the object directly
    // here printed it as a useless "[Object]"/"[Array]" the first time this
    // logging was added. JSON.stringify has no such depth limit.
    console.log('[debug] AI interpretation', JSON.stringify({
      text: cleanedText,
      senderName,
      listText,
      todayLabel,
      regularPlayersText,
      priorBotMessage,
      interpretation,
    }, null, 2));
  }

  const actions = interpretation && interpretation.actions;
  const dispatchable = (actions || []).filter((a) => a.command !== 'none' && a.confidence === 'high');
  // Low-confidence guesses that came with a real (non-'none') command AND
  // a question worth asking back - see RESPONSE_SCHEMA's `question` field.
  // A low-confidence action with no question (the model didn't provide
  // one) or command 'none' (genuinely unrelated chat, nothing to clarify)
  // falls through to the existing generic-fallback/silent-skip behavior
  // below, unchanged - this is a pure upgrade over that, never a
  // regression when the model doesn't cooperate.
  const needsClarification = (actions || []).filter(
    (a) => a.confidence === 'low' && a.command !== 'none' && a.question && a.question.trim()
  );
  // A genuinely off-topic action (command 'none') the model gave a real
  // `offTopicReply` for - see RESPONSE_SCHEMA's doc comment in
  // lib/geminiCommand.js. No offTopicReply (the model didn't provide one)
  // falls through to the existing AI_NOT_UNDERSTOOD_REPLY fallback below,
  // unchanged - a pure upgrade, never a regression.
  const offTopicReplies = (actions || []).filter(
    (a) => a.command === 'none' && a.offTopicReply && a.offTopicReply.trim()
  );

  if (!dispatchable.length) {
    if (interpretation && interpretation.error) {
      await reply(formatAiErrorReply(interpretation.error));
    } else if (needsClarification.length) {
      // Only the first, even if the model returned more than one low-
      // confidence guess - one clarifying question per exchange keeps the
      // back-and-forth simple; asking several at once would leave the
      // sender unsure which one their reply is even answering.
      await reply(formatClarifyingQuestion(needsClarification[0].question));
    } else if (offTopicReplies.length) {
      await reply(offTopicReplies[0].offTopicReply);
    } else {
      await reply(AI_NOT_UNDERSTOOD_REPLY);
    }
    return;
  }

  // Each individual handler calls `postList` itself when it changes
  // something - correct for a single typed command, but most of these
  // commands are "quiet on success, let the reposted list speak for
  // itself" (see commands/admin.js's file-level comment), so three
  // dispatched actions that each succeed quietly would otherwise repost
  // the WHOLE list three times in a row for one @-mention - noisy, and
  // the first two reposts are immediately stale the moment the next
  // action runs. Instead, `postList` is swapped for a stand-in that just
  // records "a repost is owed" without actually sending anything, and the
  // real repost happens (at most) ONCE, after every action in the batch
  // has finished - so the group sees the final state in one message, same
  // as if the actions had been combined into a single command. `reply` is
  // passed through UNCHANGED - a genuine confirmation/refusal/warning from
  // an individual action (e.g. "Only a group admin can...", or "Couldn't
  // add: ...") is still real, distinct information worth its own message,
  // not a repost to collapse.
  let repostOwed = false;
  const batchedPostList = async () => {
    repostOwed = true;
  };

  // Undo tracking for the WHOLE batch, taken as a single transaction -
  // deliberately bypassing `commands`' own per-command withUndoTracking
  // wrapper (see commands/index.js) by dispatching through `rawCommands`
  // instead. Wrapping each action individually would let a compound
  // @-mention like "create a new list, add Caleb/Alice/Daisy, set the
  // payment cost to $17" save THREE undo snapshots in a row, each
  // overwriting the last - so a single !undo afterward would only reverse
  // the payment-label change, not the whole thing the sender actually
  // asked for in one message. Snapshotting once before the batch and once
  // after (same before/after/diff shape as withUndoTracking) makes the
  // entire batch undo as one step, same as if it had all been one command.
  const undoBefore = getUndoableState(groupId);
  const actionDescriptions = [];

  for (const action of dispatchable) {
    const handler = rawCommands[`${COMMAND_PREFIX}${action.command}`];
    if (!handler) {
      // Defensive - the response schema constrains command to known
      // values, so this shouldn't happen in practice; just skip this one
      // action rather than aborting the rest of an otherwise-valid batch.
      continue;
    }
    // "update" is special-cased: NEVER trust the model's own copy of the
    // pasted list, even though COMMAND_ARG_GUIDE asks it to reproduce the
    // message verbatim. An LLM relaying text through a JSON field can
    // still subtly "clean up" markdown-looking asterisks (reading
    // "*Attendance*" as italic/bold formatting rather than literal
    // characters to preserve), collapse blank lines, or otherwise
    // reformat it on the way through - any of which can make the pasted
    // *Attendance*/*Waitlist* header unrecognizable to lib/listParser.js
    // and silently break the whole bulk edit (a real bug this fixed - an
    // "update the list to be <pasted list>" mention came back with an
    // argText that had lost its "*Attendance*" header
    // somewhere in transit, so handleUpdate found zero sections and
    // refused). We already have the REAL original text on our end -
    // `cleanedText` (mention-token-stripped but otherwise byte-for-byte
    // untouched) - so for this one command we ignore whatever argText the
    // model returned and substitute the genuine original message instead.
    // No LLM relay step, no risk of reformatting - the same guarantee a
    // typed "!update" (which never goes through the model at all) already
    // has.
    const argText = action.command === 'update' ? cleanedText : (action.argText || '');
    actionDescriptions.push(argText ? `${COMMAND_PREFIX}${action.command} ${argText}` : `${COMMAND_PREFIX}${action.command}`);
    // Sequential, not parallel - see the doc comment above for why a later
    // action (e.g. joining a list) may depend on an earlier one (e.g. the
    // "newlist" that created it) having already completed.
    await handler({ sock, msg, groupId, senderId, senderName, argText, upsertType: 'notify', reply, postList: batchedPostList });
  }

  const undoAfter = getUndoableState(groupId);
  if (JSON.stringify(undoBefore) !== JSON.stringify(undoAfter)) {
    saveUndoSnapshot(groupId, undoBefore, actionDescriptions.join(' + '), msg.key.id);
  }

  if (repostOwed) {
    await postList();
  }

  // Ask about anything the model was unsure about ALONGSIDE the part(s)
  // that just dispatched successfully above - e.g. "Megan paid, and sign
  // up the new guy" where only the low-confidence "sign up the new guy"
  // half needs a follow-up. Sent after the repost (so the sender sees the
  // real, current state first, then the question), one reply per
  // still-ambiguous action - see formatClarifyingQuestion's doc comment
  // for why each is independently reply-able.
  for (const action of needsClarification) {
    await reply(formatClarifyingQuestion(action.question));
  }
  // Same "alongside the part(s) that just dispatched" treatment for an
  // off-topic aside bundled into an otherwise-actionable message - e.g.
  // "how do I make a sandwich, also sign me up" dispatches the "in" half
  // above and separately gets a brief reply to the sandwich question here.
  for (const action of offTopicReplies) {
    await reply(action.offTopicReply);
  }
}

// The offline-backlog ('append') counterpart to handleAiMention above -
// e.g. someone sent "@Snoopy sign me up" while the bot was disconnected,
// and it's only now being redelivered as part of the reconnect catch-up.
// Deliberately much narrower than the live path: interpretation still
// runs (unlike a bare "!command", which needs no interpretation at all),
// but only ever DISPATCHES an action that resolves to "in"/"out"/"paid"
// with "high" confidence - the exact same CATCH_UP_COMMANDS boundary
// index.js's typed-command gate already enforces (see its own doc
// comment), just applied to whatever the natural-language message
// resolves to instead of to the raw command word. Anything else the
// message might also contain - an admin command, a low-confidence guess,
// off-topic chat - is silently dropped, same "re-running a
// non-self-service action after an unpredictable delay could do more
// harm than the missed message itself" reasoning that already excludes
// those from the typed path; there's no clarifying question, no
// offTopicReply, no error reply - a catch-up redelivery gets no
// per-message feedback of any kind (see handleMessage below), only
// ever folding into the eventual combined "here's what happened while I
// was offline" summary via lib/catchUpQueue.js, same as a genuinely
// typed "!in" sent during the outage would.
// No `reply`/`postList` params, unlike handleAiMention - called from
// handleMessage's early catch-up gate below, BEFORE those closures even
// exist yet (they're only built further down, for a genuinely live
// message), and every handler this dispatches to already skips calling
// either one whenever upsertType is 'append' (see commands/list.js's
// isCatchUp handling) - there's nothing for them to do here regardless.
async function handleAiMentionCatchUp({ sock, msg, groupId, senderId, senderName, text }) {
  const { cleanedText, listText, todayLabel, regularPlayersText, priorBotMessage } = await buildAiMentionPromptContext({ sock, msg, groupId, text });
  let interpretation;
  try {
    interpretation = await interpretMessage(cleanedText, { listText, todayLabel, regularPlayersText, priorBotMessage, senderName });
  } catch (err) {
    console.error(`[bot] Error interpreting a caught-up @-mention in ${groupId} (from ${senderId}):`, err);
    return;
  }

  const actions = interpretation && interpretation.actions;
  const safeActions = (actions || []).filter(
    (a) => a.confidence === 'high' && CATCH_UP_COMMANDS.has(`${COMMAND_PREFIX}${a.command}`)
  );

  // Same "never silently vanish with zero trace" reasoning as the typed-
  // command/off-!ai diagnostic logs in the catch-up gate that calls this -
  // a real bug report ("I @-mentioned the bot and got no response at
  // all") turned out to have no trace anywhere at default log verbosity.
  // Only logged when interpretation genuinely found nothing safe to act
  // on - a message that DID resolve to a real in/out/paid action needs no
  // such log, since it's about to actually dispatch below.
  if (!safeActions.length) {
    console.log(
      `[bot] Dropped an @-mention or reply to me in ${groupId} (from ${senderId}) because it arrived as a catch-up ('append') redelivery and didn't resolve to a real ${[...CATCH_UP_COMMANDS].join('/')} request - only those self-service actions are honored on catch-up (see the README's "Catching up after a network outage"). If this was a genuine request, the sender needs to send it again.`
    );
  }

  for (const action of safeActions) {
    // The undo-tracked `commands` table (unlike handleAiMention's own
    // live dispatch, which deliberately bypasses it via `rawCommands` to
    // wrap a whole multi-action batch in ONE combined undo snapshot
    // instead) - each caught-up action here gets its own separate undo
    // point, same as if it had arrived as its own separate typed
    // "!in"/"!out"/"!paid" catch-up message, which is exactly what it's
    // standing in for.
    const handler = commands[`${COMMAND_PREFIX}${action.command}`];
    if (!handler) continue; // defensive - CATCH_UP_COMMANDS is a fixed, known-valid set, shouldn't happen in practice
    try {
      const result = await handler({
        sock, msg, groupId, senderId, senderName, argText: action.argText || '', upsertType: 'append',
      });
      if (result) catchUpQueue.bufferCatchUpResult(groupId, () => currentSock, result);
    } catch (err) {
      console.error(`[bot] Error dispatching a caught-up @-mention action ("${action.command}") in ${groupId} (from ${senderId}):`, err);
    }
  }
}

// Single attempt at one page of on-demand chat history - see
// fetchOnDemandHistoryPage() just below, which is what resyncGroupHistory()
// actually calls and adds a retry around. Resolves to the recovered
// WAMessage[] on a real response, or null if the linked phone never
// answers within RESYNC_FETCH_TIMEOUT_MS.
async function fetchOnDemandHistoryPageOnce(sock, anchorKey, anchorTimestampSeconds) {
  const msgId = await sock.fetchMessageHistory(RESYNC_PAGE_SIZE, anchorKey, anchorTimestampSeconds);
  // Reconstructs the exact proto.IMessage shape Baileys' own (internal,
  // not directly callable) sendPeerDataOperationMessage() just built and
  // sent for this request, so makeWASocket()'s `getMessage` config above
  // has something real to hand back if the linked phone's first attempt
  // to decrypt it fails and it asks for a retry (an ordinary Signal-
  // session hiccup, confirmed via a real console trace to be exactly what
  // was silently swallowing every !resync attempt before this existed).
  pendingHistoryRequestMessages.set(msgId, {
    protocolMessage: {
      peerDataOperationRequestMessage: {
        historySyncOnDemandRequest: {
          chatJid: anchorKey.remoteJid,
          oldestMsgFromMe: anchorKey.fromMe,
          oldestMsgId: anchorKey.id,
          oldestMsgTimestampMs: anchorTimestampSeconds,
          onDemandMsgCount: RESYNC_PAGE_SIZE,
        },
        peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.HISTORY_SYNC_ON_DEMAND,
      },
      type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_MESSAGE,
    },
  });
  console.log(`[bot] Sent an on-demand history request (session ${msgId}) - waiting up to ${RESYNC_FETCH_TIMEOUT_MS}ms for the linked phone to answer.`);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingHistoryRequests.delete(msgId);
      pendingHistoryRequestMessages.delete(msgId);
      console.log(`[bot] Timed out waiting on on-demand history request (session ${msgId}) - see the 'messaging-history.set' log above/below for whether a response ever arrived under a different id.`);
      resolve(null);
    }, RESYNC_FETCH_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    pendingHistoryRequests.set(msgId, (messages) => {
      clearTimeout(timer);
      pendingHistoryRequestMessages.delete(msgId);
      resolve(messages);
    });
  });
}

// Requests one page of on-demand chat history older than `anchorKey`/
// `anchorTimestampSeconds` (see resyncGroupHistory() below, including its
// doc comment on why this is seconds despite Baileys' own parameter name),
// retrying ONCE on a timeout before giving up. A real console trace showed
// the FIRST on-demand request to a given WhatsApp identity can need a
// Signal-session retry round trip the linked phone initiates on its own
// (an ordinary hiccup, not specific to this feature) - and that same trace
// showed Baileys successfully tears down the stale session and establishes
// a fresh one as part of handling that retry ("forced new session for
// retry recp"), even though a separate, narrow Baileys bug (its retry-
// resend path can't resolve a remoteJid for this message category, and
// crashes with a TypeError instead of actually resending) means the
// original request itself never gets a second chance to go through.
// Rather than patch that crash inside Baileys, this just sends a brand-new
// request of our own once the stale session is already gone - which goes
// out on the fresh session Baileys just built, with nothing left to retry.
// Resolves to the recovered WAMessage[] on a real response, or null if the
// linked phone still never answers after both attempts - that phone (not
// just the bot itself) has to be online and reachable for this to work at
// all, since the history actually lives there, not on WhatsApp's servers.
async function fetchOnDemandHistoryPage(sock, anchorKey, anchorTimestampSeconds) {
  const messages = await fetchOnDemandHistoryPageOnce(sock, anchorKey, anchorTimestampSeconds);
  if (messages !== null) return messages;
  console.log('[bot] Retrying the on-demand history request once - the first attempt may have just needed to establish a fresh session with the linked phone.');
  return fetchOnDemandHistoryPageOnce(sock, anchorKey, anchorTimestampSeconds);
}

// The actual engine behind !resync (see commands/resync.js) - called via
// the `resyncHistory` closure added to ctx in handleMessage's typed-command
// dispatch below. Pages backward from `anchorMsg` (the !resync command
// message itself - so the request message is never re-fetched) through
// on-demand history until either the oldest message seen is at or before
// `cutoffMs`, a page comes back empty (no more history), a page times out
// (the linked phone stopped answering), or RESYNC_MAX_PAGES is hit.
// Recovered messages are replayed in chronological order through
// handleMessage(sock, msg, 'append') - the EXACT same conservative,
// !in/!out/!paid-only path a real reconnect's catch-up redelivery already
// uses (see that function's own catch-up gate), so a recovered message
// gets every safety check (admin-command exclusion, confidence gating,
// catchUpQueue batching for the combined summary, spam filtering, etc.)
// that path already has, for free.
async function resyncGroupHistory(sock, groupId, anchorMsg, hours) {
  const cutoffMs = Date.now() - hours * 60 * 60 * 1000;
  let anchorKey = anchorMsg.key;
  // Baileys names this field (and its parameter) oldestMsgTimestampMs, but
  // real-world reports (WhiskeySockets/Baileys#2452) say the server
  // actually expects the SAME raw unit every WhatsApp messageTimestamp
  // already uses everywhere else in this codebase (whole seconds), not
  // actually milliseconds despite the name - a working repro there passed
  // the raw value straight through, unmultiplied. Passing true
  // milliseconds here was a plausible contributor to on-demand requests
  // going out but never getting a 'messaging-history.set' response back
  // at all (see fetchOnDemandHistoryPage's timeout logging).
  let anchorTimestampSeconds = toNumber(anchorMsg.messageTimestamp);
  const collected = [];
  let timedOut = false;

  for (let page = 0; page < RESYNC_MAX_PAGES; page++) {
    const messages = await fetchOnDemandHistoryPage(sock, anchorKey, anchorTimestampSeconds);
    if (messages === null) {
      timedOut = true;
      break;
    }
    const groupMessages = messages.filter((m) => m.key?.remoteJid === groupId && m.messageTimestamp);
    if (!groupMessages.length) break;

    let oldest = groupMessages[0];
    for (const m of groupMessages) {
      collected.push(m);
      if (toNumber(m.messageTimestamp) < toNumber(oldest.messageTimestamp)) oldest = m;
    }

    if (toNumber(oldest.messageTimestamp) * 1000 <= cutoffMs) break;
    anchorKey = oldest.key;
    anchorTimestampSeconds = toNumber(oldest.messageTimestamp);
  }

  const inWindow = collected
    .filter((m) => toNumber(m.messageTimestamp) * 1000 >= cutoffMs)
    .sort((a, b) => toNumber(a.messageTimestamp) - toNumber(b.messageTimestamp));

  for (const historicalMsg of inWindow) {
    try {
      await handleMessage(sock, historicalMsg, 'append');
    } catch (err) {
      console.error(`[bot] Error replaying a !resync-recovered message in ${groupId}:`, err);
    }
  }

  return { recoveredCount: inWindow.length, timedOut };
}

// `responseCollector` (optional) is only ever passed by the multiline-
// commands dispatch below, recursing into this same function once per
// line - when present, reply()/postList()/react()/setPresence() (defined
// just below) redirect into it instead of actually sending anything, so
// the TOP-level (non-recursive) call can flush ONE combined response for
// the whole multi-line message instead of one per line. See the
// isMultilineCommands block for the flush side of this.
async function handleMessage(sock, msg, upsertType, responseCollector) {
  if (DEBUG && ALLOWED_GROUPS.includes(msg.key.remoteJid)) {
    // Logs EVERY incoming message for a group this bot is actually
    // configured to moderate, before any filtering, so you can see
    // exactly what the bot received and figure out which filter (if any)
    // is dropping it. Enable with DEBUG=true in .env.
    //
    // Deliberately scoped to ALLOWED_GROUPS, not every message the socket
    // sees: two deployments of this bot can share one WhatsApp account as
    // separate companion devices (see the README's "Running more than one
    // deployment"), in which case WhatsApp delivers a copy of EVERY
    // message - every group, every DM - to both connections regardless of
    // either bot's own ALLOWED_GROUPS. Logging all of it made a single
    // deployment's debug output impossible to read, full of another
    // deployment's own groups/DMs that this one was never going to act on
    // anyway. An unconfigured bot (ALLOWED_GROUPS empty) logs nothing
    // here either - see the separate, always-on "unconfigured group"
    // console.log below for that bootstrapping case instead.
    // ONE line per message, not Node's default multi-line object dump -
    // real pain point: scanning a backlog of these (e.g. piped through
    // `pm2 logs`, which repeats its own "<id>|<name> |" prefix on every
    // line) meant wading through 9 lines per message, most of them
    // (botJid/botLid especially) IDENTICAL across every single one. Text
    // is JSON.stringify()'d (quoted, escaped) rather than interpolated
    // raw - a multi-line pasted !update list would otherwise print its
    // own embedded newlines and break the one-line format - and
    // truncated past DEBUG_TEXT_PREVIEW_LENGTH so one long message can't
    // push everything after it off-screen. Field order puts the
    // almost-always-relevant ones first (chat/upsertType/fromMe/
    // participant/text) and the ones only needed for debugging a
    // specific @-mention-matching failure last (mentionedJid/
    // quotedParticipant/botJid/botLid/mentionsBot - see
    // messageMentionsBot()'s own doc comment for what those are for).
    const debugText = getMessageText(msg);
    const debugTextPreview = debugText.length > DEBUG_TEXT_PREVIEW_LENGTH
      ? `${JSON.stringify(debugText.slice(0, DEBUG_TEXT_PREVIEW_LENGTH))} (+${debugText.length - DEBUG_TEXT_PREVIEW_LENGTH} more chars)`
      : JSON.stringify(debugText);
    console.log(
      `[debug] incoming message: chat=${msg.key.remoteJid} upsertType=${upsertType} fromMe=${msg.key.fromMe} participant=${msg.key.participant} text=${debugTextPreview} mentionedJid=${JSON.stringify(getMentionedJids(msg))} quotedParticipant=${getQuotedParticipant(msg)} botJid=${sock?.user?.id} botLid=${sock?.user?.lid} mentionsBot=${messageMentionsBot(sock, msg, debugText, msg.key.remoteJid)}`
    );
  }

  // Learn the bot's own lid for this group from its own outgoing
  // messages, before the fromMe check right below discards them - see
  // lib/botIdentity.js's own doc comment for why this (not sock.user.lid,
  // which isn't always populated) is what messageMentionsBot() actually
  // relies on to recognize a "@lid"-form mention of the bot.
  if (msg.key.fromMe && msg.key.remoteJid && msg.key.remoteJid.endsWith('@g.us') && msg.key.participant && msg.key.participant.endsWith('@lid')) {
    recordBotLid(msg.key.remoteJid, msg.key.participant);
  }

  // Ignore messages the bot itself sent (its own replies, status updates, etc.)
  // NOTE: this also ignores messages YOU type from the same WhatsApp account
  // the bot is linked to - WhatsApp reports those as fromMe too, since it's
  // one account either way. To test commands, send them from a different
  // phone/account that's also in the group, not from the linked number itself.
  if (msg.key.fromMe) return;

  const groupId = msg.key.remoteJid;
  if (!groupId || !groupId.endsWith('@g.us')) return; // only moderate group chats - a DM/status/etc. gets no response at all

  // CIPHERTEXT (undecryptable) messages are handled earlier, in the
  // messages.upsert listener itself (see handleCiphertextStatus) - BEFORE
  // this function is even called, since a decrypt failure can happen for
  // ANY chat Baileys delivers an event for, including the account's own
  // self pn<->lid "peer" exchanges, which have no groupId at all and would
  // never reach this point (see the @g.us check right above). This
  // function only ever looks at group chats either way, so a plain
  // content-less message (a reaction, a protocol message, or - now
  // already handled upstream - a CIPHERTEXT stub) is simply nothing to
  // record or act on here.
  if (!msg.message) return;

  const senderId = msg.key.participant || msg.key.remoteJid;
  const senderName = msg.pushName || senderId.split('@')[0];
  const text = getMessageText(msg).trim();

  if (ALLOWED_GROUPS.length && !ALLOWED_GROUPS.includes(groupId)) {
    return; // not a group we're configured to moderate
  }

  if (!ALLOWED_GROUPS.length) {
    // Not configured yet - stay fully passive (no moderation), except
    // logging a command's group JID so an admin can copy it into .env.
    // Gated on an actual command (not every message) to keep the console
    // usable while the bot is still unconfigured.
    if (text.startsWith(COMMAND_PREFIX)) {
      let subject = groupId;
      try {
        subject = (await sock.groupMetadata(groupId)).subject;
      } catch (_) {
        /* ignore */
      }
      console.log(`[bot] Saw a command in unconfigured group "${subject}" -> JID: ${groupId}`);
    }
    return; // safe default: do nothing until ALLOWED_GROUPS is configured
  }

  // Spam filtering (link + stock/crypto keyword) - checked here, before
  // EVERYTHING else below (the multiline-commands check, the catch-up
  // gate, command dispatch), so a spam message can never slip through any
  // of those paths untouched. Real bug report: this used to sit AFTER the
  // catch-up gate below, which meant a spam link redelivered as a
  // catch-up ('append') message during a reconnect blip was never even
  // checked - the gate returned first, every time, leaving it sitting in
  // the group untouched. Unlike re-running an admin command against
  // possibly-stale state (the catch-up gate's own reasoning for staying
  // conservative there - see its comment below), deleting a spam message
  // is safe regardless of timing: the message is either still sitting in
  // the chat (delete it - still correct, however late) or already gone
  // (the delete attempt just fails harmlessly, logged below), so there's
  // no real staleness risk here to guard against. isSpamMessage() is a
  // cheap synchronous regex check, so it runs first; isGroupAdmin()
  // (which needs a network call, though a cached one - see
  // lib/adminCheck.js) is only reached for messages that already look
  // like spam, keeping the per-message overhead near zero for everyone
  // else.
  if (spam.isEnabled(groupId) && spam.isSpamMessage(text)) {
    const senderIsAdmin = await isGroupAdmin(sock, groupId, senderId);
    if (!senderIsAdmin) {
      try {
        // Deleting someone else's message in a group requires the bot's
        // own WhatsApp account to be a group admin - if it isn't, this
        // throws and the message is left in place (logged below so the
        // operator can tell why nothing happened).
        await sock.sendMessage(groupId, { delete: msg.key });
        // Real bug report: the "[debug] incoming message" log above fires
        // for EVERY message, before spam filtering even runs, so it can
        // never say whether THIS particular message went on to get
        // deleted - working that out meant re-deriving isSpamMessage()'s
        // own logic by hand against each line. This labels the exact
        // message (by its own text/sender, matchable against the earlier
        // debug line) that actually got deleted, right when it happens.
        if (DEBUG) {
          console.log(`[debug] Deleted spam message in ${groupId} from ${senderId}: ${JSON.stringify(text)}`);
        }
      } catch (err) {
        console.error(`[bot] Failed to delete a suspected-spam message in ${groupId} (is the bot a group admin?):`, err.message);
      }
      // Separate try/catch from the delete above - a failed delete (e.g.
      // the bot isn't an admin) shouldn't also skip attempting the kick,
      // and vice versa; each is independently logged so the operator can
      // tell which one (if either) actually failed. See !autokick
      // (commands/autokick.js) for the per-group on/off toggle - ON by
      // default, same "every group protected automatically" reasoning as
      // spam filtering itself (see spam.js's file-level comment).
      if (spam.isAutoKickEnabled(groupId)) {
        try {
          // Removing a participant also requires the bot's own WhatsApp
          // account to be a group admin - same restriction as deleting a
          // message, and just as likely to throw if it isn't.
          await sock.groupParticipantsUpdate(groupId, [senderId], 'remove');
          if (DEBUG) {
            console.log(`[debug] Auto-kicked suspected-spam sender ${senderId} from ${groupId}`);
          }
        } catch (err) {
          console.error(`[bot] Failed to auto-kick a suspected-spam sender in ${groupId} (is the bot a group admin?):`, err.message);
        }
      }
      return; // deleted (or tried to) - don't treat it as a command
    }
  }

  // Remembers this as the group's most recently seen LIVE message, so a
  // later edit to it (see handleMessageEdit below) can be reprocessed with
  // the right senderId/senderName - a WhatsApp edit event doesn't carry
  // those. Deliberately unconditional (not gated on the message actually
  // being a recognized command) - "not a command right now" is exactly the
  // case where editing it INTO one is the whole point. Only for genuinely
  // live messages ('notify', already corrected for staleness by
  // effectiveUpsertType) - a catch-up ('append') redelivery could be
  // hours old by the time it's processed, which isn't "the last thing
  // that just happened" in any sense an edit-and-reprocess should trust.
  // Placed after the ALLOWED_GROUPS/unconfigured checks above so an
  // unmonitored group's messages are never cached for no reason.
  if (upsertType === 'notify') {
    lastLiveMessageByGroup.set(groupId, { msg, senderId, senderName });
  }

  // Command name/args, computed up front so both the catch-up gate below
  // and the dispatch table further down can share it - safe to compute
  // even when `text` isn't a command at all, since rawCmd just won't match
  // any entry in `commands` and falls through to a silent no-op.
  // Split on the first whitespace character - space OR newline - not just
  // a space. Every command used to be single-line, so splitting on the
  // first space alone was equivalent; !update (see commands/admin.js)
  // breaks that assumption on purpose, since its whole point is taking a
  // multi-line pasted-and-edited list as its argument, typically typed as
  // "!update" on its own line followed by the pasted text below. Splitting
  // on the first space only would have sliced into the MIDDLE of that
  // pasted text (at its first space) instead of after the command word.
  const spaceIdx = text.search(/\s/);
  const rawCmd = (spaceIdx === -1 ? text : text.slice(0, spaceIdx)).toLowerCase();
  const argText = (spaceIdx === -1 ? '' : text.slice(spaceIdx + 1)).trim();

  // Every reply string in this codebase is already hand-written in
  // Snoopy's voice (see commands/*.js and this file) - sent as-is, no live
  // Gemini call involved. Gemini itself is reserved for the natural-
  // language mapping call (interpretMessage, see lib/geminiCommand.js),
  // which is also the ONLY place a live Gemini-authored reply reaches the
  // sender at all: the `offTopicReply` it produces for genuinely off-topic
  // messages, sent verbatim - everything else, including every dispatched
  // command's confirmation, stays fully hand-written.
  //
  // Defined up here (rather than just below the catch-up gate, where a
  // single live command dispatches) so the multiline-commands block right
  // below can share these same closures - see responseCollector's doc
  // comment on handleMessage's signature above for why each one checks it
  // first.
  const reply = async (body) => {
    if (responseCollector) { responseCollector.replyTexts.push(body); return; }
    return sock.sendMessage(groupId, { text: body }, { quoted: buildQuotePreviewMsg(msg) });
  };
  const postList = () => {
    if (responseCollector) { responseCollector.listChanged = true; return; }
    return sock.sendMessage(groupId, { text: formatList(groupId) });
  };
  // Best-effort reaction on the mentioning message itself - a failure here
  // (e.g. the message was deleted, or WhatsApp briefly rejects it) is
  // cosmetic and must never take down the actual command handling below.
  const react = async (emoji) => {
    if (responseCollector) { if (emoji === '❌') responseCollector.errored = true; return; }
    try {
      await sock.sendMessage(groupId, { react: { text: emoji, key: msg.key } });
    } catch (err) {
      console.error(`[bot] Failed to react (${emoji}) to a message in ${groupId}:`, err.message);
    }
  };
  // Chat-level "typing..." indicator, shown alongside the 💬/✅ reaction
  // above while the bot is actually doing the work of handling a live
  // message (a command, or an @-mention/reply that gets dispatched to a
  // handler) - set to 'composing' right before that work starts and back
  // to 'available' once it's done, success or failure (every call site
  // below uses try/finally so a thrown handler error can never leave the
  // indicator stuck on "typing..."). Best-effort, same as react() - a
  // failure here is cosmetic and must never take down the actual command
  // handling.
  const setPresence = async (type) => {
    if (responseCollector) return; // one shared "typing..." period at the top level covers the whole batch instead
    try {
      await sock.sendPresenceUpdate(type, groupId);
    } catch (err) {
      console.error(`[bot] Failed to set presence (${type}) in ${groupId}:`, err.message);
    }
  };

  // Multiline commands: a message where EVERY non-blank line independently
  // starts with a real, recognized command word (e.g. "!paid Sam\n!in Sam")
  // is dispatched as one separate command per line, by recursively
  // reprocessing each line through this exact function - the same
  // "synthetic per-line message object, recursive self-call" pattern
  // handleMessageEdit above already established for reprocessing an edited
  // message. Deliberately requires ALL non-blank lines to resolve to a
  // real command: !update's own multi-line-paste usage - "!update" alone
  // on its first line, followed by pasted list text that is NOT itself a
  // recognized command - never satisfies that, so it's completely
  // unaffected and still reaches the single-command path below with its
  // full multi-line argText intact.
  //
  // Checked here, before rawCmd/argText (just computed above) are used for
  // anything else, so it applies uniformly ahead of both the catch-up gate
  // and the live dispatch below - each recursive call re-derives its OWN
  // catch-up eligibility/permissions from its own line's command word,
  // rather than the combined blob's first line incorrectly gating every
  // line at once.
  //
  // Only ONE response goes back to the chat for the whole message, not one
  // per line: each recursive call below is passed a shared
  // `responseCollector` ({ replyTexts: [], listChanged: false, errored:
  // false }), which reply()/postList()/react()/setPresence() (defined
  // above) redirect into instead of actually sending anything - see their
  // own doc comments. Once every line has run, this (the top-level,
  // non-recursive) call flushes it as: one combined reply (every
  // collected reply line's text, in order, blank-line-separated) if any
  // line had something to say, one list repost if any line actually
  // changed the list (reads the CURRENT list, so it already reflects every
  // line's cumulative effect - no need to post once per line), and one
  // final ✅/❌ reaction (❌ if ANY line's command handler threw - each
  // such error already becomes both a collected UNEXPECTED_ERROR_REPLY
  // text below AND an `errored` flag, via the exact same internal
  // try/catch a single live command dispatch already goes through - see
  // that catch block below).
  const nonBlankLines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const isMultilineCommands = nonBlankLines.length > 1 && nonBlankLines.every((line) => {
    const lineSpaceIdx = line.search(/\s/);
    const lineCmd = (lineSpaceIdx === -1 ? line : line.slice(0, lineSpaceIdx)).toLowerCase();
    return Boolean(commands[lineCmd]);
  });
  if (isMultilineCommands) {
    if (upsertType === 'notify') {
      await react('💬');
      await setPresence('composing');
    }
    const collector = { replyTexts: [], listChanged: false, errored: false };
    try {
      for (const line of nonBlankLines) {
        await handleMessage(sock, { ...msg, message: { conversation: line } }, upsertType, collector);
      }
    } finally {
      if (upsertType === 'notify') await setPresence('available');
    }
    if (upsertType === 'notify') {
      if (collector.replyTexts.length) await reply(collector.replyTexts.join('\n\n'));
      if (collector.listChanged) await postList();
      await react(collector.errored ? '❌' : '✅');
    }
    return;
  }

  // Catch-up messages (upsertType === 'append', see the messages.upsert
  // listener above) are handled far more conservatively than live ones:
  // only !in, !out, and !paid (typed OR resolved via a natural-language
  // @-mention - see handleAiMentionCatchUp above) are honored - the
  // self-service actions where missing one is most disruptive to someone
  // trying to join, leave, or pay. Everything else about a catch-up
  // message - every other command, admin or otherwise - is intentionally
  // NOT processed: re-running an admin command like !newlist or !limit
  // after an arbitrary delay would do more harm than the missed message
  // itself. (Spam filtering is NOT part of that "everything else" - it
  // already ran, uniformly for every upsertType, further up - see its own
  // comment above for why re-checking a message for spam carries none of
  // that same staleness risk.) A real @-mention still goes through the SAME natural-language
  // interpretation the live path uses (so "@Snoopy sign me up" catches up
  // exactly like a typed "!in" would), but ONLY a resulting action that
  // resolves to "in"/"out"/"paid" at "high" confidence ever actually
  // dispatches - anything else (an admin command, a low-confidence guess,
  // off-topic chat) is silently skipped, same reasoning as the typed
  // case, and gets no reply/clarifying question/error message of any
  // kind (a catch-up redelivery gets no per-message feedback - see
  // handleAiMentionCatchUp's own doc comment).
  if (upsertType === 'append' && !CATCH_UP_COMMANDS.has(rawCmd)) {
    if (text.startsWith(COMMAND_PREFIX) && commands[rawCmd]) {
      // A real, known command other than !in/!out/!paid (e.g. !limit,
      // !allow, !newlist, !update, ...) - worth an operator-visible trace
      // (not DEBUG-gated) rather than vanishing with zero trace at
      // default log verbosity, same reasoning bareMention/@-mention
      // logging below has - a real report of "I sent !allow/!limit and
      // got no response" turned out to have exactly this as the most
      // likely explanation.
      console.log(
        `[bot] Dropped "${rawCmd}" in ${groupId} (from ${senderId}) because it arrived as a catch-up ('append') redelivery, not live - only ${[...CATCH_UP_COMMANDS].join('/')} are honored on catch-up (see the README's "Catching up after a network outage"). If this was a genuine request, the sender needs to send it again.`
      );
    } else if (!text.startsWith(COMMAND_PREFIX) && messageMentionsBot(sock, msg, text, groupId)) {
      const bareMention = !stripMentionTokens(text, getMentionedJids(msg)).trim();
      if (bareMention) {
        // No language to interpret at all - same "@Snoopy on its own
        // means sign me up" shortcut the live path uses (see bareMention
        // further below), so this skips straight to !in without needing
        // a Gemini call, exactly like a bare "!in" catch-up message would.
        try {
          const result = await commands[`${COMMAND_PREFIX}in`]({ sock, msg, groupId, senderId, senderName, argText: '', upsertType });
          if (result) catchUpQueue.bufferCatchUpResult(groupId, () => currentSock, result);
        } catch (err) {
          console.error(`[bot] Error dispatching a caught-up bare @-mention (treated as ${COMMAND_PREFIX}in) in ${groupId} (from ${senderId}):`, err);
        }
      } else if (ai.isEnabled(groupId)) {
        await handleAiMentionCatchUp({ sock, msg, groupId, senderId, senderName, text });
      } else {
        // Group never turned natural-language commands on - nothing
        // could have happened here even live, so this isn't really a
        // catch-up-specific loss; log it as such rather than implying
        // the outage was the reason.
        console.log(
          `[bot] Dropped an @-mention or reply to me in ${groupId} (from ${senderId}) because ${COMMAND_PREFIX}ai is off for this group - natural-language commands only work once an admin turns it on with ${COMMAND_PREFIX}ai on (this applies to catch-up redeliveries the same as live messages).`
        );
      }
    }
    return;
  }

  // Record activity for EVERY real message in a moderated group - not just
  // bot commands - since the inactivity check needs to see general chat
  // presence, not just list interactions. If this message
  // turned out to be spam and got deleted above, this line already
  // returned above too, so a deleted message correctly doesn't count as
  // activity. Gated on the group having inactivity checking turned on (see
  // !inactivity) - a group that's never opted in shouldn't have
  // activity.json growing on its behalf for no reason.
  if (activity.isEnabled(groupId)) {
    activity.recordActivity(groupId, senderId);
  }

  if (!text.startsWith(COMMAND_PREFIX)) {
    const mentionsBot = messageMentionsBot(sock, msg, text, groupId);

    // Acknowledge an @-mention immediately with 💬 ("seen"), then swap it
    // for ✅ below once the bot has actually sent something back - a quick
    // visual cue in busy group chats that the mention registered even
    // before Gemini/the handler finishes. Covers every mentionsBot branch
    // below, including the !ai-off one that logs instead of replying -
    // that one deliberately never earns the ✅ (see `responded` below),
    // since nothing was actually sent back for it to confirm.
    if (mentionsBot) await react('💬');
    let responded = false;
    // Tracked separately from `responded` (which only means "something was
    // sent back") so the closing reaction below (see its own doc comment)
    // can tell a genuine failure apart from ordinary success - both branches
    // that can throw (bareMention/AI-mention dispatch, just below) set this
    // in their own catch block.
    let errored = false;

    // A message that mentions the bot and, once every @-mention token is
    // stripped back out, has nothing else left at all - just "@Snoopy" on
    // its own, no request text attached. Treated as the same quick "sign me
    // up" shortcut as typing bare !in - see commands/list.js's handleIn.
    // Deliberately independent of !ai (ai.isEnabled(groupId), checked
    // below): there's no actual language to interpret here (an empty
    // string isn't a request Gemini needs to read), so this works in every
    // group regardless of whether natural-language commands are turned on.
    const bareMention = mentionsBot && !stripMentionTokens(text, getMentionedJids(msg)).trim();

    // Natural-language command interpretation (see lib/geminiCommand.js
    // and handleAiMention above) - deliberately narrow trigger: only in a
    // group that's explicitly opted in with !ai on, and only when the
    // message actually @-mentions the bot - never triggered by ordinary
    // chat, however list-related it might sound. This branch only ever
    // runs for a genuinely LIVE ('notify') message - a caught-up
    // ('append') @-mention is handled entirely by the earlier catch-up
    // gate above instead (see handleAiMentionCatchUp), which narrows what
    // can actually dispatch down to CATCH_UP_COMMANDS, same as it already
    // does for typed commands - so by the time execution reaches here, any
    // append-type message has already either been handled or returned on.
    if (upsertType === 'notify' && bareMention) {
      await setPresence('composing');
      try {
        await commands[`${COMMAND_PREFIX}in`]({ sock, msg, groupId, senderId, senderName, argText: '', upsertType, reply, postList });
      } catch (err) {
        console.error(`[bot] Error handling a bare @-mention (treated as ${COMMAND_PREFIX}in) in ${groupId} (from ${senderId}):`, err);
        await reply(UNEXPECTED_ERROR_REPLY);
        errored = true;
      } finally {
        await setPresence('available');
      }
      responded = true;
    } else if (upsertType === 'notify' && ai.isEnabled(groupId) && mentionsBot) {
      await setPresence('composing');
      try {
        await handleAiMention({ sock, msg, groupId, senderId, senderName, text, reply, postList });
      } catch (err) {
        console.error(`[bot] Error handling an AI mention in ${groupId} (from ${senderId}):`, err);
        await reply(UNEXPECTED_ERROR_REPLY);
        errored = true;
      } finally {
        await setPresence('available');
      }
      responded = true;
    } else if (upsertType === 'notify' && mentionsBot && !ai.isEnabled(groupId)) {
      // Same "a genuine @-mention that got silently dropped should leave
      // SOME trace" reasoning as the catch-up-gate log above - this is the
      // other precisely-detectable way it happens: the mention genuinely
      // matched the bot's own JID/LID (a real messageMentionsBot() call,
      // not a heuristic), but the group never turned natural-language
      // commands on. Deliberately does NOT try to also log the remaining
      // failure mode - messageMentionsBot() returning false for a message
      // that was meant to mention the bot (e.g. a WhatsApp classic-JID/LID
      // addressing mismatch, see that function's own doc comment) - since
      // there's no reliable way to tell that apart from "mentioned some
      // other group member, not the bot," which happens constantly in
      // ordinary chat once !ai is on; logging every such message would
      // bury the signal instead of surfacing it.
      console.log(
        `[bot] Dropped an @-mention or reply to me in ${groupId} (from ${senderId}) because ${COMMAND_PREFIX}ai is off for this group - natural-language commands only work once an admin turns it on with ${COMMAND_PREFIX}ai on.`
      );
    } else if (upsertType === 'notify' && !mentionsBot && parseListSections(text).sectionsFound > 0) {
      // Someone pasted what looks like an edited copy of the list -
      // recognizable *Attendance*/*Waitlist*/payment-section shape (see
      // lib/listParser.js's parseListSections()) - as plain chat: no
      // command, no @-mention of the bot at all. An understandable mistake
      // (it reads like editing a shared document and sending it back), but
      // the bot never reacts to plain chat, however list-shaped - without
      // this, the message is silently ignored and whoever sent it has no
      // way to tell their edits weren't recorded. Deliberately recommends
      // !in/!out/!paid here, NOT !update - !update is admin-only (see
      // commands/admin.js's handleUpdate) and bulk-replaces the whole
      // roster from a pasted copy, but the overwhelming majority of "I
      // edited the list by hand" mistakes are someone just trying to
      // add/remove themselves or mark themselves paid, which the everyday
      // self-service commands (open to everyone) already do directly -
      // recommending !update here would send most senders straight into a
      // "Only a group admin can..." refusal for something they could have
      // just done themselves with !in/!out/!paid.
      await reply(
        'Nice try, but scribbling on the list yourself doesn\'t actually fool me - that doesn\'t update anything, so nothing was recorded! Just mention me with what you\'d like instead, e.g. "@Snoopy add me".'
      );
    }
    // ❌ instead of the usual ✅ if either dispatch above threw - same
    // "don't lie about what just happened" reasoning as the typed-command
    // path below, just tracked via `errored` here since this branch has
    // two separate try/catches (bareMention vs. a real AI mention) rather
    // than one.
    if (mentionsBot && responded) await react(errored ? '❌' : '✅');
    return;
  }

  const handler = commands[rawCmd];
  if (!handler) return; // unknown command - stay quiet to avoid being noisy in busy group chats

  // Same 💬-then-✅/❌ acknowledgment as an @-mention (see above) - only for
  // a genuinely live typed command, never a catch-up ('append') redelivery:
  // those stay quiet on their own (see the doc comments below) and get
  // batched into ONE combined summary later, so there's no single "the bot
  // responded to THIS message" moment to mark with a ✅/❌ here.
  if (upsertType === 'notify') await react('💬');
  // Same "only for a genuinely live message" scoping as the 💬/✅ reaction
  // just above - a catch-up ('append') redelivery gets no per-message
  // visible feedback of any kind, presence included (see the doc comment
  // above the reaction).
  if (upsertType === 'notify') await setPresence('composing');

  let result;
  try {
    result = await handler({
      sock, msg, groupId, senderId, senderName, argText, upsertType, reply, postList,
      // Only actually used by commands/resync.js's !resync - a thin,
      // pre-bound wrapper around resyncGroupHistory() above rather than
      // that command reaching into index.js's internals (sock.ev,
      // fetchMessageHistory, handleMessage) directly.
      resyncHistory: (hours) => resyncGroupHistory(sock, groupId, msg, hours),
    });
  } catch (err) {
    console.error(`[bot] Error running ${rawCmd} in ${groupId} (from ${senderId}):`, err);
    // Catch-up ('append') messages stay quiet on failure too, same as they
    // do on success (see the doc comment on the `result` handling just
    // below) - there's no live sender actively waiting on a reply to an
    // offline-backlog message, and posting an error reply for a delayed
    // redelivery would be a confusing non-sequitur days/hours after the
    // fact.
    //
    // ❌ rather than the usual ✅ - a thrown error means the command did
    // NOT actually complete, so reacting with the success checkmark here
    // would be a flat-out lie about what just happened, even with
    // UNEXPECTED_ERROR_REPLY spelling it out in words right above it.
    if (upsertType === 'notify') {
      await reply(UNEXPECTED_ERROR_REPLY);
      await react('❌');
    }
    return;
  } finally {
    // Runs on every exit from the try (including the early `return` inside
    // the catch above) - the indicator can never get stuck on "typing..."
    // after a handler throws.
    if (upsertType === 'notify') await setPresence('available');
  }
  if (upsertType === 'notify') await react('✅');

  // Catch-up (upsertType === 'append') !in/!out/!paid handlers stay quiet
  // on their own (see commands/list.js's isCatchUp handling) and instead
  // return an outcome object describing what happened - queue it here so
  // lib/catchUpQueue.js can batch the whole offline backlog into one
  // combined summary instead of a burst of individual replies/list
  // reposts. Live ('notify') messages already sent their own reply/list
  // post inside the handler, so their return value is simply unused here.
  if (upsertType === 'append' && result) {
    catchUpQueue.bufferCatchUpResult(groupId, () => currentSock, result);
  }
}

// Single module-scope interval (deliberately NOT created inside start()) -
// start() can be called repeatedly across reconnects, and an interval
// created there would stack a new duplicate timer on every reconnect.
// Living here instead means exactly one interval exists for the whole
// process lifetime, and it just reads whatever socket start() most
// recently assigned to currentSock (see above) each time it fires. Also
// fires once immediately on every 'open' event above so the About text
// doesn't sit stale between reconnects and the first tick here.
// currentSock is read fresh on every tick, and updateLastSeenStatus()
// itself no-ops safely if it's briefly null (see lib/lastSeenStatus.js).
if (LAST_SEEN_STATUS_ENABLED) {
  const lastSeenTimer = setInterval(() => {
    updateLastSeenStatus(currentSock);
  }, LAST_SEEN_STATUS_INTERVAL_MS);
  if (typeof lastSeenTimer.unref === 'function') lastSeenTimer.unref();
}

// Same "single module-scope interval, read currentSock fresh each tick"
// pattern as the last-seen timer just above - see lib/vacancyReminder.js
// for what this actually checks (each configured group's current list for
// a real risk of empty courts) and why it's unconditional (no on/off
// toggle - unlike LAST_SEEN_STATUS_ENABLED, this only ever does anything
// for a group that's both under the vacancy threshold AND close enough to
// its start time, so there's no "wasted" cost to guard against for
// everyone else).
const vacancyReminderTimer = setInterval(() => {
  checkVacancyReminders(currentSock);
}, VACANCY_REMINDER_INTERVAL_MS);
if (typeof vacancyReminderTimer.unref === 'function') vacancyReminderTimer.unref();

// Same "single module-scope interval, read currentSock fresh each tick"
// pattern as the two timers above - see lib/autoNewlistScheduler.js for
// what this actually checks (each configured group with !autonewlist on,
// for a real risk its social has "ended") and why it's unconditional (the
// per-group !autonewlist toggle - default off - already gates all the
// real work, so there's no "wasted" cost to guard against for everyone
// else). Reuses the same tick cadence as the vacancy reminder - a social
// "ending" doesn't need second-precision checks either.
const autoNewlistTimer = setInterval(() => {
  checkAutoNewlist(currentSock);
}, VACANCY_REMINDER_INTERVAL_MS);
if (typeof autoNewlistTimer.unref === 'function') autoNewlistTimer.unref();

// Same "single module-scope interval, read currentSock fresh each tick"
// pattern as the timers above - see lib/cancelledSocialResumeScheduler.js
// for what this actually checks (each configured group currently called
// off via !cancelsocial, for a real risk the LAST of its cancelled weeks
// has "ended") and why it's unconditional, unlike the !autonewlist timer
// just above: there's no separate per-group toggle gating this one - a
// group only ever has anything for it to act on once an admin has
// actually run !cancelsocial, same "no wasted cost otherwise" reasoning
// in spirit, just driven by a one-shot admin action instead of an on/off
// setting. Reuses the same tick cadence as the other two timers above - a
// social "ending" doesn't need second-precision checks either.
const cancelledSocialResumeTimer = setInterval(() => {
  checkCancelledSocialResume(currentSock);
}, VACANCY_REMINDER_INTERVAL_MS);
if (typeof cancelledSocialResumeTimer.unref === 'function') cancelledSocialResumeTimer.unref();

// Same "single module-scope interval, read currentSock fresh each tick"
// pattern as the timers above - see lib/inactivityCheck.js for what this
// actually checks (each configured group with !inactivity on, for members
// who've gone quiet long enough to be auto-kicked) and why it's
// unconditional (the per-group !inactivity toggle - default off - already
// gates all the real work). Runs once a day at INACTIVITY_CHECK_HOUR (8pm,
// in TIMEZONE) - a fixed wall-clock time rather than a fixed interval from
// process start, so the sweep lands at the same time every evening.
// Reschedules itself after each run. If the socket happens to be down at
// that exact moment, retries every few minutes until it's back, so a
// brief disconnect at 8pm doesn't silently skip the whole day's sweep.
function scheduleDailyInactivityCheck(delayMs) {
  const timer = setTimeout(() => {
    if (!currentSock) {
      scheduleDailyInactivityCheck(5 * 60 * 1000);
      return;
    }
    checkAllGroupsInactivity(currentSock);
    scheduleDailyInactivityCheck(msUntilNextDailyTime(new Date(), INACTIVITY_CHECK_HOUR, TIMEZONE));
  }, delayMs);
  if (typeof timer.unref === 'function') timer.unref();
}
scheduleDailyInactivityCheck(msUntilNextDailyTime(new Date(), INACTIVITY_CHECK_HOUR, TIMEZONE));

// Same "fixed wall-clock time, reschedules itself" pattern as
// scheduleDailyInactivityCheck above, but with no `currentSock` gating -
// see lib/weather.js's own doc comment for why: this never sends a
// WhatsApp message at all, only writes the latest forecast into
// store.js, so it has nothing to wait on a live connection for. The
// result shows up next time the list happens to get posted/reposted for
// some other reason, not as its own announcement.
function scheduleDailyWeatherUpdate(delayMs) {
  const timer = setTimeout(() => {
    updateAllGroupsWeather();
    scheduleDailyWeatherUpdate(msUntilNextDailyTime(new Date(), WEATHER_UPDATE_HOUR, TIMEZONE));
  }, delayMs);
  if (typeof timer.unref === 'function') timer.unref();
}
// Also force one immediately on every process start (e.g. after a
// `git pull` + restart), rather than leaving every group's weather line
// stale/empty until the next scheduled 4pm run - same reasoning as
// !newlist's own immediate fetch (commands/admin.js's handleNewlist).
updateAllGroupsWeather();
scheduleDailyWeatherUpdate(msUntilNextDailyTime(new Date(), WEATHER_UPDATE_HOUR, TIMEZONE));

start().catch((err) => {
  console.error('[bot] Fatal error on startup:', err);
  process.exit(1);
});

// Exported purely for test/e2e.test.js - these are pure(ish) functions
// (sessionDesyncMatch/attemptSessionAutoRecovery never call process.exit
// themselves, unlike the process.on('unhandledRejection'/'uncaughtException')
// handlers that actually call them, which can't be safely triggered from a
// test at all without killing the test process).
module.exports = {
  sessionDesyncMatch,
  attemptSessionAutoRecovery,
  signalAddressForJid,
};