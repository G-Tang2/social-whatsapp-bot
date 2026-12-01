// commands/help.js
// !help - shows the everyday, non-admin commands (joining/leaving, listing,
// payments). !admin - shows the admin-only list-management commands. Split
// out of one combined HELP_TEXT so regular players aren't shown a wall of
// admin-only commands they can't use.
//
// !tips / !admintips are the FURTHER split-out companions to !help/!admin -
// the fiddlier caveats and longer explanations (comma lists, ID-based
// "yourself" matching, how !update's header block works, etc.) that used to
// be crammed into a "_Tips_" footer under each of those replies. Moved out
// to their own commands so !help/!admin themselves stay a quick, scannable
// command reference - someone who just wants to know what commands exist
// isn't forced to scroll past several paragraphs of caveats first; the tips
// are still one command away (and pointed to right from !help/!admin) for
// whoever wants the detail.

const { PLAYERS_PER_COURT } = require('../store');
const {
  COMMAND_PREFIX,
  PAYMENT_LABEL,
  MAX_NAMES_PER_COMMAND,
  AUTO_NEWLIST_DELAY_HOURS,
  INACTIVITY_KICK_AFTER_DAYS,
} = require('../lib/config');
const { isGroupAdmin } = require('../lib/adminCheck');

// Grouped into short sections rather than one long line per command -
// easier to scan on a phone than a wall of text. Each command's name is
// bolded and bulleted so it pops out from its description at a glance. The
// fiddlier caveats (comma lists, ID-based "yourself" matching, and so on)
// used to be crammed in here as a "_Tips_" footer - they now live in their
// own !tips command instead (see TIPS_TEXT/handleTips below), pointed to
// from the "Other" section, so this stays a quick reference rather than a
// wall of text someone has to scroll past just to see what commands exist.
const HELP_TEXT = [
  '*Commands*',
  '_Everything I can do - no belly rubs required._',
  '',
  '*Joining and leaving*',
  `• *${COMMAND_PREFIX}in [name]* - add yourself, or [name]`,
  `• *${COMMAND_PREFIX}out [name]* - remove yourself, or [name]`,
  `• *${COMMAND_PREFIX}list* - show the current list`,
  `• *${COMMAND_PREFIX}regulars add/remove [name1, name2, ...]* - add or remove names from the saved "regular players" roster (see ${COMMAND_PREFIX}tips) - open to anyone`,
  '',
  '*Payments*',
  `• *${COMMAND_PREFIX}paid [name]* - mark yourself, or [name], as paid`,
  '',
  '*Other*',
  `• *@-mention me, or reply to one of my messages* - plain English works too instead of typing a command, e.g. "@Snoopy put me down" (if this group has it turned on - see ${COMMAND_PREFIX}tips for more)`,
  `• *${COMMAND_PREFIX}help* - show this message`,
  `• *${COMMAND_PREFIX}tips* - tips and caveats for the everyday commands above (comma lists, tournament opt-in, and more)`,
  `• *${COMMAND_PREFIX}admin* - show admin-only commands`,
].join('\n');

// The everyday tips/caveats that used to be HELP_TEXT's own "_Tips_"
// footer - unchanged content, just its own reply now (see !tips below).
const TIPS_TEXT = [
  '*Tips*',
  '_The fine print, Snoopy-style._',
  '',
  '*Natural language*',
  `_• Prefer plain English? @-mention me, or just reply to one of my messages, instead of typing a command, e.g. @Snoopy put me down - only works if an admin has turned on ${COMMAND_PREFIX}ai_`,
  '',
  `_• If I'm not sure what you meant, I'll ask a clarifying question instead of guessing or ignoring you - just reply to that message with the answer and I'll pick up where we left off_`,
  '',
  `_• Ask me something off-topic and I'll give it a quick answer, then remind you (and your friends) that I'm here running the signup list - no need to leave the group to chat with me_`,
  '',
  '*Joining and leaving*',
  `_• ${COMMAND_PREFIX}in/${COMMAND_PREFIX}out/${COMMAND_PREFIX}paid accept comma-separated names (or "and" - e.g. Grace and Henry), e.g. ${COMMAND_PREFIX}in Grace, Henry, Henry+1 - up to ${MAX_NAMES_PER_COMMAND} at once (no limit for admins)_`,
  '',
  '_• No [name] means yourself - matched by your WhatsApp account, not your display name_',
  '',
  `_• Adding someone else? @-mention them too, e.g. ${COMMAND_PREFIX}in Grace @Grace (or a bare ${COMMAND_PREFIX}in @Grace, which uses their own WhatsApp name) - links the entry to THEM, so a waitlist/tournament promotion pings them, not you, and they can later ${COMMAND_PREFIX}out/${COMMAND_PREFIX}paid themselves with no name needed, same as if they'd signed up themselves_`,
  '',
  `_• Past the limit, ${COMMAND_PREFIX}in waitlists instead - auto-promoted (and tagged) when a spot opens_`,
  '',
  `_• ${COMMAND_PREFIX}out/${COMMAND_PREFIX}paid accept @-mentions too, e.g. ${COMMAND_PREFIX}out @Grace or ${COMMAND_PREFIX}paid Henry @Grace - tag as many people as you like alongside as many typed names as you like, no one-tag-per-name limit like ${COMMAND_PREFIX}in has_`,
  '',
  `_• ${COMMAND_PREFIX}regulars add Alice/${COMMAND_PREFIX}regulars remove Alice tweak the saved "regular players" roster (see ${COMMAND_PREFIX}admin) - anyone can do this, not just admins_`,
  '',
  '*Payments*',
  `_• Lead with "paid" on ${COMMAND_PREFIX}in/${COMMAND_PREFIX}out to confirm payment in one message, e.g. ${COMMAND_PREFIX}in paid Grace, Sam_`,
  '',
  `_• The payment list only exists for the PREVIOUS list - it's created once ${COMMAND_PREFIX}newlist archives the current one, so ${COMMAND_PREFIX}paid on this week's own list has nothing to mark yet_`,
  '',
  '*Tournament*',
  `_• If tournament's on, lead with "tournament" on ${COMMAND_PREFIX}in to opt in while joining (or upgrade an existing entry) - combines with "paid" in either order. ${COMMAND_PREFIX}settournament shows who's in; ${COMMAND_PREFIX}tournament shows the rules_`,
  '',
  `_• Lead with "tournament" on ${COMMAND_PREFIX}out to move someone to Social only without removing them - frees their spot for whoever's at the front of the (🏆 WL) queue_`,
  '',
  '*Other*',
  `_• ${COMMAND_PREFIX}in/${COMMAND_PREFIX}out/${COMMAND_PREFIX}paid sent while Snoopy's briefly offline still go through once it reconnects_`,
  '',
  `_• 💬 means I've received your message and I'm processing it; ✅ means I'm done - you'll also see "typing..." in the chat while I'm working on it_`,
].join('\n');

// Admin-only commands, split out so !help stays short for everyday use.
// Same "tips live in their own command" split as HELP_TEXT/TIPS_TEXT above
// - see ADMIN_TIPS_TEXT/handleAdminTips below for the admin-side tips
// footer this used to include inline.
const ADMIN_HELP_TEXT = [
  '*Admin commands*',
  '_The keys to the doghouse - admins only, no exceptions._',
  '',
  '*List setup*',
  `• *${COMMAND_PREFIX}newlist DD/MM|same [location] | [courts] | [time] [with name1, name2, ...]* - start a new dated list, optionally signing people straight up on it. Use "same" instead of a date to reuse whatever day of the week the current list is already on`,
  `• *${COMMAND_PREFIX}date [DD/MM]* - correct the current list's date without starting a new one (admins to change)`,
  `• *${COMMAND_PREFIX}location [text]* - location (admins to change)`,
  `• *${COMMAND_PREFIX}courts [numbers]* - courts booked, e.g. 13-18 (admins to change; lead with "add"/"extra", e.g. ${COMMAND_PREFIX}courts add 1, to add to the courts already booked instead of replacing them)`,
  `• *${COMMAND_PREFIX}time [text]* - start time (admins to change)`,
  `• *${COMMAND_PREFIX}limit [number]* - max people, auto-set from courts (admins to override; ${COMMAND_PREFIX}limit off removes it)`,
  `• *${COMMAND_PREFIX}defaults [courts/time/limit/tournamentlimit <value>|off, or clear]* - standing defaults a fresh ${COMMAND_PREFIX}newlist falls back to for whichever of courts/time/limit/tournament limit it isn't explicitly told otherwise, instead of just carrying forward (or auto-scaling) the previous cycle's (admins to change; bare ${COMMAND_PREFIX}defaults shows the current ones)`,
  `• *${COMMAND_PREFIX}allow <count>* - let that many extra people in from the waitlist, over the limit if needed - the limit itself doesn't change (admins only)`,
  `• *${COMMAND_PREFIX}clear* - wipe the current list's entries`,
  `• *${COMMAND_PREFIX}cancelsocial [weeks]* - call off the current social (and, optionally, that many weeks total), blocking new signups; automatically starts a fresh list again once the last cancelled week has passed`,
  '',
  '*Payments*',
  `• *${COMMAND_PREFIX}paymentlabel [text]* - payment-due header, e.g. "${PAYMENT_LABEL}" (admins to change)`,
  `• *${COMMAND_PREFIX}exempt [name1, name2, ...]* - saved roster of people who never need to pay, e.g. the organizer or a sponsor (admins to change)`,
  `• *${COMMAND_PREFIX}clearpayments* - wipe who currently owes payment`,
  '',
  '*Rosters*',
  `• *${COMMAND_PREFIX}regulars [name1, name2, ...]* - saved roster of regular players, reusable later via "regular players" in ${COMMAND_PREFIX}in/${COMMAND_PREFIX}newlist. Anyone can ${COMMAND_PREFIX}regulars add/${COMMAND_PREFIX}regulars remove - replacing the whole list this way, ${COMMAND_PREFIX}regulars tournament/social, and ${COMMAND_PREFIX}regulars clear are admins only`,
  '',
  '*Tournament*',
  `• *${COMMAND_PREFIX}settournament [on|off|rules <text>]* - tournament sub-feature for this group, OFF by default; bare ${COMMAND_PREFIX}settournament shows who's currently in it (admins to change on/off, or set the rules text with ${COMMAND_PREFIX}settournament rules <text>)`,
  `• *${COMMAND_PREFIX}tournament* - shows the tournament rules text an admin set via ${COMMAND_PREFIX}settournament rules <text> (anyone can view)`,
  `• *${COMMAND_PREFIX}tournamentlimit [number]* - max people in the tournament, separate from the main ${COMMAND_PREFIX}limit (admins to change; ${COMMAND_PREFIX}tournamentlimit off removes it)`,
  `• *${COMMAND_PREFIX}tournamentwinners [Name1, Name2]* - sets the "Congrats to Name1 and Name2 for winning last week's tournament" banner shown above the list (admins to change)`,
  `• *${COMMAND_PREFIX}leaderboard* - cumulative tournament win counts, most wins first (anyone can view; only ${COMMAND_PREFIX}tournamentwinners adds to it, there's no direct way to set it)`,
  '',
  '*Group settings*',
  `• *${COMMAND_PREFIX}spamfilter [on|off]* - auto-delete stock/crypto spam in this group, ON by default (admins to change)`,
  `• *${COMMAND_PREFIX}autokick [on|off]* - also remove whoever sent a message ${COMMAND_PREFIX}spamfilter deleted, ON by default (admins to change)`,
  `• *${COMMAND_PREFIX}welcome [on|off]* - greet new members, explain how to join, and show the current list, ON by default (admins to change)`,
  `• *${COMMAND_PREFIX}ai [on|off]* - let people @-mention me with a plain-English request instead of exact commands, OFF by default until set up (admins to change)`,
  `• *${COMMAND_PREFIX}autonewlist [on|off]* - automatically starts next week's list once this one's social has ended, ON by default (admins to change - see ${COMMAND_PREFIX}admintips for how "ended" is worked out)`,
  `• *${COMMAND_PREFIX}inactivity [on|off]* - auto-remove members quiet in chat for ${INACTIVITY_KICK_AFTER_DAYS}d+, OFF by default (admins to change - see ${COMMAND_PREFIX}admintips for the full behavior)`,
  '',
  '*Other*',
  `• *${COMMAND_PREFIX}update <paste the list, edited>* - bulk-edit Attendance/Waitlist/Payment by pasting the list back with changes`,
  `• *${COMMAND_PREFIX}undo* - reverse the last change made in this group, whatever it was (admins only)`,
  `• *${COMMAND_PREFIX}resync <hours>* - pull chat history from the linked phone for the given window and reprocess any ${COMMAND_PREFIX}in/${COMMAND_PREFIX}out/${COMMAND_PREFIX}paid requests found in it - recovers a message WhatsApp's own offline queue never redelivered (admins only; see ${COMMAND_PREFIX}admintips)`,
  `• *${COMMAND_PREFIX}admintips* - tips and caveats for the admin commands above (${COMMAND_PREFIX}update's header block, ${COMMAND_PREFIX}settournament, and more)`,
].join('\n');

// The admin-side tips/caveats that used to be ADMIN_HELP_TEXT's own
// "_Tips_" footer - unchanged content, just its own reply now (see
// !admintips below).
const ADMIN_TIPS_TEXT = [
  '*Admin tips*',
  '_All the sneaky little details admins need to know._',
  '',
  '*List setup*',
  `_• ${COMMAND_PREFIX}newlist's location/courts/time carry forward if left out, e.g. ${COMMAND_PREFIX}newlist 20/08 EBC | 13-18 | 8PM start - or change one any time with ${COMMAND_PREFIX}location/${COMMAND_PREFIX}courts/${COMMAND_PREFIX}time. Typo'd the date? ${COMMAND_PREFIX}date DD/MM fixes just that. ${COMMAND_PREFIX}newlist same reuses the current list's day of the week instead of a date - same as "@Snoopy create a new list" with no date mentioned_`,
  '',
  `_• Set ${COMMAND_PREFIX}defaults once (courts/time/limit/tournament limit) and every FUTURE ${COMMAND_PREFIX}newlist that doesn't respecify one of those falls back to the default instead of plain carry-forward - e.g. a one-off extra court booked for a single week won't quietly stick around forever. A default limit OVERRIDES the usual courts-based auto-scaling outright, same as a default tournament limit overrides plain carry-forward - neither has an inline ${COMMAND_PREFIX}newlist syntax of its own to lose to. Location has no default - it's expected to actually change week to week_`,
  '',
  `_• Add "with name1, name2, ..." to the end of ${COMMAND_PREFIX}newlist to sign everyone up on the new list at once, e.g. ${COMMAND_PREFIX}newlist 20/08 with Alice, Bob, Carla - respects the limit, waitlisting anyone over it like ${COMMAND_PREFIX}in would_`,
  '',
  `_• ${COMMAND_PREFIX}courts headcount is automatic, e.g. ${COMMAND_PREFIX}courts 13-18 shows as (6), and the limit auto-scales to courts × ${PLAYERS_PER_COURT} (override with ${COMMAND_PREFIX}limit). Plain ${COMMAND_PREFIX}courts REPLACES the list - lead with "add"/"extra" (e.g. ${COMMAND_PREFIX}courts add 1) to add to what's booked instead_`,
  '',
  `_• ${COMMAND_PREFIX}cancelsocial [weeks] calls the whole cycle off, unlike ${COMMAND_PREFIX}clear: it still empties Attendance/Waitlist, blocks new ${COMMAND_PREFIX}in signups against it, and @-mentions everyone who was signed up so nobody has to find out by trying to ${COMMAND_PREFIX}in. An optional number of weeks (default 1, "just the upcoming one") calls off that many in a row - e.g. ${COMMAND_PREFIX}cancelsocial 2 for this week AND the next. Either way, no need to remember ${COMMAND_PREFIX}newlist afterward: once the LAST cancelled week's assumed end time passes, a fresh list starts automatically on its own, regardless of the separate ${COMMAND_PREFIX}autonewlist toggle. Payment-due entries are untouched throughout - nobody on a cancelled list owes for it, but earlier unpaid cycles still stand_`,
  '',
  '*Payments*',
  `_• ${COMMAND_PREFIX}exempt works like ${COMMAND_PREFIX}regulars (set/add/remove/clear) but for who never owes money - skipped every time ${COMMAND_PREFIX}newlist carries attendance into payment-due. Forward-looking only - use ${COMMAND_PREFIX}paid <name> too to also clear an existing balance_`,
  '',
  '*Rosters*',
  `_• Save your regulars once with ${COMMAND_PREFIX}regulars Alice, Bob, Carla (${COMMAND_PREFIX}regulars add/${COMMAND_PREFIX}regulars remove to tweak - anyone can do THOSE two, not just admins; replacing the whole list this way, and ${COMMAND_PREFIX}regulars clear, are admins only). Every ${COMMAND_PREFIX}newlist automatically adds them, social only by default - no need to type "with regular players" (that still works too, e.g. to interleave them with extra guests). ${COMMAND_PREFIX}regulars tournament Alice (or ${COMMAND_PREFIX}regulars social Alice to undo it - both admins only) opts specific regulars into the tournament every cycle instead, shown as "(🏆 tournament)" in the roster; "regular players" also works in place of names elsewhere, e.g. ${COMMAND_PREFIX}in regular players. Sticks around across ${COMMAND_PREFIX}newlist/${COMMAND_PREFIX}clear until changed_`,
  '',
  '*Tournament*',
  `_• ${COMMAND_PREFIX}settournament is off by default, per-group (turn it on with ${COMMAND_PREFIX}settournament on if a group wants it). Add "tournament" to ${COMMAND_PREFIX}in to opt in - Attendance splits into "🏆 Tournament" (capped by ${COMMAND_PREFIX}tournamentlimit) and "Social only". Full when someone opts in? They join socially, queued (🏆 WL) at the front, and get auto-promoted the moment a spot frees up. ${COMMAND_PREFIX}tournamentwinners Name1, Name2 sets the "Congrats to..." banner, sticking around until changed. Turning it off just hides the breakdown - nobody's forgotten_`,
  '',
  `_• ${COMMAND_PREFIX}settournament rules <text> sets the rules anyone can read back with bare ${COMMAND_PREFIX}tournament - sticks around across ${COMMAND_PREFIX}newlist until changed, same as ${COMMAND_PREFIX}tournamentwinners_`,
  '',
  `_• ${COMMAND_PREFIX}leaderboard tracks wins forever - unlike ${COMMAND_PREFIX}tournamentwinners's own "Congrats..." banner, which ${COMMAND_PREFIX}newlist wipes every cycle, the leaderboard just keeps adding up. Only ${COMMAND_PREFIX}tournamentwinners adds to it (one win each, per name, every time it's set) - there's no way to edit or reset someone's count directly_`,
  '',
  '*Group settings*',
  `_• ${COMMAND_PREFIX}spamfilter is per-group, ON by default - deletes WhatsApp invite links and link+stock/crypto messages automatically (admins exempt); ${COMMAND_PREFIX}spamfilter off to allow them_`,
  '',
  `_• ${COMMAND_PREFIX}autokick is per-group, ON by default - whoever sent a message ${COMMAND_PREFIX}spamfilter deleted also gets removed from the group, not just their message; ${COMMAND_PREFIX}autokick off to keep deleting spam without removing the sender. Both deleting and removing need Snoopy's own WhatsApp account to be a group admin here - if it isn't, matching messages are still detected but left in place, and the sender stays_`,
  '',
  `_• ${COMMAND_PREFIX}welcome is per-group, ON by default - greets whoever joins (tagged), explains how to ${COMMAND_PREFIX}in, and posts the current list; several people joining together get ONE combined message, not one each, and I never welcome myself when first added to a group. ${COMMAND_PREFIX}welcome off to go quiet_`,
  '',
  `_• ${COMMAND_PREFIX}ai is per-group, OFF by default - once on, @-mentioning me with a plain request maps to a command (including admin ones for admins, relative dates like "next Wednesday", and the saved ${COMMAND_PREFIX}regulars roster). One message can bundle several requests, done in order. Unsure or unrelated? I say so rather than guess - I always reply when tagged_`,
  '',
  `_• Vacancy warnings need a real start time to work from - set ${COMMAND_PREFIX}time to something with an actual time in it (e.g. "8PM start"), not just a description. With 6+ spots still open, 2 days before the social at 4pm: I @-mention the WHOLE group once ("sign up or courts may be cancelled"). Fires once per list - a fresh ${COMMAND_PREFIX}newlist resets it_`,
  '',
  `_• ${COMMAND_PREFIX}autonewlist is per-group, ON by default, and also needs a real ${COMMAND_PREFIX}time to work from (same reasoning as vacancy warnings above) - there's no separate "end time," so I treat the social as over ${AUTO_NEWLIST_DELAY_HOURS} hours after its start. Once that passes, I automatically run the equivalent of ${COMMAND_PREFIX}newlist same - same day of the week, location/courts/time carried forward, the saved ${COMMAND_PREFIX}regulars roster added - and post the fresh list here, exactly once per cycle_`,
  '',
  `_• Payment reminders: anyone still owed on ${COMMAND_PREFIX}paid's due-payments list for 7+ days gets @-mentioned, and the SAME debt is reminded again every 7 days after that for as long as it stays unpaid. Checked right after every fresh ${COMMAND_PREFIX}newlist (typed, AI-mapped, or either auto-advance feature above) rather than on its own timer - no on/off toggle, same "only ever does something when it's actually relevant" reasoning as vacancy warnings_`,
  '',
  `_• ${COMMAND_PREFIX}inactivity is per-group, OFF by default - once on, I track when each member last sent ANY message here (not just commands), and each day at 8pm automatically remove anyone quiet for ${INACTIVITY_KICK_AFTER_DAYS}d+ (admins exempt) - no warning first. Any message from someone resets their clock. Turning it on (re)seeds everyone with a fresh "just seen" baseline, so nobody's removed for quiet time from before it was on. Removing a member needs Snoopy's own WhatsApp account to be a group admin here - if it isn't, candidates are still detected but left in the group_`,
  '',
  '*Other*',
  `_• ${COMMAND_PREFIX}update reads back a copy-pasted, edited list: type ${COMMAND_PREFIX}update on its own line, then paste the list with your edits underneath. Keep the date/location/courts/time block above *Attendance* to edit those too - any field left out of it gets cleared; leave the whole block out to leave them untouched. The payment header itself is never read this way - use ${COMMAND_PREFIX}paymentlabel. Moving a name between "🏆 Tournament"/"Social only" or Attendance/Waitlist updates their status accordingly_`,
  '',
  `_• ${COMMAND_PREFIX}undo reverses whatever the last change was - a join/leave, a ${COMMAND_PREFIX}clear, a whole ${COMMAND_PREFIX}newlist, anything. Only one step back is remembered, and running it twice flips back and forth (doubling as a redo)_`,
  '',
  `_• ${COMMAND_PREFIX}resync <hours> is for when I was briefly offline and might have missed something - WhatsApp usually redelivers messages sent while I was disconnected on its own, but occasionally doesn't redeliver one at all, with no trace of it anywhere. ${COMMAND_PREFIX}resync asks the phone I'm linked to directly for its chat history over that window and reprocesses any ${COMMAND_PREFIX}in/${COMMAND_PREFIX}out/${COMMAND_PREFIX}paid requests (typed or natural-language) it finds - same safe subset automatic catch-up already honors, never admin commands. Needs that phone to be online and reachable; can take a little while on a longer window_`,
].join('\n');

async function handleHelp(ctx) {
  await ctx.reply(HELP_TEXT);
}

async function handleTips(ctx) {
  await ctx.reply(TIPS_TEXT);
}

async function handleAdminHelp(ctx) {
  const { sock, groupId, senderId, reply } = ctx;
  const admin = await isGroupAdmin(sock, groupId, senderId);
  if (!admin) {
    await reply('Only a group admin can view the admin commands - doghouse rules, sorry!');
    return;
  }
  await reply(ADMIN_HELP_TEXT);
}

// Same admin gate as handleAdminHelp above - the admin tips reference
// admin-only commands (!update's header-block behavior, !settournament,
// etc.), so there's nothing useful in here for a non-admin anyway.
async function handleAdminTips(ctx) {
  const { sock, groupId, senderId, reply } = ctx;
  const admin = await isGroupAdmin(sock, groupId, senderId);
  if (!admin) {
    await reply('Only a group admin can view the admin tips - doghouse rules, sorry!');
    return;
  }
  await reply(ADMIN_TIPS_TEXT);
}

module.exports = {
  HELP_TEXT,
  handleHelp,
  TIPS_TEXT,
  handleTips,
  ADMIN_HELP_TEXT,
  handleAdminHelp,
  ADMIN_TIPS_TEXT,
  handleAdminTips,
};