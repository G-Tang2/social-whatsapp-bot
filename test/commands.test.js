// test/commands.test.js
// Direct handler tests for commands/*.js, using a fake ctx object (no need
// to go through index.js's full handleMessage pipeline for most of these -
// see test/e2e.test.js for the small set of tests that need the full
// pipeline, e.g. catch-up gating and spam-deletion-before-dispatch).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wlb-commands-test-'));
process.env.DATA_DIR = tmpDir;
// Set before any require() below - lib/config.js reads this once at
// module-load time. A fake (never-called-for-real) key, just enough for
// handleAi's "!ai on" success path to get past its configured-key check;
// see test/geminiCommand.test.js for interpretMessage()'s own coverage,
// which always injects a fake client rather than relying on this key.
process.env.GEMINI_API_KEY = 'test-key-not-real';

const store = require('../store');
const { COMMAND_PREFIX } = require('../lib/config');
// handleNewlist now also fires lib/weather.js's updateWeatherForGroup()
// inline (see commands/admin.js) - stubbed to a quick "no data" response
// so the many !newlist tests below never make a real network call to
// Open-Meteo. The one test that actually exercises the integration
// (further below) overrides this with real-looking data for its own
// duration and restores it after.
global.fetch = async () => ({ ok: true, json: async () => ({}) });
const spam = require('../spam');
const welcome = require('../welcome');
const ai = require('../ai');
const autoNewlist = require('../autoNewlist');
const activity = require('../activity');
const adminCheck = require('../lib/adminCheck');
const { formatList } = require('../lib/helpers');
const listCommands = require('../commands/list');
const adminCommands = require('../commands/admin');
const { handleSpamfilter } = require('../commands/spamfilter');
const { handleAutokick } = require('../commands/autokick');
const { handleWelcome } = require('../commands/welcome');
const { handleAi } = require('../commands/ai');
const { handleAutonewlist } = require('../commands/autonewlist');
const { handleInactivityToggle } = require('../commands/inactivity');
const { handleHelp, handleTips, handleAdminHelp, handleAdminTips } = require('../commands/help');
const { commands } = require('../commands'); // the real, undo-tracking-wrapped dispatch table - see the "!undo" tests below
const { createFakeSock, makeTextMessage } = require('./helpers/mockBaileys');

let groupCounter = 0;
function freshGroupId() {
  groupCounter += 1;
  return `commands-test-${groupCounter}@g.us`;
}

// Builds a fake ctx matching the shape every command handler expects,
// backed by a real (temp-dir-isolated) store/spam and a fake sock.
function makeCtx({ sock, groupId, senderId = 'sender@s.whatsapp.net', senderName = 'Sender', argText = '', mentions }) {
  const msg = makeTextMessage({ from: senderId, groupId, text: `!test ${argText}`.trim(), mentions });
  const replies = [];
  const reply = async (body) => {
    replies.push(body);
    return sock.sendMessage(groupId, { text: body }, { quoted: msg });
  };
  const postList = async () => sock.sendMessage(groupId, { text: formatList(groupId) });
  return {
    ctx: { sock, msg, groupId, senderId, senderName, argText, upsertType: 'notify', reply, postList },
    replies,
  };
}

test('handleIn: bare !in adds the sender by their own push name', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  const { ctx } = makeCtx({ sock, groupId, senderId: 'alex@s.whatsapp.net', senderName: 'Grace', argText: '' });
  await listCommands.handleIn(ctx);
  const event = store.getCurrentEvent(groupId);
  assert.equal(event.entries.length, 1);
  assert.equal(event.entries[0].name, 'Grace');
});

// Real request: "!in luke and peter" should add both, same as the comma
// form "!in luke, peter" - see splitCommaList's own doc comment
// (lib/helpers.js) for the "and" normalization shared by every name-list
// command, including this one via parseNames.
test('handleIn: "!in luke and peter" adds both, same as the comma-separated form', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  const { ctx } = makeCtx({ sock, groupId, senderId: 'alex@s.whatsapp.net', senderName: 'Alex', argText: 'luke and peter' });
  await listCommands.handleIn(ctx);
  const event = store.getCurrentEvent(groupId);
  assert.deepEqual(event.entries.map((e) => e.name), ['luke', 'peter']);
});

test('handleIn: already-on-the-list bare !in replies instead of duplicating', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  const first = makeCtx({ sock, groupId, senderId: 'alex@s.whatsapp.net', senderName: 'Grace', argText: '' });
  await listCommands.handleIn(first.ctx);
  const second = makeCtx({ sock, groupId, senderId: 'alex@s.whatsapp.net', senderName: 'Grace', argText: '' });
  await listCommands.handleIn(second.ctx);
  assert.equal(second.replies.length, 1);
  assert.match(second.replies[0], /already on the list/);
  assert.equal(store.getCurrentEvent(groupId).entries.length, 1);
});

// --- Real request: tagging who's actually being added ("!in Grace
// @Grace", or a bare "!in @Grace") links the entry to THAT person's own
// WhatsApp account - addedBy/self set as if they'd signed up themselves -
// so a later waitlist/tournament promotion tags THEM, not whoever ran the
// command. Deliberately "one name + one mention" only (see
// commands/list.js's own doc comment on taggedJid); anything more
// ambiguous falls back to today's plain behavior. ---

test('handleIn: "!in Grace @Grace" (one name + one mention) links the entry to the TAGGED person\'s own JID, not the sender', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ participantIds: ['grace@s.whatsapp.net'] });

  const { ctx } = makeCtx({
    sock,
    groupId,
    senderId: 'other@s.whatsapp.net',
    senderName: 'Other',
    argText: 'Grace @grace',
    mentions: ['grace@s.whatsapp.net'],
  });

  await listCommands.handleIn(ctx);

  const entry = store.getCurrentEvent(groupId).entries[0];
  assert.equal(entry.name, 'Grace');
  assert.equal(entry.addedBy, 'grace@s.whatsapp.net');
  assert.equal(entry.self, true);
});

test('handleIn: a bare "!in @Grace" (mention, no name typed at all) uses the tagged person\'s OWN WhatsApp name and links the entry to them', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({
    participantIds: ['grace@s.whatsapp.net'],
    participantNames: { 'grace@s.whatsapp.net': 'Grace' },
  });

  const { ctx } = makeCtx({
    sock,
    groupId,
    senderId: 'other@s.whatsapp.net',
    senderName: 'Other',
    argText: '@grace',
    mentions: ['grace@s.whatsapp.net'],
  });

  await listCommands.handleIn(ctx);

  const entry = store.getCurrentEvent(groupId).entries[0];
  assert.equal(entry.name, 'Grace'); // their own resolved WhatsApp name, not a phone number
  assert.equal(entry.addedBy, 'grace@s.whatsapp.net');
  assert.equal(entry.self, true);
});

test('handleIn: a bare mention with no saved "notify" name falls back to their raw phone number as the list name', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ participantIds: ['61412345678@s.whatsapp.net'] }); // no participantNames set

  const { ctx } = makeCtx({
    sock,
    groupId,
    senderId: 'other@s.whatsapp.net',
    senderName: 'Other',
    argText: '@61412345678',
    mentions: ['61412345678@s.whatsapp.net'],
  });

  await listCommands.handleIn(ctx);

  const entry = store.getCurrentEvent(groupId).entries[0];
  assert.equal(entry.name, '61412345678');
  assert.equal(entry.addedBy, '61412345678@s.whatsapp.net');
});

test('handleIn: tagging combines with the leading "tournament" keyword - the tagged person\'s entry joins the tournament too', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ participantIds: ['grace@s.whatsapp.net'] });
  store.setTournamentEnabled(groupId, true);

  const { ctx } = makeCtx({
    sock,
    groupId,
    senderId: 'other@s.whatsapp.net',
    senderName: 'Other',
    argText: 'tournament Grace @grace',
    mentions: ['grace@s.whatsapp.net'],
  });

  await listCommands.handleIn(ctx);

  const entry = store.getCurrentEvent(groupId).entries[0];
  assert.equal(entry.name, 'Grace');
  assert.equal(entry.tournament, true);
  assert.equal(entry.addedBy, 'grace@s.whatsapp.net');
});

test('handleIn: tagging does NOT apply with more than one name, even with exactly one mention - falls back to today\'s plain behavior', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ participantIds: ['grace@s.whatsapp.net'] });

  const { ctx } = makeCtx({
    sock,
    groupId,
    senderId: 'other@s.whatsapp.net',
    senderName: 'Other',
    argText: 'Grace, Henry @grace',
    mentions: ['grace@s.whatsapp.net'],
  });

  await listCommands.handleIn(ctx);

  const entries = store.getCurrentEvent(groupId).entries;
  assert.deepEqual(entries.map((e) => e.name).sort(), ['Grace', 'Henry']);
  assert.ok(entries.every((e) => e.addedBy === 'other@s.whatsapp.net' && e.self === false));
});

test('handleIn: tagging does NOT apply with more than one mention, even with exactly one name - falls back to today\'s plain behavior', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ participantIds: ['grace@s.whatsapp.net', 'henry@s.whatsapp.net'] });

  const { ctx } = makeCtx({
    sock,
    groupId,
    senderId: 'other@s.whatsapp.net',
    senderName: 'Other',
    argText: 'Grace @grace @henry',
    mentions: ['grace@s.whatsapp.net', 'henry@s.whatsapp.net'],
  });

  await listCommands.handleIn(ctx);

  const entry = store.getCurrentEvent(groupId).entries[0];
  assert.equal(entry.name, 'Grace');
  assert.equal(entry.addedBy, 'other@s.whatsapp.net');
  assert.equal(entry.self, false);
});

test('handleIn: the BOT\'s own mention is excluded from tagging consideration - "!in Grace @bot" behaves as if nobody were tagged', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ botJid: 'bot:7@s.whatsapp.net' });

  const { ctx } = makeCtx({
    sock,
    groupId,
    senderId: 'other@s.whatsapp.net',
    senderName: 'Other',
    argText: 'Grace @bot',
    mentions: ['bot:7@s.whatsapp.net'],
  });

  await listCommands.handleIn(ctx);

  const entry = store.getCurrentEvent(groupId).entries[0];
  assert.equal(entry.name, 'Grace');
  assert.equal(entry.addedBy, 'other@s.whatsapp.net');
  assert.equal(entry.self, false);
});

test('handleIn: a tagged entry that gets waitlisted later promotes with a mention tagging the ACTUAL tagged person, not whoever ran the add', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ participantIds: ['grace@s.whatsapp.net'] });
  store.setLimit(groupId, 1);
  store.addEntry(groupId, 'Alice', 'alice@s.whatsapp.net', false, true); // takes the sole spot

  const { ctx } = makeCtx({
    sock,
    groupId,
    senderId: 'other@s.whatsapp.net',
    senderName: 'Other',
    argText: 'Grace @grace',
    mentions: ['grace@s.whatsapp.net'],
  });
  await listCommands.handleIn(ctx);
  assert.deepEqual(store.getCurrentEvent(groupId).waitlist.map((e) => e.name), ['Grace']);

  // Alice leaves, freeing the spot Grace is waitlisted for.
  const outCtx = makeCtx({ sock, groupId, senderId: 'alice@s.whatsapp.net', senderName: 'Alice', argText: '' });
  await listCommands.handleOut(outCtx.ctx);

  const promoMsg = sock.sentMessages.find((m) => /Off the waitlist/.test(m.content.text || ''));
  assert.ok(promoMsg, 'expected a promotion message to have been sent');
  assert.deepEqual(promoMsg.content.mentions, ['grace@s.whatsapp.net']); // Grace herself, NOT "other" who ran the !in
});

test('handleIn: the tagged person can later find their own entry via a bare "!out" themselves, exactly as if they\'d added themselves', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ participantIds: ['grace@s.whatsapp.net'] });

  const addCtx = makeCtx({
    sock,
    groupId,
    senderId: 'other@s.whatsapp.net',
    senderName: 'Other',
    argText: 'Grace @grace',
    mentions: ['grace@s.whatsapp.net'],
  });
  await listCommands.handleIn(addCtx.ctx);

  // Grace herself, bare "!out" - no name needed, same as if she'd added
  // herself in the first place. Deliberately a MISMATCHED push name here
  // ("Zara", not "Grace") - the point is to isolate the addedBy/self-based
  // ID match this test is actually about from the UNRELATED
  // findUnambiguousFuzzyNameMatch fallback (also in this file), which
  // would otherwise ALSO resolve a real "Grace" push name against the
  // stored "Grace" entry by name alone, passing this test for the wrong
  // reason even without tagging. Only the real senderId (still Grace's
  // own, matching the tagged addedBy) should make this resolve.
  const outCtx = makeCtx({ sock, groupId, senderId: 'grace@s.whatsapp.net', senderName: 'Zara', argText: '' });
  await listCommands.handleOut(outCtx.ctx);

  assert.equal(store.getCurrentEvent(groupId).entries.length, 0);
});

// Real bug report: "@Snoopy add me to tournament" from someone already on
// the list (social only) successfully upgraded them into the tournament -
// visible in the reposted list, moved from "Social only" into "🏆
// Tournament" - but still got "Ha, nice try - you're already on the list",
// flatly contradicting what had actually just happened.
test('handleIn: bare "!in tournament" from someone already on the list (social only) upgrades them into the tournament WITHOUT the "nice try, already on the list" rejection', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);
  store.addEntry(groupId, 'Amy', 'amy@s.whatsapp.net', false, true); // already on, social only

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'amy@s.whatsapp.net', senderName: 'Amy', argText: 'tournament' });
  await listCommands.handleIn(ctx);

  const entry = store.getCurrentEvent(groupId).entries.find((e) => e.name === 'Amy');
  assert.equal(entry.tournament, true, 'expected Amy to actually be upgraded into the tournament');
  assert.doesNotMatch(replies.join('\n'), /nice try|already on the list/i);
});

test('handleIn: bare "!in tournament" from someone already IN the tournament (a genuine no-op) still gets the "nice try, already on the list" reply', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);
  store.addEntry(groupId, 'Amy', 'amy@s.whatsapp.net', false, true, true); // already IN the tournament

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'amy@s.whatsapp.net', senderName: 'Amy', argText: 'tournament' });
  await listCommands.handleIn(ctx);

  assert.match(replies.join('\n'), /nice try.*already on the list/i, 'expected the ordinary rejection - nothing actually changed this time');
});

test('handleIn: bare "!in paid" from someone already on the list still gets BOTH "already on the list" AND the separate paid confirmation - paid is its own dimension, not a tournament-style section move', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false, true);
  store.newList(groupId, '2026-08-20', {}); // Grace now owes for the new cycle
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false, true); // back on the new list

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'alex@s.whatsapp.net', senderName: 'Grace', argText: 'paid' });
  await listCommands.handleIn(ctx);

  assert.match(replies[0], /already on the list/, 'expected this to still appear - paid succeeding does not make it false');
  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 0, 'expected the paid outcome to have actually applied too');
});

test('handleIn: signing OTHER people up ("!in Alice, Bob, Carla") does not make a later bare !in from the same sender think they\'re already on as those names', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  const addOthers = makeCtx({
    sock,
    groupId,
    senderId: 'gary@s.whatsapp.net',
    senderName: 'Adrian',
    argText: 'alice, bob, carla',
  });
  await listCommands.handleIn(addOthers.ctx);
  // All three are attributed to Adrian (so he can remove them later), but
  // none of them ARE Adrian.
  const afterOthers = store.getCurrentEvent(groupId).entries;
  assert.deepEqual(afterOthers.map((e) => e.name), ['alice', 'bob', 'carla']);
  assert.ok(afterOthers.every((e) => e.addedBy === 'gary@s.whatsapp.net'));
  assert.ok(afterOthers.every((e) => e.self === false));

  const bareIn = makeCtx({ sock, groupId, senderId: 'gary@s.whatsapp.net', senderName: 'Adrian', argText: '' });
  await listCommands.handleIn(bareIn.ctx);
  // Adrian should actually get added as "Adrian" - not told he's already on
  // as "alice", "bob", "carla".
  assert.equal(bareIn.replies.length, 0);
  const finalNames = store.getCurrentEvent(groupId).entries.map((e) => e.name);
  assert.deepEqual(finalNames, ['alice', 'bob', 'carla', 'Adrian']);
});

test('handleIn: too many names rejected for non-admins, allowed for admins', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setLimit(groupId, null); // remove the default cap so this test is purely about the name-count check
  const names = Array.from({ length: 10 }, (_, i) => `Name${i}`).join(', ');

  const nonAdmin = makeCtx({ sock, groupId, senderId: 'nobody@s.whatsapp.net', argText: names });
  await listCommands.handleIn(nonAdmin.ctx);
  assert.match(nonAdmin.replies[0], /You can add up to/);
  assert.equal(store.getCurrentEvent(groupId).entries.length, 0);

  const admin = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: names });
  await listCommands.handleIn(admin.ctx);
  assert.equal(admin.replies.length, 0);
  assert.equal(store.getCurrentEvent(groupId).entries.length, 10);
});

test('handleIn: "!in +2" has no special meaning anymore - adds one literal entry named "+2"', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  const { ctx } = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', senderName: 'Preston', argText: '+2' });
  await listCommands.handleIn(ctx);

  const entries = store.getCurrentEvent(groupId).entries;
  assert.deepEqual(entries.map((e) => e.name), ['+2']);
  assert.equal(entries[0].self, false);
});

test('handleIn: "!in me, +2" adds the sender plus one literal entry named "+2" - "+N" is no longer expanded', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  const { ctx } = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', senderName: 'Preston', argText: 'me, +2' });
  await listCommands.handleIn(ctx);

  const entries = store.getCurrentEvent(groupId).entries;
  // Same as any other "me, <other name>" mixed list (e.g. "me, Henry") -
  // only a PURE bare-self add ("" or exactly "me") is flagged self; mixed
  // with anything else, neither entry is, same as before this feature
  // existed for the non-"+N" case.
  assert.deepEqual(entries.map((e) => e.name), ['Preston', '+2']);
  assert.equal(entries[0].self, false);
  assert.equal(entries[1].self, false);
});

// Real bug report: Abby herself sent "@Snoopy add Abby" (writing her own
// name out explicitly, rather than "add me") - per lib/geminiCommand.js's
// SYSTEM_PROMPT, that's mapped to argText "Abby", NOT a bare self-add, so
// the resulting entry isn't flagged `self` (see store.js's addEntry doc
// comment - explicitly-typed names never are, even the sender's own).
// When Abby later said "@Snoopy remove me" (bare self), the ID+self-based
// lookup found nothing and rejected with "not even on the list" - even
// though "Abby" was sitting right there. Same bug/fix as
// handleLeaveTournament's own duplicate-name fallback, applied here to
// the plain (non-tournament) bare-self removal path.
test('handleOut: bare "!out"/"remove me" resolves to the sender\'s own entry even when it was never flagged `self` (e.g. they typed their own name explicitly instead of "me")', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  // Someone explicitly typing Abby's name - self stays false even though
  // Abby IS the one it refers to, exactly like "@Snoopy add Abby" would.
  store.addEntry(groupId, 'Abby', 'abby@s.whatsapp.net', false, false);

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'abby@s.whatsapp.net', senderName: 'Abby', argText: '' });
  await listCommands.handleOut(ctx);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.entries.length, 0, 'expected Abby\'s existing entry to be removed');
  assert.doesNotMatch(replies.join('\n'), /not even on the list/i);
});

// Real bug report: the sender's own entry was stored under an ABBREVIATED
// name (e.g. whoever added them typed just "Chhay", not their full
// WhatsApp push name "Chhay Lim") - an EXACT name match can never bridge
// that gap. findUnambiguousFuzzyNameMatch (commands/list.js) now does, as
// a last resort, but only when exactly one entry's name is a strict,
// in-order, whole-word prefix/extension of the sender's push name.
test('handleOut: bare "!out"/"remove me" resolves to the sender\'s own entry via fuzzy name matching when it was stored under an abbreviated name', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  // Added by someone else, under an abbreviated name - self stays false,
  // and "Chhay" never exactly matches the sender's full push name below.
  store.addEntry(groupId, 'Chhay', 'admin@s.whatsapp.net', true, false);

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'chhay@s.whatsapp.net', senderName: 'Chhay Lim', argText: '' });
  await listCommands.handleOut(ctx);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.entries.length, 0, 'expected the fuzzy-matched "Chhay" entry to be removed');
  assert.doesNotMatch(replies.join('\n'), /not even on the list/i);
});

// Negative case: TWO plausible fuzzy candidates ("Chhay Lim" and "Chhay
// Wong") both prefix-extend the sender's short push name "Chhay" -
// deliberately matches NOTHING rather than guessing which real person the
// sender is (see findUnambiguousFuzzyNameMatch's own doc comment).
test('handleOut: bare "!out"/"remove me" does NOT fuzzy-match when the sender\'s name is ambiguous between two stored entries', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.addEntry(groupId, 'Chhay Lim', 'admin@s.whatsapp.net', true, false);
  store.addEntry(groupId, 'Chhay Wong', 'admin@s.whatsapp.net', true, false);

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'chhay@s.whatsapp.net', senderName: 'Chhay', argText: '' });
  await listCommands.handleOut(ctx);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.entries.length, 2, 'expected neither ambiguous entry to be touched');
  assert.match(replies[0], /not even on/i);
});

test('handleOut: bare "!out" with the sender\'s own entries under TWO DIFFERENT names asks "which one", with a nudge that a reply resolves it', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.addEntry(groupId, 'Grace T', 'grace@s.whatsapp.net', false, true); // self: true
  store.addEntry(groupId, 'Grace W', 'grace@s.whatsapp.net', false, true); // self: true, different name

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'grace@s.whatsapp.net', senderName: 'Grace', argText: '' });
  await listCommands.handleOut(ctx);

  assert.equal(store.getCurrentEvent(groupId).entries.length, 2); // nothing removed
  assert.match(replies[0], /more than one entry/i);
  // See lib/helpers.js's formatClarifyingQuestion - this is what tells the
  // sender a plain WhatsApp reply (not just retyping the full command) can
  // answer this.
  assert.match(replies[0], /reply to this message/i);
});

// Real risk this session introduced: a plain reply is only EVER picked up
// through the natural-language @-mention path (see index.js's
// messageMentionsBot/handleAiMention), which requires !ai to be on for the
// group - with it off, a reply to this exact message is silently dropped.
// Telling the sender to do something that quietly does nothing would be
// worse than not mentioning it, so the nudge must disappear when !ai is
// off for the group - see commands/list.js's withReplyNudgeIfAiOn.
test('handleOut: the SAME "which one, though?" question has NO reply nudge when !ai is off for the group - replying there would silently do nothing', async () => {
  const groupId = freshGroupId();
  ai.setEnabled(groupId, false);
  const sock = createFakeSock({});
  store.addEntry(groupId, 'Grace T', 'grace@s.whatsapp.net', false, true); // self: true
  store.addEntry(groupId, 'Grace W', 'grace@s.whatsapp.net', false, true); // self: true, different name

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'grace@s.whatsapp.net', senderName: 'Grace', argText: '' });
  await listCommands.handleOut(ctx);

  assert.match(replies[0], /more than one entry/i);
  assert.doesNotMatch(replies[0], /reply to this message/i);
});

test('handleOut: "!out Preston+1, Preston+2" removes literally-named guest entries by exact name, "+N" having no special meaning', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.addEntry(groupId, 'Preston', 'jordan@s.whatsapp.net', false, true);
  store.addEntry(groupId, 'Preston+1', 'jordan@s.whatsapp.net', false, false);
  store.addEntry(groupId, 'Preston+2', 'jordan@s.whatsapp.net', false, false);

  const outCtx = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', senderName: 'Preston', argText: 'Preston+1, Preston+2' });
  await listCommands.handleOut(outCtx.ctx);
  const remaining = store.getCurrentEvent(groupId).entries;
  assert.deepEqual(remaining.map((e) => e.name), ['Preston']);
});

test('handlePaid: "!paid Preston+1, Preston+2" marks literally-named guest entries paid by exact name, "+N" having no special meaning', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.addEntry(groupId, 'Preston', 'jordan@s.whatsapp.net', false, true);
  store.addEntry(groupId, 'Preston+1', 'jordan@s.whatsapp.net', false, false);
  store.addEntry(groupId, 'Preston+2', 'jordan@s.whatsapp.net', false, false);
  store.newList(groupId, '2026-08-20', {}); // archives all three into duePayments
  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 3);

  const { ctx } = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', senderName: 'Preston', argText: 'Preston+1, Preston+2' });
  await listCommands.handlePaid(ctx);
  const stillDue = store.getCurrentEvent(groupId).duePayments;
  assert.deepEqual(stillDue.map((e) => e.name), ['Preston']);
});

// Real bug report: "!paid 7,8" on a posted payment list numbered 1-14
// should mark whoever's printed as "7." and "8." paid - the same numbers
// a reader actually sees - not fail with "7 is not on the payment list"
// (treating "7" as a literal name, which !paid always did before).
test('handlePaid: "!paid 7,8" marks whoever the payment list currently prints as "7." and "8." paid', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setLimit(groupId, 18);
  ['Oscar', 'Patrick', 'Miles', 'Nolan', 'Omar', 'Paige', 'Renee', 'Roman'].forEach((name) =>
    store.addEntry(groupId, name, `${name}@s.whatsapp.net`, false)
  );
  store.newList(groupId, '2026-08-20', {}); // archives all 8 into duePayments, printed 1-8
  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 8);

  const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', senderName: 'Admin', argText: '7,8' });
  await listCommands.handlePaid(ctx);

  const remaining = store.getCurrentEvent(groupId).duePayments.map((e) => e.name);
  assert.deepEqual(remaining.sort(), ['Patrick', 'Oscar', 'Paige', 'Miles', 'Nolan', 'Omar'].sort());
});

// The model is told to expand a spoken range ("1 to 3") into individual
// comma-separated numbers itself (see NUMBERED LIST REFERENCES in
// lib/geminiCommand.js), but doesn't always - !paid falls back to
// expanding a raw "N-M" token itself (expandRangeToken in commands/list.js)
// so this stays correct either way.
test('handlePaid: "!paid 1-3" expands the range itself and marks positions 1 through 3 paid', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setLimit(groupId, 18);
  ['Oscar', 'Patrick', 'Miles', 'Nolan', 'Omar'].forEach((name) => store.addEntry(groupId, name, `${name}@s.whatsapp.net`, false));
  store.newList(groupId, '2026-08-20', {});

  const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', senderName: 'Admin', argText: '1-3' });
  await listCommands.handlePaid(ctx);

  const remaining = store.getCurrentEvent(groupId).duePayments.map((e) => e.name);
  assert.deepEqual(remaining.sort(), ['Nolan', 'Omar'].sort());
});

// Real bug report: "@Snoopy 3 and 6 paid" against a payment list split
// into two dated groups, where "3." is printed in BOTH groups (two real,
// different people) - the bot rejected it with "3 is not on the payment
// list," wrongly implying nobody's there at all, instead of naming the
// two real candidates and asking which one. "6." (only in one group) is
// unambiguous and should still succeed normally, independent of "3"'s
// rejection.
test('handlePaid: "!paid 3,6" - an ambiguous number across two dated groups is rejected by NAME, naming both real candidates, while an unambiguous number in the same command still succeeds', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setDate(groupId, '2026-08-13');
  ['Grace', 'Henry', 'Iris'].forEach((name) => store.addEntry(groupId, name, `${name}@s.whatsapp.net`, false));
  store.newList(groupId, '2026-08-20', {}); // archives 3, owed since 8/13, printed 1-3 in their own group

  ['Dan', 'Eve', 'Finn', 'Gus', 'Hana', 'Ivy'].forEach((name) => store.addEntry(groupId, name, `${name}@s.whatsapp.net`, false));
  store.newList(groupId, '2026-08-27', {}); // archives 6 more, owed since 8/20, printed 1-6 in their own (more recent) group

  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 9);

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', senderName: 'Admin', argText: '3, 6' });
  await listCommands.handlePaid(ctx);

  assert.match(replies[0], /3 matches more than one entry/i);
  assert.match(replies[0], /Iris/); // the "13th Aug" group's own #3
  assert.match(replies[0], /Finn/); // the "20th Aug" (more recent) group's own #3
  assert.doesNotMatch(replies[0], /is not on the payment list/i); // NOT the generic "nobody's there" rejection

  const remaining = store.getCurrentEvent(groupId).duePayments.map((e) => e.name);
  assert.ok(!remaining.includes('Ivy'), 'expected #6 (Ivy, unambiguous - only the "20th Aug" group even has 6 entries) to be successfully marked paid despite #3 being rejected');
  assert.ok(remaining.includes('Iris') && remaining.includes('Finn'), 'expected the ambiguous "3" to be left untouched in BOTH groups, not guessed');
});

test('handlePaid: a range that expands past MAX_NAMES_PER_COMMAND is rejected as "too many" for a non-admin, same as any other bulk request', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setLimit(groupId, 18);
  const names = Array.from({ length: 10 }, (_, i) => `Name${i}`);
  names.forEach((name) => store.addEntry(groupId, name, `${name}@s.whatsapp.net`, false));
  store.newList(groupId, '2026-08-20', {}); // archives all 10 into duePayments, printed 1-10

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'nobody@s.whatsapp.net', argText: '1-10' });
  await listCommands.handlePaid(ctx);

  assert.match(replies[0], /up to/i);
  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 10); // untouched
});

test('handlePaid: a range far past the internal expansion cap falls back to a literal (harmless, unmatched) token rather than iterating without bound', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.addEntry(groupId, 'Oscar', 'oscar@s.whatsapp.net', false);
  store.newList(groupId, '2026-08-20', {});

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '1-99999' });
  await listCommands.handlePaid(ctx);

  assert.match(replies[0], /1-99999 is not on the payment list/);
  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 1); // untouched
});

test('handlePaid: a bare number that is out of range still gets the ordinary "not on the payment list" rejection, not a different error', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.addEntry(groupId, 'Oscar', 'oscar@s.whatsapp.net', false);
  store.newList(groupId, '2026-08-20', {});

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', senderName: 'Admin', argText: '99' });
  await listCommands.handlePaid(ctx);

  assert.match(replies[0], /99 is not on the payment list/);
});

// Real request: "!out 7,8" on a posted Attendance list should remove
// whoever's printed as "7." and "8." - the same numbers a reader
// actually sees, not fail with "7 - not on the list" (treating "7" as a
// literal name, which !out always did before).
test('handleOut: "!out 7,8" removes whoever the Attendance list currently prints as "7." and "8."', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setLimit(groupId, 18);
  ['Oscar', 'Patrick', 'Miles', 'Nolan', 'Omar', 'Paige', 'Renee', 'Roman'].forEach((name) =>
    store.addEntry(groupId, name, `${name}@s.whatsapp.net`, false)
  );

  const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', senderName: 'Admin', argText: '7,8' });
  await listCommands.handleOut(ctx);

  const remaining = store.getCurrentEvent(groupId).entries.map((e) => e.name);
  assert.deepEqual(remaining, ['Oscar', 'Patrick', 'Miles', 'Nolan', 'Omar', 'Paige']);
});

// Same fallback reasoning as !paid's matching test above - the model
// doesn't always expand a spoken range itself, so !out re-expands a raw
// "N-M" token too (expandRangeToken in commands/list.js).
test('handleOut: "!out 1-3" expands the range itself and removes positions 1 through 3', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setLimit(groupId, 18);
  ['Oscar', 'Patrick', 'Miles', 'Nolan', 'Omar'].forEach((name) => store.addEntry(groupId, name, `${name}@s.whatsapp.net`, false));

  const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', senderName: 'Admin', argText: '1-3' });
  await listCommands.handleOut(ctx);

  const remaining = store.getCurrentEvent(groupId).entries.map((e) => e.name);
  assert.deepEqual(remaining, ['Nolan', 'Omar']);
});

// Same real-bug-class fix as !paid's ambiguous-number test above: a
// number matching BOTH Attendance and Waitlist (a real, different person
// in each, independently numbered) used to be rejected the same
// misleading way a nonexistent number is - naming neither candidate.
test('handleOut: "!out 1" - a number matching BOTH Attendance and Waitlist is rejected by NAME, naming both real candidates', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setLimit(groupId, 1);
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false); // Attendance "1."
  store.addEntry(groupId, 'Henry', 'sam@s.whatsapp.net', false); // over the limit - Waitlist "1."

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', senderName: 'Admin', argText: '1' });
  await listCommands.handleOut(ctx);

  assert.match(replies[0], /1 matches more than one entry/i);
  assert.match(replies[0], /Grace/);
  assert.match(replies[0], /Henry/);
  assert.doesNotMatch(replies[0], /- not on the list/i); // NOT the generic "nobody's there" rejection
  assert.deepEqual(store.getCurrentEvent(groupId).entries.map((e) => e.name), ['Grace']); // untouched, not guessed
  assert.deepEqual(store.getCurrentEvent(groupId).waitlist.map((e) => e.name), ['Henry']); // untouched, not guessed
});

// The SAME ambiguous number, but combined with a leading "paid" keyword -
// exercises runPaidIfFlagged's own handling of the same `{ rejectedMessage }`
// shape (a real crash risk: markPaid()/`.trim()` would throw on a plain
// object rather than a name string if this weren't handled there too).
test('handleOut: "!out paid 1" with an ambiguous number reports the SAME ambiguity for the "paid" half too, without crashing', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setLimit(groupId, 1);
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);
  store.addEntry(groupId, 'Henry', 'sam@s.whatsapp.net', false);

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', senderName: 'Admin', argText: 'paid 1' });
  const outcome = await listCommands.handleOut(ctx);

  assert.match(replies.join('\n'), /1 matches more than one entry/i);
  assert.equal(outcome.paid.length, 0);
});

test('handleOut: a bare number that is out of range still gets the ordinary "not on the list" rejection, not a different error', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.addEntry(groupId, 'Oscar', 'oscar@s.whatsapp.net', false);

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', senderName: 'Admin', argText: '99' });
  await listCommands.handleOut(ctx);

  assert.match(replies[0], /99 - not on the list/);
});

test('handleOut: bare "!out paid" from someone with no current entry but TWO due entries under different names asks "which one" for the paid half too, with a reply nudge', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.addEntry(groupId, 'Grace T', 'grace@s.whatsapp.net', false, true); // self: true
  store.newList(groupId, '2026-08-20', {}); // Grace T now owes, and is off the new list
  store.addEntry(groupId, 'Grace W', 'grace@s.whatsapp.net', false, true); // self: true, different name this cycle
  store.newList(groupId, '2026-08-27', {}); // Grace W now owes too - two different names due at once

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'grace@s.whatsapp.net', senderName: 'Grace', argText: 'paid' });
  await listCommands.handleOut(ctx);

  assert.match(replies[1], /more than one entry/i);
  // See lib/helpers.js's formatClarifyingQuestion.
  assert.match(replies[1], /reply to this message/i);
});

// --- Real request: extend tagging to !out/!paid - a mention stands in
// for typing someone's name (e.g. "!out @Grace", "!paid Henry @Grace").
// Unlike !in's tagging (one name <-> one mention, since it creates a
// brand-new entry whose identity must be unambiguous), these resolve
// EXISTING entries, so each mention resolves completely independently,
// with no name/mention count restriction - see resolveMentionedName's
// own doc comment (commands/list.js). ---

test('handleOut: a bare "!out @Grace" removes the TAGGED person, matched by WhatsApp ID, not the sender', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ participantIds: ['grace@s.whatsapp.net'] });
  store.addEntry(groupId, 'Grace', 'grace@s.whatsapp.net', false, true); // self: true

  const { ctx } = makeCtx({
    sock,
    groupId,
    senderId: 'other@s.whatsapp.net',
    senderName: 'Other',
    argText: '@grace',
    mentions: ['grace@s.whatsapp.net'],
  });
  await listCommands.handleOut(ctx);

  assert.deepEqual(store.getCurrentEvent(groupId).entries, []);
});

test('handleOut: a bare "!out @Grace" falls back to the tagged person\'s current WhatsApp name when their entry was recorded under a different identity', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({
    participantIds: ['grace@s.whatsapp.net'],
    participantNames: { 'grace@s.whatsapp.net': 'Grace' },
  });
  store.addEntry(groupId, 'Grace', 'someoneelse@s.whatsapp.net', false); // not Grace's own JID, self: false

  const { ctx } = makeCtx({
    sock,
    groupId,
    senderId: 'other@s.whatsapp.net',
    senderName: 'Other',
    argText: '@grace',
    mentions: ['grace@s.whatsapp.net'],
  });
  await listCommands.handleOut(ctx);

  assert.deepEqual(store.getCurrentEvent(groupId).entries, []);
});

test('handleOut: "!out Henry @Grace" removes BOTH the typed name and the tagged person, independently', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ participantIds: ['grace@s.whatsapp.net'] });
  store.addEntry(groupId, 'Henry', 'henry@s.whatsapp.net', false);
  store.addEntry(groupId, 'Grace', 'grace@s.whatsapp.net', false, true);

  const { ctx } = makeCtx({
    sock,
    groupId,
    senderId: 'other@s.whatsapp.net',
    senderName: 'Other',
    argText: 'Henry @grace',
    mentions: ['grace@s.whatsapp.net'],
  });
  await listCommands.handleOut(ctx);

  assert.deepEqual(store.getCurrentEvent(groupId).entries, []);
});

test('handleOut: a mentioned person who isn\'t on the list at all is rejected by their own resolved name, not a bare phone number', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({
    participantIds: ['grace@s.whatsapp.net'],
    participantNames: { 'grace@s.whatsapp.net': 'Grace' },
  });

  const { ctx, replies } = makeCtx({
    sock,
    groupId,
    senderId: 'other@s.whatsapp.net',
    senderName: 'Other',
    argText: '@grace',
    mentions: ['grace@s.whatsapp.net'],
  });
  await listCommands.handleOut(ctx);

  assert.match(replies[0], /Grace - not on the list/);
});

test('handleOut: "!out paid @Grace" removes and marks the TAGGED person paid, not the sender, even though nothing was typed besides the tag', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ participantIds: ['grace@s.whatsapp.net'] });
  store.addEntry(groupId, 'Grace', 'grace@s.whatsapp.net', false, true);
  store.newList(groupId, '2026-08-20', {}); // Grace owes for the new cycle, and is NOT on the new list

  const { ctx } = makeCtx({
    sock,
    groupId,
    senderId: 'other@s.whatsapp.net',
    senderName: 'Other',
    argText: 'paid @grace',
    mentions: ['grace@s.whatsapp.net'],
  });
  await listCommands.handleOut(ctx);

  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 0);
});

test('handlePaid: a bare "!paid @Grace" marks the TAGGED person\'s due entry paid, matched by WhatsApp ID, not the sender\'s', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ participantIds: ['grace@s.whatsapp.net'] });
  store.addEntry(groupId, 'Grace', 'grace@s.whatsapp.net', false, true);
  store.newList(groupId, '2026-08-20', {});

  const { ctx } = makeCtx({
    sock,
    groupId,
    senderId: 'other@s.whatsapp.net',
    senderName: 'Other',
    argText: '@grace',
    mentions: ['grace@s.whatsapp.net'],
  });
  await listCommands.handlePaid(ctx);

  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 0);
});

test('handlePaid: "!paid Henry @Grace" marks BOTH the typed name and the tagged person paid, independently', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ participantIds: ['grace@s.whatsapp.net'] });
  store.addEntry(groupId, 'Henry', 'henry@s.whatsapp.net', false);
  store.addEntry(groupId, 'Grace', 'grace@s.whatsapp.net', false, true);
  store.newList(groupId, '2026-08-20', {});

  const { ctx } = makeCtx({
    sock,
    groupId,
    senderId: 'other@s.whatsapp.net',
    senderName: 'Other',
    argText: 'Henry @grace',
    mentions: ['grace@s.whatsapp.net'],
  });
  await listCommands.handlePaid(ctx);

  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 0);
});

test('handlePaid: a mentioned person who isn\'t on the payment list at all is rejected by their own resolved name, not a bare phone number', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({
    participantIds: ['grace@s.whatsapp.net'],
    participantNames: { 'grace@s.whatsapp.net': 'Grace' },
  });

  const { ctx, replies } = makeCtx({
    sock,
    groupId,
    senderId: 'other@s.whatsapp.net',
    senderName: 'Other',
    argText: '@grace',
    mentions: ['grace@s.whatsapp.net'],
  });
  await listCommands.handlePaid(ctx);

  assert.match(replies[0], /Grace - not on the payment list/);
});

test('handleOut: the BOT\'s own mention is excluded from tagging consideration for !out too - "!out @bot" with nothing else is treated as removing the sender', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ botJid: 'bot:7@s.whatsapp.net' });
  store.addEntry(groupId, 'Other', 'other@s.whatsapp.net', false, true);

  const { ctx } = makeCtx({
    sock,
    groupId,
    senderId: 'other@s.whatsapp.net',
    senderName: 'Other',
    argText: '@bot',
    mentions: ['bot:7@s.whatsapp.net'],
  });
  await listCommands.handleOut(ctx);

  assert.deepEqual(store.getCurrentEvent(groupId).entries, []);
});

test('handleOut: promotion off the waitlist sends a tagged mention message', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setLimit(groupId, 1);
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);
  store.addEntry(groupId, 'Henry', 'sam@s.whatsapp.net', false);

  const { ctx } = makeCtx({ sock, groupId, senderId: 'alex@s.whatsapp.net', argText: 'Grace' });
  await listCommands.handleOut(ctx);

  const promoMsg = sock.sentMessages.find((m) => /Off the waitlist/.test(m.content.text || ''));
  assert.ok(promoMsg, 'expected a promotion message to have been sent');
  assert.deepEqual(promoMsg.content.mentions, ['sam@s.whatsapp.net']);
});

test('handleOut: someone with tournament:true leaving auto-promotes the front of the (🏆 WL) queue, tagged with its own mention message', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);
  store.setTournamentLimit(groupId, 1);
  store.addEntry(groupId, 'Derek', 'keith@s.whatsapp.net', false, true, true); // takes the spot
  store.addEntry(groupId, 'Frank', 'bao@s.whatsapp.net', false, true, true); // WL'd - full

  const { ctx } = makeCtx({ sock, groupId, senderId: 'keith@s.whatsapp.net', argText: 'Derek' });
  await listCommands.handleOut(ctx);

  const entries = store.getCurrentEvent(groupId).entries;
  const bao = entries.find((e) => e.name === 'Frank');
  assert.equal(bao.tournament, true);
  assert.equal(bao.tournamentWaitlisted, false);

  const promoMsg = sock.sentMessages.find((m) => /tournament spot opened up/.test(m.content.text || ''));
  assert.ok(promoMsg, 'expected a tournament-promotion message to have been sent');
  assert.deepEqual(promoMsg.content.mentions, ['bao@s.whatsapp.net']);
});

test('handleOut: a leading "tournament" keyword moves someone OUT of the tournament without removing them from the list at all', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);
  store.addEntry(groupId, 'Isaac', 'isaac@s.whatsapp.net', false, true, true);

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'other@s.whatsapp.net', argText: 'tournament Isaac' });
  const outcome = await listCommands.handleOut(ctx);

  const entries = store.getCurrentEvent(groupId).entries;
  assert.equal(entries.length, 1); // still on the list
  const isaac = entries.find((e) => e.name === 'Isaac');
  assert.equal(isaac.tournament, false);
  assert.equal(Boolean(isaac.tournamentWaitlisted), false);
  assert.deepEqual(outcome.tournamentLeft, ['Isaac']);
  assert.equal(replies.length, 0); // quiet on success, same as everywhere else - reposted list is proof enough
});

test('handleOut: bare "!out tournament" resolves to the sender\'s own entry', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);
  store.addEntry(groupId, 'Derek', 'keith@s.whatsapp.net', false, true, true);

  const { ctx } = makeCtx({ sock, groupId, senderId: 'keith@s.whatsapp.net', senderName: 'Derek', argText: 'tournament' });
  await listCommands.handleOut(ctx);

  const entry = store.getCurrentEvent(groupId).entries[0];
  assert.equal(entry.name, 'Derek');
  assert.equal(entry.tournament, false);
});

// Real bug report: a natural-language "make me social only"/"take me out
// of the tournament" always maps to bare "!out tournament" (see
// lib/geminiCommand.js's "out" SPECIAL CASE) even when the sender turns
// out to have never joined the list at all - the model can't tell "already
// in the tournament" apart from "not on the list at all" for a bare
// self-reference (unlike a NAMED target, it has no way to match "me"
// against a printed name). Rather than a dead-end rejection, this now adds
// the sender fresh instead, social only - achieving what "social only"
// actually asked for either way.
test('handleOut: bare "!out tournament" from someone with NO existing entry adds them fresh, social only, instead of rejecting', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'weellie@s.whatsapp.net', senderName: 'Weellie', argText: 'tournament' });
  await listCommands.handleOut(ctx);

  const entries = store.getCurrentEvent(groupId).entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, 'Weellie');
  assert.equal(entries[0].tournament, false);
  assert.equal(entries[0].self, true);
  assert.match(replies[0], /added you to the list instead - social only/);
});

// Real bug report: the sender's own name genuinely was on the tournament
// list, but their entry wasn't flagged `self` (e.g. it was typed in by an
// admin, added via !update, or via a bulk "!newlist ... with ..." list -
// see addEntry's own doc comment on `self` for why that doesn't cover
// every real self-add). A bare "!out tournament" used to fall all the way
// through to "not even on the list", even with the sender's exact name
// sitting right there under "🏆 Tournament" - the fresh-add fallback's own
// "name already exists" duplicate check was wrongly treated as proof it
// must be a DIFFERENT real person of the same name, rather than checking
// whether it's actually the sender's own entry.
test('handleOut: bare "!out tournament" resolves to the sender\'s own entry even when it was never flagged `self` (e.g. added by someone else, or via !update)', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);
  // Added by an admin, not the sender - self stays false, exactly like a
  // name typed into !update or a bulk "!newlist ... with ..." list would.
  store.addEntry(groupId, 'Garvin', 'admin@s.whatsapp.net', true, false, true);

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'garvin@s.whatsapp.net', senderName: 'Garvin', argText: 'tournament' });
  await listCommands.handleOut(ctx);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.entries.length, 1, 'expected the EXISTING entry to be reused, not a duplicate added');
  assert.equal(event.entries[0].name, 'Garvin');
  assert.equal(event.entries[0].tournament, false, 'expected Garvin to be moved to social only');
  assert.doesNotMatch(replies.join('\n'), /not even on the list/i);
});

// Same fuzzy-name-matching gap as the plain bare "!out" fix above, but for
// the tournament path: this one is riskier if unhandled, since the
// fresh-add fallback (see the "adds them fresh, social only" test above)
// would otherwise create a SECOND, duplicate entry for the same real
// person rather than just failing to match.
test('handleOut: bare "!out tournament" resolves to the sender\'s own entry via fuzzy name matching, without creating a duplicate', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);
  store.addEntry(groupId, 'Chhay', 'admin@s.whatsapp.net', true, false, true);

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'chhay@s.whatsapp.net', senderName: 'Chhay Lim', argText: 'tournament' });
  await listCommands.handleOut(ctx);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.entries.length, 1, 'expected the EXISTING fuzzy-matched entry to be reused, not a duplicate added');
  assert.equal(event.entries[0].name, 'Chhay');
  assert.equal(event.entries[0].tournament, false);
  assert.doesNotMatch(replies.join('\n'), /not even on the list/i);
});

// Negative case: an ambiguous fuzzy match falls through to the ordinary
// fresh-add fallback (same as no match at all) rather than guessing which
// existing entry is the sender's own.
test('handleOut: bare "!out tournament" does NOT fuzzy-match when ambiguous - falls back to adding the sender fresh instead', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);
  store.addEntry(groupId, 'Chhay Lim', 'admin@s.whatsapp.net', true, false, true);
  store.addEntry(groupId, 'Chhay Wong', 'admin@s.whatsapp.net', true, false, true);

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'chhay@s.whatsapp.net', senderName: 'Chhay', argText: 'tournament' });
  await listCommands.handleOut(ctx);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.entries.length, 3, 'expected a fresh entry to be added rather than resolving an ambiguous match');
  assert.ok(event.entries.some((e) => e.name === 'Chhay' && e.tournament === false));
  assert.match(replies[0], /added you to the list instead - social only/);
});

test('handleOut: bare "!out tournament" with the sender\'s own entries under TWO DIFFERENT names asks "which one", with a nudge that a reply resolves it', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);
  store.addEntry(groupId, 'Grace T', 'grace@s.whatsapp.net', false, true); // self: true
  store.addEntry(groupId, 'Grace W', 'grace@s.whatsapp.net', false, true); // self: true, different name

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'grace@s.whatsapp.net', senderName: 'Grace', argText: 'tournament' });
  await listCommands.handleOut(ctx);

  assert.match(replies[0], /more than one entry/i);
  // See lib/helpers.js's formatClarifyingQuestion - this is what tells the
  // sender a plain WhatsApp reply (not just retyping the full command) can
  // answer this.
  assert.match(replies[0], /reply to this message/i);
});

test('handleOut: bare "!out tournament" from someone with no entry, when the list is full, adds them to the waitlist instead', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);
  store.setLimit(groupId, 0); // force straight onto the waitlist

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'weellie@s.whatsapp.net', senderName: 'Weellie', argText: 'tournament' });
  await listCommands.handleOut(ctx);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.entries.length, 0);
  assert.equal(event.waitlist.length, 1);
  assert.equal(event.waitlist[0].name, 'Weellie');
  assert.match(replies[0], /added you to the list instead \(social only\) - you're on the waitlist/);
});

test('handleOut: bare "!out tournament" combines the fresh-add fallback with a leading "paid" keyword, independent of each other', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);
  store.addEntry(groupId, 'Weellie', 'weellie@s.whatsapp.net', false, true); // self-added, owes payment
  store.newList(groupId, '2026-08-20', {}); // archives Weellie into duePayments; entries reset

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'weellie@s.whatsapp.net', senderName: 'Weellie', argText: 'tournament paid' });
  await listCommands.handleOut(ctx);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.entries.find((e) => e.name === 'Weellie').tournament, false);
  assert.equal(event.duePayments.length, 0); // marked paid too, independently
  assert.match(replies.join('\n'), /added you to the list instead - social only/);
});

test('handleOut: "!out tournament Grace, Henry" moves MULTIPLE names to social only in one command', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false, true, true);
  store.addEntry(groupId, 'Henry', 'sam@s.whatsapp.net', false, true, true);

  const { ctx } = makeCtx({ sock, groupId, senderId: 'other@s.whatsapp.net', argText: 'tournament Grace, Henry' });
  const outcome = await listCommands.handleOut(ctx);

  const entries = store.getCurrentEvent(groupId).entries;
  assert.equal(entries.find((e) => e.name === 'Grace').tournament, false);
  assert.equal(entries.find((e) => e.name === 'Henry').tournament, false);
  assert.deepEqual(outcome.tournamentLeft.sort(), ['Grace', 'Henry']);
  assert.equal(entries.length, 2); // neither removed from the list
});

test('handleOut: "tournament" combines with "paid", either order, same as !in - attempted independently of the tournament-leave outcome', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);
  store.setDuePaymentsLabel(groupId, 'Payment');
  store.addEntry(groupId, 'A', 'a@s.whatsapp.net', false, true, true);
  store.addEntry(groupId, 'B', 'b@s.whatsapp.net', false, true, true);

  const a = makeCtx({ sock, groupId, senderId: 'other@s.whatsapp.net', argText: 'tournament paid A' });
  const aOutcome = await listCommands.handleOut(a.ctx);
  const b = makeCtx({ sock, groupId, senderId: 'other@s.whatsapp.net', argText: 'paid tournament B' });
  const bOutcome = await listCommands.handleOut(b.ctx);

  const entries = store.getCurrentEvent(groupId).entries;
  assert.equal(entries.find((e) => e.name === 'A').tournament, false);
  assert.equal(entries.find((e) => e.name === 'B').tournament, false);
  assert.deepEqual(aOutcome.tournamentLeft, ['A']);
  assert.deepEqual(bOutcome.tournamentLeft, ['B']);
  // Nobody's actually in duePayments yet in this scenario (that only gets
  // populated by !newlist archiving) - so both are reported as rejected,
  // same as standalone !paid would for a not-yet-due name. Both are still
  // on the attendance list (leaving the TOURNAMENT doesn't remove them
  // from it - see the tournament assertion above), so this is exactly the
  // "trying to pay early" case isOnCurrentAttendance detects, getting the
  // clearer reason rather than the generic "not on the payment list" one.
  // The point being tested is that "paid" ran at all, alongside
  // "tournament", not silently dropped - not the payment-tracking
  // mechanics themselves (covered elsewhere).
  assert.deepEqual(aOutcome.paidRejected, [
    `A isn't on the payment list yet - they're on the CURRENT list, which only turns into the payment list once it wraps up and ${COMMAND_PREFIX}newlist starts the next one`,
  ]);
  assert.deepEqual(bOutcome.paidRejected, [
    `B isn't on the payment list yet - they're on the CURRENT list, which only turns into the payment list once it wraps up and ${COMMAND_PREFIX}newlist starts the next one`,
  ]);
});

// Real request: "add Ron to social only" for someone not on the list at all
// adds them fresh as social only (non-tournament), instead of rejecting.
test('handleOut: "tournament" on a name not on the list at all adds them fresh as social only, not rejected', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'other@s.whatsapp.net', argText: 'tournament Nobody' });
  const outcome = await listCommands.handleOut(ctx);

  assert.deepEqual(outcome.addedSocialOnly.map((a) => a.name), ['Nobody']);
  assert.deepEqual(outcome.rejected, []);
  const added = store.getCurrentEvent(groupId).entries.find((e) => e.name === 'Nobody');
  assert.ok(added, 'expected Nobody to have been added to the list');
  assert.equal(added.tournament, false);
  assert.equal(added.self, false);
  assert.match(replies.join('\n'), /Nobody wasn't on the list, so I've added them instead/);
  assert.doesNotMatch(replies.join('\n'), /Couldn't move to social only/);
});

test('handleOut: "tournament" on a name that fails moderation (too long) is still rejected, not added', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);
  const tooLong = 'X'.repeat(500);

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'other@s.whatsapp.net', argText: `tournament ${tooLong}` });
  const outcome = await listCommands.handleOut(ctx);

  assert.deepEqual(outcome.addedSocialOnly, []);
  assert.deepEqual(outcome.rejected, [`${tooLong} - not on the list`]);
  assert.match(replies.join('\n'), /Couldn't move to social only/);
});

test('handleOut: "tournament" on someone already social-only (never opted in) is a quiet no-op', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);
  store.addEntry(groupId, 'Isaac', 'isaac@s.whatsapp.net', false, true); // never opted in

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'other@s.whatsapp.net', argText: 'tournament Isaac' });
  const outcome = await listCommands.handleOut(ctx);

  assert.deepEqual(outcome.alreadyOut, ['Isaac']);
  assert.equal(outcome.tournamentLeft.length, 0);
  assert.equal(replies.length, 0);
});

test('handleOut: "tournament" freeing an actual spot auto-promotes the front of the (🏆 WL) queue, tagged with its own mention message', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);
  store.setTournamentLimit(groupId, 1);
  store.addEntry(groupId, 'Derek', 'keith@s.whatsapp.net', false, true, true); // takes the spot
  store.addEntry(groupId, 'Frank', 'bao@s.whatsapp.net', false, true, true); // WL'd - full

  const { ctx } = makeCtx({ sock, groupId, senderId: 'keith@s.whatsapp.net', argText: 'tournament Derek' });
  await listCommands.handleOut(ctx);

  const entries = store.getCurrentEvent(groupId).entries;
  assert.equal(entries.find((e) => e.name === 'Derek').tournament, false); // moved to social only, not removed
  assert.equal(entries.length, 2);
  const bao = entries.find((e) => e.name === 'Frank');
  assert.equal(bao.tournament, true);
  assert.equal(bao.tournamentWaitlisted, false);

  const promoMsg = sock.sentMessages.find((m) => /tournament spot opened up/.test(m.content.text || ''));
  assert.ok(promoMsg, 'expected a tournament-promotion message to have been sent');
  assert.deepEqual(promoMsg.content.mentions, ['bao@s.whatsapp.net']);
});

test('handleTournamentLimit: raising the limit auto-promotes the (🏆 WL) queue and mentions whoever got in', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setTournamentEnabled(groupId, true);
  store.setTournamentLimit(groupId, 1);
  store.addEntry(groupId, 'Derek', 'keith@s.whatsapp.net', false, true, true);
  store.addEntry(groupId, 'Frank', 'bao@s.whatsapp.net', false, true, true); // WL'd - full

  const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '2' });
  await adminCommands.handleTournamentLimit(ctx);

  const entries = store.getCurrentEvent(groupId).entries;
  assert.equal(entries.find((e) => e.name === 'Frank').tournament, true);

  const promoMsg = sock.sentMessages.find((m) => /tournament spot opened up/.test(m.content.text || ''));
  assert.ok(promoMsg, 'expected a tournament-promotion message to have been sent');
  assert.deepEqual(promoMsg.content.mentions, ['bao@s.whatsapp.net']);
});

test('handleClear: rejects non-admins, wipes the list for admins', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);

  const nonAdmin = makeCtx({ sock, groupId, senderId: 'nobody@s.whatsapp.net' });
  await adminCommands.handleClear(nonAdmin.ctx);
  assert.match(nonAdmin.replies[0], /Only a group admin/);
  assert.equal(store.getCurrentEvent(groupId).entries.length, 1);

  const admin = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net' });
  await adminCommands.handleClear(admin.ctx);
  assert.equal(store.getCurrentEvent(groupId).entries.length, 0);
});

test('handleClearpayments: rejects non-admins, wipes duePayments (not entries) for admins, and no-ops with a reply when already empty', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);
  store.newList(groupId, '2026-08-20', {}); // archives Grace into duePayments
  store.addEntry(groupId, 'Henry', 'sam@s.whatsapp.net', false);
  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 1);

  const nonAdmin = makeCtx({ sock, groupId, senderId: 'nobody@s.whatsapp.net' });
  await adminCommands.handleClearpayments(nonAdmin.ctx);
  assert.match(nonAdmin.replies[0], /Only a group admin/);
  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 1);

  const admin = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net' });
  await adminCommands.handleClearpayments(admin.ctx);
  assert.equal(admin.replies.length, 0);
  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 0);
  assert.equal(store.getCurrentEvent(groupId).entries.length, 1); // list untouched

  const alreadyEmpty = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net' });
  await adminCommands.handleClearpayments(alreadyEmpty.ctx);
  assert.match(alreadyEmpty.replies[0], /Nobody currently owes payment/);
});

test('handleCancelSocial: rejects non-admins, wipes the list for admins, keeps duePayments, and marks it cancelled', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);
  store.newList(groupId, '2026-08-20', {}); // archives Grace into duePayments
  store.addEntry(groupId, 'Henry', 'sam@s.whatsapp.net', false);

  const nonAdmin = makeCtx({ sock, groupId, senderId: 'nobody@s.whatsapp.net' });
  await adminCommands.handleCancelSocial(nonAdmin.ctx);
  assert.match(nonAdmin.replies[0], /Only a group admin/);
  assert.equal(store.getCurrentEvent(groupId).entries.length, 1);

  const admin = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net' });
  await adminCommands.handleCancelSocial(admin.ctx);
  const event = store.getCurrentEvent(groupId);
  assert.equal(event.entries.length, 0);
  assert.equal(event.cancelled, true);
  assert.equal(event.duePayments.length, 1); // preserved - cancelling doesn't touch payments
});

// Real request: the automatic resume date belongs IN the cancellation
// announcement itself (not a separate follow-up reply), so it's visible
// to everyone tagged, not just the admin who ran the command.
test('handleCancelSocial: announces the cancellation, @-mentioning everyone who was on the attendance list or waitlist, and includes the automatic resume date in that SAME message', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setDate(groupId, '2026-08-20');
  store.addEntry(groupId, 'Henry', 'sam@s.whatsapp.net', false);
  store.setLimit(groupId, 1);
  store.addEntry(groupId, 'Iris', 'ivy@s.whatsapp.net', false); // waitlisted

  const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net' });
  await adminCommands.handleCancelSocial(ctx);

  const announcement = sock.sentMessages.find((m) => /cancelled/i.test(m.content.text || ''));
  assert.ok(announcement, 'expected a cancellation announcement to have been sent');
  assert.deepEqual(announcement.content.mentions.sort(), ['ivy@s.whatsapp.net', 'sam@s.whatsapp.net'].sort());
  assert.match(announcement.content.text, /Henry/);
  assert.match(announcement.content.text, /Iris/);
  assert.match(announcement.content.text, /automatically start a fresh list for 27th Aug/i);
});

// Same real request as above, but for a long-term (multi-week)
// cancellation with actual entries to tag - confirms the multi-week
// wording AND the resume date both land in the one tagged announcement,
// not just a bare 1-week cancellation.
test('handleCancelSocial: a multi-week cancellation with entries still includes the resume date in the tagged announcement itself', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setDate(groupId, '2026-08-20');
  store.addEntry(groupId, 'Henry', 'sam@s.whatsapp.net', false);

  const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '2' });
  await adminCommands.handleCancelSocial(ctx);

  const announcement = sock.sentMessages.find((m) => /cancelled/i.test(m.content.text || ''));
  assert.ok(announcement, 'expected a cancellation announcement to have been sent');
  assert.match(announcement.content.text, /next 2 weeks/i);
  assert.match(announcement.content.text, /automatically start a fresh list for 3rd Sep/i);
});

test('handleCancelSocial: a plain text reply (no mentions) when nobody was on the list at all', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net' });
  await adminCommands.handleCancelSocial(ctx);

  assert.match(replies[0], /nobody was even signed up/i);
});

test('handleCancelSocial: running it again on an already-cancelled social with no week count is a no-op pointing at the two real options', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.cancelSocial(groupId);

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net' });
  await adminCommands.handleCancelSocial(ctx);

  assert.match(replies[0], /already cancelled/i);
  assert.equal(store.getCurrentEvent(groupId).cancelledWeeks, 1); // unchanged - nothing was given to change it to
});

// Real request: let an admin change how long an ALREADY-cancelled social
// stays cancelled for (extend or shorten), instead of being stuck with
// whatever number they first typed until the whole thing resumes.
test('handleCancelSocial: a week count given while already cancelled UPDATES the duration instead of refusing, without re-wiping entries or re-announcing', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setDate(groupId, '2026-08-20');
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', true);
  store.cancelSocial(groupId, 2); // wipes Grace's entry as part of the real first cancellation

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '5' });
  await adminCommands.handleCancelSocial(ctx);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.cancelledWeeks, 5);
  assert.equal(event.cancelled, true);
  assert.equal(event.date, '2026-08-20'); // original date untouched - the scheduler counts from here
  assert.ok(replies.some((r) => /next 5 weeks/i.test(r)));
  assert.ok(replies.some((r) => /24th Sep/i.test(r))); // 2026-08-20 + 5 weeks
  assert.equal(sock.sentMessages.length, 1); // only the reply above - no second "who's off the hook" announcement, no postList
});

test('handleCancelSocial: shortening an already-cancelled social to 1 week pluralizes correctly', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setDate(groupId, '2026-08-20');
  store.cancelSocial(groupId, 4);

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '1' });
  await adminCommands.handleCancelSocial(ctx);

  assert.equal(store.getCurrentEvent(groupId).cancelledWeeks, 1);
  assert.ok(replies.some((r) => /next 1 week\b/i.test(r)));
  assert.ok(!replies.some((r) => /1 weeks/i.test(r)));
});

// --- Real request: let !cancelsocial take a week count, and tell the
// admin when it'll automatically pick back up on its own - see
// lib/cancelledSocialResumeScheduler.js for the actual automatic resume. ---

test('handleCancelSocial: a bare call cancels exactly 1 week and mentions the automatic resume date', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setDate(groupId, '2026-08-20');

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '' });
  await adminCommands.handleCancelSocial(ctx);

  assert.equal(store.getCurrentEvent(groupId).cancelledWeeks, 1);
  assert.ok(replies.some((r) => /automatically start a fresh list for 27th Aug/i.test(r)));
});

test('handleCancelSocial: "2" cancels this week AND the next, resuming the week after both', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setDate(groupId, '2026-08-20');

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '2' });
  await adminCommands.handleCancelSocial(ctx);

  assert.equal(store.getCurrentEvent(groupId).cancelledWeeks, 2);
  assert.ok(replies.some((r) => /next 2 weeks/i.test(r)));
  assert.ok(replies.some((r) => /3rd Sep/i.test(r))); // 2026-08-20 + 2 weeks
});

test('handleCancelSocial: a non-numeric argText is treated the same as bare (1 week)', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setDate(groupId, '2026-08-20');

  const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'for good' });
  await adminCommands.handleCancelSocial(ctx);

  assert.equal(store.getCurrentEvent(groupId).cancelledWeeks, 1);
});

test('handleCancelSocial: a huge week count is clamped to a sane maximum rather than taken literally', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setDate(groupId, '2026-08-20');

  const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '9999' });
  await adminCommands.handleCancelSocial(ctx);

  assert.equal(store.getCurrentEvent(groupId).cancelledWeeks, 52);
});

// Real request: an admin should be able to cancel a social outright -
// distinct from !clear (list.js's own tests cover the ordinary case).
// This confirms the two commands actually diverge: !clear leaves the
// list open for people to re-sign-up under the same date, !cancelsocial
// blocks that until !newlist.
test('handleIn: refuses a bare !in against a cancelled social, but a fresh !newlist re-opens signups', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.cancelSocial(groupId);

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'alex@s.whatsapp.net', senderName: 'Grace', argText: '' });
  await listCommands.handleIn(ctx);
  assert.equal(store.getCurrentEvent(groupId).entries.length, 0);
  assert.match(replies[0], /cancelled/i);

  const admin = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '20/08' });
  await adminCommands.handleNewlist(admin.ctx);

  const after = makeCtx({ sock, groupId, senderId: 'alex@s.whatsapp.net', senderName: 'Grace', argText: '' });
  await listCommands.handleIn(after.ctx);
  assert.equal(store.getCurrentEvent(groupId).entries.length, 1);
});

// Real bug report: handleOut had no matching guard - leaving a cancelled
// social was silently a no-op instead of telling the sender it's
// cancelled, unlike handleIn's own check just above.
test('handleOut: refuses a bare !out against a cancelled social, with its own reply', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', true);
  store.cancelSocial(groupId);

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'alex@s.whatsapp.net', senderName: 'Grace', argText: '' });
  await listCommands.handleOut(ctx);
  assert.match(replies[0], /cancelled/i);
});

test('handleLimit: raising the limit promotes people off the waitlist with a tagged mention', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setLimit(groupId, 1);
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);
  store.addEntry(groupId, 'Henry', 'sam@s.whatsapp.net', false); // waitlisted, limit is 1

  const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '2' });
  await adminCommands.handleLimit(ctx);

  const promoMsg = sock.sentMessages.find((m) => /Off the waitlist/.test(m.content.text || ''));
  assert.ok(promoMsg, 'expected a promotion message to have been sent');
  assert.deepEqual(promoMsg.content.mentions, ['sam@s.whatsapp.net']);
  assert.equal(store.getCurrentEvent(groupId).entries.length, 2);
});

test('handleDefaults: bare command shows all-unset defaults, and respects the admin gate', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const status = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await adminCommands.handleDefaults(status.ctx);
  assert.match(status.replies[0], /not set/);

  const nonAdmin = makeCtx({ sock, groupId, senderId: 'nobody@s.whatsapp.net', argText: 'courts 13-18' });
  await adminCommands.handleDefaults(nonAdmin.ctx);
  assert.match(nonAdmin.replies[0], /Only a group admin/);
  assert.equal(store.getListDefaults(groupId).courts, null);
});

test('handleDefaults: sets and clears the default courts', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const invalid = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'courts not courts' });
  await adminCommands.handleDefaults(invalid.ctx);
  assert.match(invalid.replies[0], /isn't a valid court list/);

  const set = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'courts 13-18' });
  await adminCommands.handleDefaults(set.ctx);
  assert.match(set.replies[0], /Default courts set to 13-18/);
  assert.equal(store.getListDefaults(groupId).courts, '13-18');
  assert.equal(store.getListDefaults(groupId).courtCount, 6);

  const cleared = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'courts off' });
  await adminCommands.handleDefaults(cleared.ctx);
  assert.match(cleared.replies[0], /Default courts cleared/);
  assert.equal(store.getListDefaults(groupId).courts, null);
});

test('handleDefaults: sets and clears the default time', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const set = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'time 8PM start' });
  await adminCommands.handleDefaults(set.ctx);
  assert.match(set.replies[0], /Default time set to "8PM start"/);
  assert.equal(store.getListDefaults(groupId).time, '8PM start');

  const cleared = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'time off' });
  await adminCommands.handleDefaults(cleared.ctx);
  assert.match(cleared.replies[0], /Default time cleared/);
  assert.equal(store.getListDefaults(groupId).time, null);
});

test('handleDefaults: sets and clears the default attendance limit, rejecting a non-positive-integer value', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const invalid = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'limit abc' });
  await adminCommands.handleDefaults(invalid.ctx);
  assert.match(invalid.replies[0], /isn't a valid limit/);

  const set = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'limit 20' });
  await adminCommands.handleDefaults(set.ctx);
  assert.match(set.replies[0], /Default limit set to 20/);
  assert.equal(store.getListDefaults(groupId).limit, 20);

  const cleared = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'limit off' });
  await adminCommands.handleDefaults(cleared.ctx);
  assert.match(cleared.replies[0], /Default limit cleared/);
  assert.equal(store.getListDefaults(groupId).limit, null);
});

test('handleDefaults: sets and clears the default tournament limit, rejecting a non-positive-integer value', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const invalid = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'tournamentlimit abc' });
  await adminCommands.handleDefaults(invalid.ctx);
  assert.match(invalid.replies[0], /isn't a valid limit/);

  const set = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'tournamentlimit 16' });
  await adminCommands.handleDefaults(set.ctx);
  assert.match(set.replies[0], /Default tournament limit set to 16/);
  assert.equal(store.getListDefaults(groupId).tournamentLimit, 16);

  const cleared = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'tournamentlimit off' });
  await adminCommands.handleDefaults(cleared.ctx);
  assert.match(cleared.replies[0], /Default tournament limit cleared/);
  assert.equal(store.getListDefaults(groupId).tournamentLimit, null);
});

test('handleDefaults: "clear" resets all four defaults at once, and a fresh !newlist stops using them', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setListDefaultCourts(groupId, '13-18');
  store.setListDefaultTime(groupId, '8PM start');
  store.setListDefaultLimit(groupId, 20);
  store.setListDefaultTournamentLimit(groupId, 16);
  store.setCourts(groupId, '1, 2');
  store.setTime(groupId, '6PM start');

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'clear' });
  await adminCommands.handleDefaults(ctx);
  assert.match(replies[0], /cleared/);
  assert.deepEqual(store.getListDefaults(groupId), {
    courts: null,
    courtCount: null,
    time: null,
    limit: null,
    tournamentLimit: null,
  });

  store.newList(groupId, '2026-08-20', {});
  const event = store.getCurrentEvent(groupId);
  assert.equal(event.courts, '1, 2'); // carried forward, no default to override it
  assert.equal(event.time, '6PM start');
  assert.equal(event.limit, 2 * store.PLAYERS_PER_COURT); // auto-scaled from courts, no limit default to override it
});

test('handleCourts: plain "!courts 13-18" replaces the whole court list (rejects non-admins first)', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setCourts(groupId, '1-4');

  const nonAdmin = makeCtx({ sock, groupId, senderId: 'nobody@s.whatsapp.net', argText: '13-18' });
  await adminCommands.handleCourts(nonAdmin.ctx);
  assert.match(nonAdmin.replies[0], /Only a group admin/);
  assert.equal(store.getCurrentEvent(groupId).courts, '1-4');

  const admin = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '13-18' });
  await adminCommands.handleCourts(admin.ctx);
  assert.equal(store.getCurrentEvent(groupId).courts, '13-18'); // replaced, not merged
});

test('handleCourts: leading "add" merges into the existing courts instead of replacing them', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setCourts(groupId, '13-18');

  const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'add 1' });
  await adminCommands.handleCourts(ctx);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.courts, '1, 13-18');
  assert.equal(event.courtCount, 7);
});

test('handleCourts: leading "extra" is a synonym for "add"', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setCourts(groupId, '13-18');

  const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'extra 12-14' });
  await adminCommands.handleCourts(ctx);

  assert.equal(store.getCurrentEvent(groupId).courts, '12-18');
});

test('handleCourts: "add" with nothing set yet just sets those courts (equivalent to a plain !courts)', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'add 12-14' });
  await adminCommands.handleCourts(ctx);

  assert.equal(store.getCurrentEvent(groupId).courts, '12-14');
});

test('handleCourts: raising via "add" promotes off the waitlist with a tagged mention, same as a plain !courts change', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setCourts(groupId, '1'); // limit = PLAYERS_PER_COURT
  for (let i = 0; i < store.PLAYERS_PER_COURT; i += 1) {
    store.addEntry(groupId, `P${i}`, `p${i}@s.whatsapp.net`, false);
  }
  store.addEntry(groupId, 'Waity', 'waity@s.whatsapp.net', false); // waitlisted

  const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'add 2' });
  await adminCommands.handleCourts(ctx);

  const promoMsg = sock.sentMessages.find((m) => /Off the waitlist/.test(m.content.text || ''));
  assert.ok(promoMsg, 'expected a promotion message to have been sent');
  assert.deepEqual(promoMsg.content.mentions, ['waity@s.whatsapp.net']);
});

test('handleCourts: an invalid "add" value gets a distinct, add-specific error message', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setCourts(groupId, '13-18');

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'add not-a-court' });
  await adminCommands.handleCourts(ctx);

  assert.match(replies[0], /isn't a valid court list to add/);
  assert.equal(store.getCurrentEvent(groupId).courts, '13-18'); // unchanged
});

test('handleAllow: moves people off the waitlist with a tagged mention', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setLimit(groupId, 1);
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);
  store.addEntry(groupId, 'Henry', 'sam@s.whatsapp.net', false); // waitlisted

  const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '1' });
  await adminCommands.handleAllow(ctx);

  const promoMsg = sock.sentMessages.find((m) => /Off the waitlist/.test(m.content.text || ''));
  assert.ok(promoMsg, 'expected a promotion message to have been sent');
  assert.deepEqual(promoMsg.content.mentions, ['sam@s.whatsapp.net']);
});

test('handleAllow does not raise the limit, so a later handleOut does not auto-promote while attendance is still at/over it', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setLimit(groupId, 2);
  store.addEntry(groupId, 'A', 'a@s.whatsapp.net', false, true); // self: true, so bare !out below can find it
  store.addEntry(groupId, 'B', 'b@s.whatsapp.net', false);
  store.addEntry(groupId, 'C', 'c@s.whatsapp.net', false); // waitlisted

  const allow = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '1' });
  await adminCommands.handleAllow(allow.ctx);
  assert.equal(store.getLimit(groupId), 2, 'limit should be unchanged by !allow');
  assert.deepEqual(store.getCurrentEvent(groupId).entries.map((e) => e.name), ['A', 'B', 'C']);

  // A leaves - attendance drops from 3 to 2, still AT the limit of 2, so
  // nobody should be auto-promoted (there's nobody left on the waitlist to
  // promote in this case anyway, but the key assertion is entries stays at
  // 2 without error and no NEW promotion message is sent as a result of
  // this !out - only compare messages sent from here on, since !allow's
  // own promotion tag for C is already in sock.sentMessages).
  const messagesBeforeOut = sock.sentMessages.length;
  const out = makeCtx({ sock, groupId, senderId: 'a@s.whatsapp.net', argText: '' });
  await listCommands.handleOut(out.ctx);
  assert.deepEqual(store.getCurrentEvent(groupId).entries.map((e) => e.name), ['B', 'C']);
  const newMessages = sock.sentMessages.slice(messagesBeforeOut);
  const promoMsgAfterOut = newMessages.find((m) => /Off the waitlist/.test(m.content.text || ''));
  assert.equal(promoMsgAfterOut, undefined, 'no promotion should happen while still at the limit');
});

test('handleNewlist: rejects an invalid date, accepts a valid one and applies details', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const bad = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'not-a-date' });
  await adminCommands.handleNewlist(bad.ctx);
  assert.match(bad.replies[0], /isn't a valid date/);

  const good = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '20/08 EBC | 13-18 | 8PM start' });
  await adminCommands.handleNewlist(good.ctx);
  const event = store.getCurrentEvent(groupId);
  assert.equal(event.location, 'EBC');
  assert.equal(event.courtCount, 6);
  assert.equal(event.time, '8PM start');
});

// Real request: a brand new list shouldn't have to wait for
// lib/weather.js's next scheduled 4pm refresh just to show its weather
// line - !newlist fetches it immediately so the FIRST posted list
// already has it (see commands/admin.js's handleNewlist).
test('handleNewlist: fetches this fresh cycle\'s weather immediately rather than leaving it null until the next scheduled refresh', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  // A location unique to THIS test, never used by any other !newlist test
  // in this file - lib/weather.js's geocode cache is a module-level
  // singleton shared across every test in this process, so reusing a
  // common location like "EBC" (already geocoded - and cached as null -
  // by other tests under the file's default no-op fetch stub above)
  // would make this test's own fetch override never actually get called.
  const location = 'Weather Integration Test Venue';
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    if (url.includes('nominatim')) {
      return { ok: true, json: async () => [{ lat: '-37.95', lon: '145.15' }] };
    }
    // Echoes back whatever date was actually requested, since the real
    // resolved date (parseTypedDate's "next upcoming occurrence of DD/MM")
    // depends on today's own date, not something worth duplicating here.
    // No !time is given below, so this always falls back to the daily
    // min/max range rather than a specific-hour reading.
    const requestedDate = new URL(url).searchParams.get('start_date');
    return { ok: true, json: async () => ({ daily: { time: [requestedDate], weathercode: [0], temperature_2m_max: [25], temperature_2m_min: [18] } }) };
  };
  try {
    const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: `20/08 ${location}` });
    await adminCommands.handleNewlist(ctx);
  } finally {
    global.fetch = realFetch;
  }
  const event = store.getCurrentEvent(groupId);
  assert.deepEqual(event.weather, { date: event.date, location, icon: '☀️', tempMinC: 18, tempMaxC: 25 });
});

// Integration check that the actual wiring (not just lib/paymentReminder.js
// in isolation - see test/paymentReminder.test.js for its own thorough
// coverage) really fires after a typed/AI-mapped !newlist, same hook
// lib/scheduledListAdvance.js's advanceToFreshList() uses for the
// auto-newlist/cancelled-resume schedulers.
test('handleNewlist: also checks/sends the outstanding-payment reminder for a debt that\'s aged 7+ days', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
  const oldOwedSince = `${oldDate.getUTCFullYear()}-${String(oldDate.getUTCMonth() + 1).padStart(2, '0')}-${String(oldDate.getUTCDate()).padStart(2, '0')}`;
  store.applyListUpdate(groupId, { attendance: [], waitlist: [], duePayments: [{ name: 'Grace', owedSince: oldOwedSince }] }, 'editor@s.whatsapp.net', true);

  const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '20/08 EBC | 13-18 | 8PM start' });
  await adminCommands.handleNewlist(ctx);

  const reminder = sock.sentMessages.find((m) => /still waiting on payment/i.test(m.content.text || ''));
  assert.ok(reminder, 'expected the outstanding-payment reminder to have been sent after !newlist');
  assert.match(reminder.content.text, /Grace/);
});

test('handleNewlist: "same" (in place of a date) reuses the current list\'s day of the week', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.newList(groupId, '2026-08-20', {}); // a Thursday

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'same' });
  await adminCommands.handleNewlist(ctx.ctx);

  const newDate = store.getCurrentEvent(groupId).date;
  const [y, m, d] = newDate.split('-').map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const originalWeekday = new Date(Date.UTC(2026, 7, 20)).getUTCDay();
  assert.equal(weekday, originalWeekday); // same day of the week
  assert.equal(ctx.replies.length, 0); // quiet on success, same as a typed date
});

test('handleNewlist: "same" is case-insensitive and combines with location/courts/time and a "with <names>" clause', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setLimit(groupId, null); // isolate from the default per-group limit
  store.newList(groupId, '2026-08-20', {});

  const ctx = makeCtx({
    sock,
    groupId,
    senderId: 'admin@s.whatsapp.net',
    argText: 'SAME EBC | 13-18 | 8PM start with Alice, Bob',
  });
  await adminCommands.handleNewlist(ctx.ctx);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.location, 'EBC');
  assert.equal(event.courtCount, 6);
  assert.equal(event.time, '8PM start');
  assert.deepEqual(event.entries.map((e) => e.name), ['Alice', 'Bob']);
});

test('handleNewlist: "same" on a list that never had a date set replies with a clear error instead of guessing', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'same' });
  await adminCommands.handleNewlist(ctx.ctx);

  assert.match(ctx.replies[0], /doesn't have a date set yet/);
  assert.ok(!store.getCurrentEvent(groupId).date); // untouched, no list started
});

test('handleNewlist: a trailing "with <names>" clause pre-populates the brand new list, in order', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setLimit(groupId, null); // isolate this test from the default per-group limit of 6

  const ctx = makeCtx({
    sock,
    groupId,
    senderId: 'admin@s.whatsapp.net',
    argText: '20/08 EBC | 13-18 | 8PM start with Alice, Bob, Carla',
  });
  await adminCommands.handleNewlist(ctx.ctx);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.location, 'EBC');
  assert.deepEqual(event.entries.map((e) => e.name), ['Alice', 'Bob', 'Carla']);
  // Attributed to the admin who ran !newlist, but not marked `self` -
  // none of these three ran the command themselves.
  assert.ok(event.entries.every((e) => e.addedBy === 'admin@s.whatsapp.net' && e.self === false));
});

test('handleNewlist: a trailing "with <names>" clause also accepts "and" as a separator, e.g. "with Alice, Bob and Carla"', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setLimit(groupId, null);

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '20/08 with Alice, Bob and Carla' });
  await adminCommands.handleNewlist(ctx.ctx);

  const event = store.getCurrentEvent(groupId);
  assert.deepEqual(event.entries.map((e) => e.name), ['Alice', 'Bob', 'Carla']);
});

test('handleNewlist: "with <names>" works with no location/courts/time mentioned at all', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '20/08 with Alice, Bob, Carla' });
  await adminCommands.handleNewlist(ctx.ctx);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.location, null);
  assert.deepEqual(event.entries.map((e) => e.name), ['Alice', 'Bob', 'Carla']);
});

test('handleNewlist: "with <names>" still respects the new list\'s own limit, waitlisting anyone over it', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const ctx = makeCtx({
    sock,
    groupId,
    senderId: 'admin@s.whatsapp.net',
    argText: '20/08 with Alice, Bob, Carla, Xavier, Yusuf, Zoe, Theo', // limit defaults to 6
  });
  await adminCommands.handleNewlist(ctx.ctx);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.entries.length, 6);
  assert.deepEqual(event.waitlist.map((e) => e.name), ['Theo']);
});

test('handleNewlist: without a "with" clause and no saved regulars, nothing is added to the brand new list (unchanged behavior)', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '20/08 EBC' });
  await adminCommands.handleNewlist(ctx.ctx);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.entries.length, 0);
});

test('handleNewlist: "with regular players" pre-populates from the saved roster, and can combine with an explicit extra name', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setRegularPlayers(groupId, ['Alice', 'Bob', 'Carla']);

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '20/08 with regular players, Extra Guest' });
  await adminCommands.handleNewlist(ctx.ctx);

  const event = store.getCurrentEvent(groupId);
  assert.deepEqual(event.entries.map((e) => e.name), ['Alice', 'Bob', 'Carla', 'Extra Guest']);
});

test('handleNewlist: "with regular players" on an empty saved roster adds nobody and mentions it', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '20/08 with regular players' });
  await adminCommands.handleNewlist(ctx.ctx);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.entries.length, 0);
  assert.ok(ctx.replies.some((r) => /none saved yet/i.test(r)));
});

test('handleNewlist: the saved regulars roster is always added, but social only by default, even with no "with" clause at all', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setTournamentEnabled(groupId, true);
  store.setRegularPlayers(groupId, ['Alice', 'Bob', 'Carla']);

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '20/08 EBC' });
  await adminCommands.handleNewlist(ctx.ctx);

  const event = store.getCurrentEvent(groupId);
  assert.deepEqual(event.entries.map((e) => e.name), ['Alice', 'Bob', 'Carla']);
  assert.ok(event.entries.every((e) => e.tournament === false));
});

test('handleNewlist: an explicit "with <names>" clause and the merged-in regulars are both social only by default', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setTournamentEnabled(groupId, true);
  store.setRegularPlayers(groupId, ['Alice', 'Bob']);

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '20/08 with Extra Guest' });
  await adminCommands.handleNewlist(ctx.ctx);

  const event = store.getCurrentEvent(groupId);
  assert.deepEqual(event.entries.map((e) => e.name), ['Extra Guest', 'Alice', 'Bob']);
  const byName = Object.fromEntries(event.entries.map((e) => [e.name, e]));
  assert.equal(byName['Extra Guest'].tournament, false);
  assert.equal(byName['Alice'].tournament, false);
  assert.equal(byName['Bob'].tournament, false);
});

test('handleNewlist: a regular also explicitly named in "with <names>" is added once, still social only by default', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setTournamentEnabled(groupId, true);
  store.setRegularPlayers(groupId, ['Alice', 'Bob']);

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '20/08 with Alice, Extra Guest' });
  await adminCommands.handleNewlist(ctx.ctx);

  const event = store.getCurrentEvent(groupId);
  assert.deepEqual(event.entries.map((e) => e.name), ['Alice', 'Extra Guest', 'Bob']);
  const byName = Object.fromEntries(event.entries.map((e) => [e.name, e]));
  assert.equal(byName['Alice'].tournament, false);
  assert.equal(byName['Bob'].tournament, false);
  assert.equal(byName['Extra Guest'].tournament, false);
  assert.ok(!ctx.replies.some((r) => /already on the list/i.test(r)));
});

// Real request: let an admin opt SOME saved regulars into the tournament
// every cycle while the rest stay social only (the default), via
// !regulars tournament (store.js's regularPlayersTournament/
// setRegularPlayerTournamentPreference).
test('handleNewlist: a regular marked "!regulars tournament" is opted in, while the rest of the roster stays social only (the default)', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setTournamentEnabled(groupId, true);
  store.setRegularPlayers(groupId, ['Alice', 'Bob', 'Carla']);
  store.setRegularPlayerTournamentPreference(groupId, ['Bob'], true);

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '20/08 EBC' });
  await adminCommands.handleNewlist(ctx.ctx);

  const event = store.getCurrentEvent(groupId);
  const byName = Object.fromEntries(event.entries.map((e) => [e.name, e]));
  assert.equal(byName['Alice'].tournament, false);
  assert.equal(byName['Bob'].tournament, true);
  assert.equal(byName['Carla'].tournament, false);
});

test('handleIn: "regular players" adds the saved roster, and none of the added entries are marked self', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setRegularPlayers(groupId, ['Alice', 'Bob']);

  const { ctx } = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', senderName: 'Preston', argText: 'regular players' });
  await listCommands.handleIn(ctx);

  const event = store.getCurrentEvent(groupId);
  assert.deepEqual(event.entries.map((e) => e.name), ['Alice', 'Bob']);
  assert.ok(event.entries.every((e) => e.self === false));
});

test('handleIn: "regular players" with an empty saved roster adds nobody and explains why', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', senderName: 'Preston', argText: 'regular players' });
  await listCommands.handleIn(ctx);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.entries.length, 0);
  assert.ok(replies.some((r) => /none saved yet/i.test(r)));
});

test('handleRegulars: bare command shows "(none set)" for a brand new group, and the roster once set', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const empty = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await adminCommands.handleRegulars(empty.ctx);
  assert.match(empty.replies[0], /none set/i);

  store.setRegularPlayers(groupId, ['Alice', 'Bob']);
  const shown = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await adminCommands.handleRegulars(shown.ctx);
  assert.match(shown.replies[0], /1\. Alice/);
  assert.match(shown.replies[0], /2\. Bob/);
});

test('handleRegulars: only an admin can REPLACE the whole roster - a non-admin\'s attempt is refused', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const ctx = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', argText: 'Alice, Bob' });
  await adminCommands.handleRegulars(ctx.ctx);
  assert.match(ctx.replies[0], /only a group admin/i);
  assert.deepEqual(store.getRegularPlayers(groupId), []);
});

test('handleRegulars: only an admin can "clear" the roster - a non-admin\'s attempt is refused', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setRegularPlayers(groupId, ['Alice']);

  const ctx = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', argText: 'clear' });
  await adminCommands.handleRegulars(ctx.ctx);
  assert.match(ctx.replies[0], /only a group admin/i);
  assert.deepEqual(store.getRegularPlayers(groupId), ['Alice']);
});

// Real request: add/remove should be open to anyone, not just admins - a
// regular typing themselves in/out, or anyone adding a friend who's
// becoming a regular, shouldn't need to flag down an admin for it.
test('handleRegulars: "add <names>" is open to ANYONE, not just admins', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setRegularPlayers(groupId, ['Alice']);

  const ctx = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', argText: 'add Bob' });
  await adminCommands.handleRegulars(ctx.ctx);

  assert.deepEqual(store.getRegularPlayers(groupId), ['Alice', 'Bob']);
  assert.doesNotMatch(ctx.replies.join('\n'), /only a group admin/i);
});

test('handleRegulars: "remove <names>" is open to ANYONE, not just admins', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setRegularPlayers(groupId, ['Alice', 'Bob']);

  const ctx = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', argText: 'remove Bob' });
  await adminCommands.handleRegulars(ctx.ctx);

  assert.deepEqual(store.getRegularPlayers(groupId), ['Alice']);
  assert.doesNotMatch(ctx.replies.join('\n'), /only a group admin/i);
});

test('handleRegulars: a plain name list REPLACES the whole roster', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setRegularPlayers(groupId, ['Old Player']);

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'Alice, Bob, Carla' });
  await adminCommands.handleRegulars(ctx.ctx);

  assert.deepEqual(store.getRegularPlayers(groupId), ['Alice', 'Bob', 'Carla']);
});

test('handleRegulars: a plain name list also accepts "and" as a separator, e.g. "Alice, Bob and Carla"', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'Alice, Bob and Carla' });
  await adminCommands.handleRegulars(ctx.ctx);

  assert.deepEqual(store.getRegularPlayers(groupId), ['Alice', 'Bob', 'Carla']);
});

test('handleRegulars: "add <names>" appends to the existing roster without duplicating an already-present name', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setRegularPlayers(groupId, ['Alice', 'Bob']);

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'add Bob, Patrick' });
  await adminCommands.handleRegulars(ctx.ctx);

  assert.deepEqual(store.getRegularPlayers(groupId), ['Alice', 'Bob', 'Patrick']);
});

test('handleRegulars: "remove <names>" removes matching names, case/whitespace-insensitively, and leaves the rest', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setRegularPlayers(groupId, ['Alice', 'Bob', 'Carla']);

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'remove  bob ' });
  await adminCommands.handleRegulars(ctx.ctx);

  assert.deepEqual(store.getRegularPlayers(groupId), ['Alice', 'Carla']);
});

test('handleRegulars: "clear" empties the roster', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setRegularPlayers(groupId, ['Alice', 'Bob']);

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'clear' });
  await adminCommands.handleRegulars(ctx.ctx);

  assert.deepEqual(store.getRegularPlayers(groupId), []);
});

test('handleRegulars: "tournament <names>" opts existing regulars into the tournament, shown annotated in the bare view', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setRegularPlayers(groupId, ['Alice', 'Bob']);

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'tournament Bob' });
  await adminCommands.handleRegulars(ctx.ctx);

  assert.deepEqual(store.getRegularPlayersTournament(groupId), ['Bob']);
  assert.match(ctx.replies[0], /1\. Alice\n2\. Bob \(🏆 tournament\)/);

  const view = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await adminCommands.handleRegulars(view.ctx);
  assert.match(view.replies[0], /Bob \(🏆 tournament\)/);
});

test('handleRegulars: "tournament <names>" also adds a name to the roster if it wasn\'t on it yet', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setRegularPlayers(groupId, ['Alice']);

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'tournament Bob' });
  await adminCommands.handleRegulars(ctx.ctx);

  assert.deepEqual(store.getRegularPlayers(groupId), ['Alice', 'Bob']);
  assert.deepEqual(store.getRegularPlayersTournament(groupId), ['Bob']);
});

test('handleRegulars: "social <names>" un-marks a regular back to the social-only default', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setRegularPlayers(groupId, ['Alice', 'Bob']);
  store.setRegularPlayerTournamentPreference(groupId, ['Alice', 'Bob'], true);

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'social Bob' });
  await adminCommands.handleRegulars(ctx.ctx);

  assert.deepEqual(store.getRegularPlayersTournament(groupId), ['Alice']);
  assert.doesNotMatch(ctx.replies[0], /Bob \(🏆 tournament\)/);
});

test('handleRegulars: only an admin can opt a regular into the tournament or back to social only', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setRegularPlayers(groupId, ['Alice']);

  const ctx = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', argText: 'tournament Alice' });
  await adminCommands.handleRegulars(ctx.ctx);

  assert.match(ctx.replies[0], /only a group admin/i);
  assert.deepEqual(store.getRegularPlayersTournament(groupId), []);
});

// --- !exempt (who never needs to pay) - same add/remove/clear/replace shape
// as !regulars above, just backed by getPaymentExempt/setPaymentExempt.

test('handleExempt: bare command shows "(none set)" for a brand new group, and the roster once set', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const empty = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await adminCommands.handleExempt(empty.ctx);
  assert.match(empty.replies[0], /none set/i);

  store.setPaymentExempt(groupId, ['Alice', 'Bob']);
  const shown = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await adminCommands.handleExempt(shown.ctx);
  assert.match(shown.replies[0], /1\. Alice/);
  assert.match(shown.replies[0], /2\. Bob/);
});

test('handleExempt: only an admin can change it - a non-admin\'s attempt to set it is refused', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const ctx = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', argText: 'Alice, Bob' });
  await adminCommands.handleExempt(ctx.ctx);
  assert.match(ctx.replies[0], /only a group admin/i);
  assert.deepEqual(store.getPaymentExempt(groupId), []);
});

test('handleExempt: a plain name list REPLACES the whole roster', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setPaymentExempt(groupId, ['Old Name']);

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'Alice, Bob, Carla' });
  await adminCommands.handleExempt(ctx.ctx);

  assert.deepEqual(store.getPaymentExempt(groupId), ['Alice', 'Bob', 'Carla']);
});

test('handleExempt: a plain name list also accepts "and" as a separator, e.g. "Alice, Bob and Carla"', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'Alice, Bob and Carla' });
  await adminCommands.handleExempt(ctx.ctx);

  assert.deepEqual(store.getPaymentExempt(groupId), ['Alice', 'Bob', 'Carla']);
});

test('handleExempt: "add <names>" appends to the existing roster without duplicating an already-present name', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setPaymentExempt(groupId, ['Alice', 'Bob']);

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'add Bob, Patrick' });
  await adminCommands.handleExempt(ctx.ctx);

  assert.deepEqual(store.getPaymentExempt(groupId), ['Alice', 'Bob', 'Patrick']);
});

test('handleExempt: "remove <names>" removes matching names, case/whitespace-insensitively, and leaves the rest', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setPaymentExempt(groupId, ['Alice', 'Bob', 'Carla']);

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'remove  bob ' });
  await adminCommands.handleExempt(ctx.ctx);

  assert.deepEqual(store.getPaymentExempt(groupId), ['Alice', 'Carla']);
});

test('handleExempt: "clear" empties the roster', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setPaymentExempt(groupId, ['Alice', 'Bob']);

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'clear' });
  await adminCommands.handleExempt(ctx.ctx);

  assert.deepEqual(store.getPaymentExempt(groupId), []);
});

test('handleExempt: an exempt name never ends up owing anything, even after attending and a !newlist transition', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setPaymentExempt(groupId, ['Alice']);
  store.setDate(groupId, '2026-08-13');
  store.addEntry(groupId, 'Alice', 'h@s.whatsapp.net', false);
  store.addEntry(groupId, 'Grace', 'a@s.whatsapp.net', false);

  store.newList(groupId, '2026-08-20', {});

  const due = store.getCurrentEvent(groupId).duePayments;
  assert.deepEqual(due.map((e) => e.name), ['Grace']);
});

// --- !paid with multiple entries per name (owing for 2+ separate events) --

test('handlePaid: an explicit name with TWO entries (owes for two separate events) is cleared entirely by one !paid <name>', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setDate(groupId, '2026-08-13');
  store.addEntry(groupId, 'Grace', 'a@s.whatsapp.net', false);
  store.newList(groupId, '2026-08-20', {});
  store.addEntry(groupId, 'Grace', 'a@s.whatsapp.net', false);
  store.newList(groupId, '2026-08-27', {}); // Grace now owes twice

  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 2);

  const { ctx } = makeCtx({ sock, groupId, senderId: 'someone@s.whatsapp.net', argText: 'Grace' });
  await listCommands.handlePaid(ctx);

  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 0);
});

test('handlePaid: a bare "!paid" (no name) with TWO entries under the SAME name is NOT ambiguous - it clears both at once', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setDate(groupId, '2026-08-13');
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false, true); // self: true
  store.newList(groupId, '2026-08-20', {});
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false, true);
  store.newList(groupId, '2026-08-27', {}); // Grace owes twice, both self-added under the same name

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'alex@s.whatsapp.net', argText: '' });
  await listCommands.handlePaid(ctx);

  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 0);
  assert.ok(!replies.some((r) => /more than one entry/i.test(r)));
});

test('handlePaid: a bare "!paid" (no name) with entries under TWO DIFFERENT names IS still ambiguous', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setDate(groupId, '2026-08-13');
  store.addEntry(groupId, 'Max', 'max@s.whatsapp.net', false, true); // self-added as "Max"
  store.newList(groupId, '2026-08-20', {});
  store.addEntry(groupId, 'Maxwell', 'max@s.whatsapp.net', false, true); // same person, different name this cycle
  store.newList(groupId, '2026-08-27', {});

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'max@s.whatsapp.net', argText: '' });
  await listCommands.handlePaid(ctx);

  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 2); // nothing cleared
  assert.match(replies[0], /more than one entry/i);
  // Real request: a reply to THIS message should be able to answer it (see
  // lib/helpers.js's formatClarifyingQuestion, and index.js's
  // messageMentionsBot/handleAiMention for how a reply is actually picked
  // up) - the nudge is what tells the sender that's even possible.
  assert.match(replies[0], /reply to this message/i);
});

// --- "Trying to pay early": a bare or named "!paid" that comes up empty
// gets a different, more accurate reply when the target is actually on
// the CURRENT attendance/waitlist (just not archived into the payment
// list yet) versus genuinely not owing anything at all - see
// isOnCurrentAttendance's doc comment in commands/list.js. ---

test('handlePaid: bare "!paid" from someone on the CURRENT list (not due yet) gets the "payment list isn\'t up yet" reply, not "good news"', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.addEntry(groupId, 'Isaac', 'isaac@s.whatsapp.net', false, true); // on THIS list, nothing archived yet

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'isaac@s.whatsapp.net', senderName: 'Isaac', argText: '' });
  await listCommands.handlePaid(ctx);

  assert.match(replies[0], /payment list isn't up yet/i);
  assert.ok(!/good news/i.test(replies[0]));
});

test('handlePaid: bare "!paid" from someone NOT on the list at all, and not due, still gets the plain "good news" reply', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'ghost@s.whatsapp.net', senderName: 'Ghost', argText: '' });
  await listCommands.handlePaid(ctx);

  assert.match(replies[0], /good news - you're not on the payment list/i);
});

test('handlePaid: someone on the WAITLIST (not just entries) still counts as "on the current list" for the early-payment message', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setLimit(groupId, 0); // force straight onto the waitlist
  store.addEntry(groupId, 'Kyra', 'kyra@s.whatsapp.net', false, true);
  assert.equal(store.getCurrentEvent(groupId).waitlist.length, 1); // sanity-check the setup

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'kyra@s.whatsapp.net', senderName: 'Kyra', argText: '' });
  await listCommands.handlePaid(ctx);

  assert.match(replies[0], /payment list isn't up yet/i);
});

test('handlePaid: an explicitly named "!paid <name>" for someone on the CURRENT list gets the clearer "not up yet" reason, not the generic one', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.addEntry(groupId, 'Lincoln', 'lincoln@s.whatsapp.net', false, true);

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'other@s.whatsapp.net', argText: 'Lincoln' });
  await listCommands.handlePaid(ctx);

  assert.match(replies[0], /Lincoln isn't on the payment list yet - they're on the CURRENT list/);
});

test('handlePaid: an explicitly named "!paid <name>" for a genuinely unknown name still gets the original, generic rejection', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'other@s.whatsapp.net', argText: 'Nobody' });
  await listCommands.handlePaid(ctx);

  assert.match(replies[0], /Nobody is not on the payment list, perhaps they signed up under a different name/);
});

// Real bug report: a due-payment entry stored under an ABBREVIATED name
// (e.g. "Chhay", added by someone else) doesn't exactly match the sender's
// full WhatsApp push name ("Chhay Lim") - resolveOwnDue's bare-self lookup
// now falls back to the same unambiguous fuzzy matching as the !out paths
// above (findUnambiguousFuzzyNameMatch, commands/list.js) as a last resort.
test('handlePaid: bare "!paid" resolves the sender\'s own due entry via fuzzy name matching when it was stored under an abbreviated name', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.addEntry(groupId, 'Chhay', 'admin@s.whatsapp.net', true, false);
  store.newList(groupId, '2026-08-20', {}); // archives into duePayments

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'chhay@s.whatsapp.net', senderName: 'Chhay Lim', argText: '' });
  await listCommands.handlePaid(ctx);

  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 0, 'expected the fuzzy-matched "Chhay" due entry to be cleared');
  assert.ok(!replies.some((r) => /not on the payment list/i.test(r)));
});

// Negative case: two plausible fuzzy candidates - deliberately matches
// nothing rather than guessing, same as the !out paths above.
test('handlePaid: bare "!paid" does NOT fuzzy-match a due entry when the sender\'s name is ambiguous between two stored entries', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.addEntry(groupId, 'Chhay Lim', 'admin@s.whatsapp.net', true, false);
  store.addEntry(groupId, 'Chhay Wong', 'other@s.whatsapp.net', true, false);
  store.newList(groupId, '2026-08-20', {});

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'chhay@s.whatsapp.net', senderName: 'Chhay', argText: '' });
  await listCommands.handlePaid(ctx);

  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 2, 'expected neither ambiguous entry to be touched');
  assert.match(replies[0], /good news - you're not on the payment list/i);
});

// --- Tournament sub-feature: !settournament, !tournament, !tournamentlimit,
// !tournamentwinners (commands/admin.js), and !in's "tournament" opt-in
// keyword (commands/list.js) ---

test('handleSettournament: bare command explains how to turn it on when off, admin-gates on/off, and always replies', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setTournamentEnabled(groupId, false); // tournament is ON by default now - start from off to exercise the toggle

  const view = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await adminCommands.handleSettournament(view.ctx);
  assert.match(view.replies[0], /OFF/);

  const refused = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', argText: 'on' });
  await adminCommands.handleSettournament(refused.ctx);
  assert.match(refused.replies[0], /only a group admin/i);
  assert.equal(store.isTournamentEnabled(groupId), false);

  const on = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'on' });
  await adminCommands.handleSettournament(on.ctx);
  assert.match(on.replies[0], /turned \*on\*/);
  assert.equal(store.isTournamentEnabled(groupId), true);

  const off = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'off' });
  await adminCommands.handleSettournament(off.ctx);
  assert.match(off.replies[0], /turned \*off\*/);
  assert.equal(store.isTournamentEnabled(groupId), false);
});

test('handleSettournament: bare view once enabled shows the current tournament roster', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setTournamentEnabled(groupId, true);
  store.addEntry(groupId, 'Derek', 'keith@s.whatsapp.net', false, true, true);

  const view = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await adminCommands.handleSettournament(view.ctx);
  assert.match(view.replies[0], /1\. Derek/);
});

test('handleSettournament: "rules <text>" is admin-gated to set, and bare "rules" views without changing', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const view = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: 'rules' });
  await adminCommands.handleSettournament(view.ctx);
  assert.match(view.replies[0], /no tournament rules/i);
  assert.equal(store.getTournamentRules(groupId), null);

  const refused = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', argText: 'rules Best of 3' });
  await adminCommands.handleSettournament(refused.ctx);
  assert.match(refused.replies[0], /only a group admin/i);
  assert.equal(store.getTournamentRules(groupId), null);

  const set = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'rules Best of 3, single elimination' });
  await adminCommands.handleSettournament(set.ctx);
  assert.match(set.replies[0], /updated/i);
  assert.equal(store.getTournamentRules(groupId), 'Best of 3, single elimination');

  const viewAgain = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: 'rules' });
  await adminCommands.handleSettournament(viewAgain.ctx);
  assert.match(viewAgain.replies[0], /Best of 3, single elimination/);
  assert.equal(store.getTournamentRules(groupId), 'Best of 3, single elimination');
});

test('handleTournament: view-only, shows the rules set via !settournament rules, not gated on the on/off toggle', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  // Tournament feature is OFF (never enabled), but bare !tournament still
  // works - it's not gated on isTournamentEnabled, same precedent as
  // handleTournamentWinners's bare view.
  const notSet = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await adminCommands.handleTournament(notSet.ctx);
  assert.match(notSet.replies[0], /no tournament rules/i);
  assert.match(notSet.replies[0], /settournament rules/i);

  store.setTournamentRules(groupId, 'Best of 3, single elimination');
  const set = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await adminCommands.handleTournament(set.ctx);
  assert.match(set.replies[0], /Best of 3, single elimination/);
});

test('handleTournamentLimit: view with no argument, admin-gated to change, "off" removes the cap', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const view = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await adminCommands.handleTournamentLimit(view.ctx);
  assert.match(view.replies[0], /no tournament limit/i);

  const refused = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', argText: '16' });
  await adminCommands.handleTournamentLimit(refused.ctx);
  assert.match(refused.replies[0], /only a group admin/i);

  const set = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '16' });
  await adminCommands.handleTournamentLimit(set.ctx);
  assert.equal(store.getTournamentLimit(groupId), 16);

  const cleared = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'off' });
  await adminCommands.handleTournamentLimit(cleared.ctx);
  assert.equal(store.getTournamentLimit(groupId), null);
});

test('handleTournamentWinners: view, admin-gated to change, requires exactly two names', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const view = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await adminCommands.handleTournamentWinners(view.ctx);
  assert.match(view.replies[0], /no tournament winners/i);

  const refused = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', argText: 'Noah, Ellen' });
  await adminCommands.handleTournamentWinners(refused.ctx);
  assert.match(refused.replies[0], /only a group admin/i);

  const badCount = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'Noah' });
  await adminCommands.handleTournamentWinners(badCount.ctx);
  assert.match(badCount.replies[0], /usage/i);
  assert.equal(store.getTournamentWinners(groupId), null);

  const set = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'Noah, Ellen' });
  await adminCommands.handleTournamentWinners(set.ctx);
  assert.deepEqual(store.getTournamentWinners(groupId), ['Noah', 'Ellen']);
});

// Real request: "and" works as a separator here too, e.g. the natural
// "Noah and Ellen" phrasing this command's own view text already echoes
// back ("Current tournament winners: X and Y").
test('handleTournamentWinners: "Noah and Ellen" (no comma) sets the same two names as "Noah, Ellen"', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const ctx = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'Noah and Ellen' });
  await adminCommands.handleTournamentWinners(ctx.ctx);
  assert.deepEqual(store.getTournamentWinners(groupId), ['Noah', 'Ellen']);
});

test('handleTournamentWinners waives the winners\' payment debt for the week they won', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  store.setDate(groupId, '2026-08-13');
  store.addEntry(groupId, 'Noah', 'i@s.whatsapp.net', false);
  store.addEntry(groupId, 'Ellen', 't@s.whatsapp.net', false);
  store.addEntry(groupId, 'Henry', 's@s.whatsapp.net', false);
  store.newList(groupId, '2026-08-20', {}); // Noah/Ellen/Henry now owe for 8/13

  const set = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'Noah, Ellen' });
  await adminCommands.handleTournamentWinners(set.ctx);

  assert.match(set.replies[0], /payment waived for Noah and Ellen/i);
  const due = store.getCurrentEvent(groupId).duePayments;
  assert.deepEqual(due.map((e) => e.name), ['Henry']);
});

test('handleTournamentWinners also records both names on the leaderboard, one win each', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const set = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'Noah, Ellen' });
  await adminCommands.handleTournamentWinners(set.ctx);

  assert.deepEqual(store.getTournamentLeaderboard(groupId), [
    { name: 'Ellen', wins: 1 },
    { name: 'Noah', wins: 1 },
  ]);
});

test('handleTournamentWinners: setting winners again (even the same two names) adds another win each, on top of the previous total', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  await adminCommands.handleTournamentWinners(makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'Noah, Ellen' }).ctx);
  await adminCommands.handleTournamentWinners(makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'Noah, Henry' }).ctx);

  const board = store.getTournamentLeaderboard(groupId);
  assert.deepEqual(board, [
    { name: 'Noah', wins: 2 },
    { name: 'Ellen', wins: 1 },
    { name: 'Henry', wins: 1 },
  ]);
});

test('handleLeaderboard: shows "no wins yet" when nobody has won anything, open to non-admins too', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await adminCommands.handleLeaderboard(ctx);

  assert.match(replies[0], /no tournament wins/i);
});

test('handleLeaderboard: lists winners most-wins-first once !tournamentwinners has recorded some', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  await adminCommands.handleTournamentWinners(makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'Noah, Ellen' }).ctx);
  await adminCommands.handleTournamentWinners(makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'Noah, Henry' }).ctx);

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await adminCommands.handleLeaderboard(ctx);

  assert.equal(replies.length, 1);
  const lines = replies[0].split('\n');
  assert.match(lines[0], /leaderboard/i);
  assert.match(lines[1], /1\. Noah - 2 wins/);
  assert.match(lines[2], /2\. Ellen - 1 win\b/); // singular "win", not "1 wins"
  assert.match(lines[3], /3\. Henry - 1 win\b/);
});

test('handleIn: a trailing "tournament" keyword opts a new joiner in, when there\'s room', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);

  const { ctx } = makeCtx({ sock, groupId, senderId: 'keith@s.whatsapp.net', senderName: 'Derek', argText: 'tournament' });
  await listCommands.handleIn(ctx);

  const entry = store.getCurrentEvent(groupId).entries[0];
  assert.equal(entry.name, 'Derek');
  assert.equal(entry.tournament, true);
});

test('handleIn: tournament full - the person still joins socially, quietly, tagged (🏆 WL) instead of a tournament flag', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);
  store.setTournamentLimit(groupId, 1);
  store.addEntry(groupId, 'Derek', 'keith@s.whatsapp.net', false, true, true);

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'bao@s.whatsapp.net', senderName: 'Frank', argText: 'tournament' });
  await listCommands.handleIn(ctx);

  const entries = store.getCurrentEvent(groupId).entries;
  const bao = entries.find((e) => e.name === 'Frank');
  assert.equal(bao.tournament, false);
  assert.equal(bao.tournamentWaitlisted, true);
  // Quiet - same "the reposted list is proof enough" pattern as ordinary
  // waitlisting, no separate "tournament is full" reply. The (🏆 WL) tag on
  // the posted list is what makes it visible instead.
  assert.equal(replies.length, 0);

  const posted = formatList(groupId);
  assert.match(posted, /Frank \(🏆 WL\)/);
});

test('handleIn: tournament not enabled at all - joins socially, WITH an explicit reply (unlike the quiet full case)', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, false); // tournament is ON by default now

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'keith@s.whatsapp.net', senderName: 'Derek', argText: 'tournament' });
  await listCommands.handleIn(ctx);

  const entry = store.getCurrentEvent(groupId).entries[0];
  assert.equal(entry.name, 'Derek');
  assert.equal(entry.tournament, false);
  assert.match(replies.join('\n'), /tournament isn't enabled/i);
});

test('handleIn: "!in tournament Grace, Henry" opts BOTH names into the tournament', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);

  const { ctx } = makeCtx({ sock, groupId, senderId: 'sender@s.whatsapp.net', argText: 'tournament Grace, Henry' });
  await listCommands.handleIn(ctx);

  const entries = store.getCurrentEvent(groupId).entries;
  assert.equal(entries.find((e) => e.name === 'Grace').tournament, true);
  assert.equal(entries.find((e) => e.name === 'Henry').tournament, true);
});

test('handleIn: "paid" and "tournament" both work as leading keywords, in either order', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);
  store.setDuePaymentsLabel(groupId, 'Payment');

  const a = makeCtx({ sock, groupId, senderId: 'a@s.whatsapp.net', senderName: 'A', argText: 'tournament paid' });
  await listCommands.handleIn(a.ctx);
  const b = makeCtx({ sock, groupId, senderId: 'b@s.whatsapp.net', senderName: 'B', argText: 'paid tournament' });
  await listCommands.handleIn(b.ctx);

  const entries = store.getCurrentEvent(groupId).entries;
  assert.equal(entries.find((e) => e.name === 'A').tournament, true);
  assert.equal(entries.find((e) => e.name === 'B').tournament, true);
  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 0); // both marked paid immediately
});

test('handleIn: already on the list, bare "!in tournament" upgrades the existing entry rather than re-adding', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);

  const first = makeCtx({ sock, groupId, senderId: 'keith@s.whatsapp.net', senderName: 'Derek', argText: '' });
  await listCommands.handleIn(first.ctx);
  assert.equal(store.getCurrentEvent(groupId).entries.length, 1);

  const second = makeCtx({ sock, groupId, senderId: 'keith@s.whatsapp.net', senderName: 'Derek', argText: 'tournament' });
  await listCommands.handleIn(second.ctx);

  assert.equal(store.getCurrentEvent(groupId).entries.length, 1); // not duplicated
  assert.equal(store.getCurrentEvent(groupId).entries[0].tournament, true);
});

test('handleIn: "!in tournament Grace, Henry" upgrades MULTIPLE already-on-the-list names in one command, without re-adding or duplicating them', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);

  const joinSocial = makeCtx({ sock, groupId, senderId: 'gary@s.whatsapp.net', senderName: 'Adrian', argText: 'Grace, Henry' });
  await listCommands.handleIn(joinSocial.ctx);
  assert.equal(store.getCurrentEvent(groupId).entries.length, 2);

  const upgrade = makeCtx({ sock, groupId, senderId: 'other@s.whatsapp.net', argText: 'tournament Grace, Henry' });
  const outcome = await listCommands.handleIn(upgrade.ctx);

  const entries = store.getCurrentEvent(groupId).entries;
  assert.equal(entries.length, 2); // still just the two, not duplicated
  assert.equal(entries.find((e) => e.name === 'Grace').tournament, true);
  assert.equal(entries.find((e) => e.name === 'Henry').tournament, true);
  assert.deepEqual(outcome.tournamentJoined.sort(), ['Grace', 'Henry']);
  assert.equal(upgrade.replies.length, 0); // quiet on success, same as everything else here
});

test('handleIn: upgrading multiple already-on-the-list names respects tournament capacity - one gets in, the other is tagged (🏆 WL)', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);
  store.setTournamentLimit(groupId, 1);

  const joinSocial = makeCtx({ sock, groupId, senderId: 'gary@s.whatsapp.net', senderName: 'Adrian', argText: 'Grace, Henry' });
  await listCommands.handleIn(joinSocial.ctx);

  const upgrade = makeCtx({ sock, groupId, senderId: 'other@s.whatsapp.net', argText: 'tournament Grace, Henry' });
  const outcome = await listCommands.handleIn(upgrade.ctx);

  const entries = store.getCurrentEvent(groupId).entries;
  assert.equal(entries.find((e) => e.name === 'Grace').tournament, true);
  assert.equal(entries.find((e) => e.name === 'Henry').tournament, false);
  assert.equal(entries.find((e) => e.name === 'Henry').tournamentWaitlisted, true);
  assert.deepEqual(outcome.tournamentJoined, ['Grace']);
  assert.deepEqual(outcome.tournamentWaitlisted, ['Henry']);
  assert.equal(upgrade.replies.length, 0); // still quiet - the (🏆 WL) tag on the reposted list is proof enough
});

// Real bug report: "!in tournament <name>" for an EXISTING entry, sent
// when the tournament is completely full, silently set
// entry.tournamentWaitlisted (a real change - the (🏆 WL) tag) WITHOUT
// either a text reply or reposting the list - the sender got a success
// reaction with zero visible trace anything happened. The "one gets in,
// one waitlisted" test above never actually caught this: Grace joining
// outright already triggered postList() regardless of whether Henry's
// waitlisting alone would have - isolated here with a SINGLE name so
// nothing else can mask it.
test('handleIn: "!in tournament <name>" upgrading a SOLE already-on-the-list name into a FULL tournament still reposts the list, even with nothing else changing', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);
  store.setTournamentLimit(groupId, 1);
  store.addEntry(groupId, 'Derek', 'keith@s.whatsapp.net', false, true, true); // takes the sole tournament spot

  const joinSocial = makeCtx({ sock, groupId, senderId: 'gary@s.whatsapp.net', senderName: 'Adrian', argText: 'Henry' });
  await listCommands.handleIn(joinSocial.ctx);
  const before = sock.sentMessages.length;

  const upgrade = makeCtx({ sock, groupId, senderId: 'other@s.whatsapp.net', argText: 'tournament Henry' });
  const outcome = await listCommands.handleIn(upgrade.ctx);

  const henry = store.getCurrentEvent(groupId).entries.find((e) => e.name === 'Henry');
  assert.equal(henry.tournament, false);
  assert.equal(henry.tournamentWaitlisted, true);
  assert.deepEqual(outcome.tournamentWaitlisted, ['Henry']);
  assert.equal(upgrade.replies.length, 0); // still quiet - the (🏆 WL) tag on the reposted list is proof enough
  assert.equal(
    sock.sentMessages.length,
    before + 1,
    'expected the list to be reposted even though nobody actually joined the tournament outright'
  );
});

test('handleIn: upgrading a name that\'s only on the main WAITLIST (not confirmed attendance) is rejected with a clear reason', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, true);
  store.setLimit(groupId, 1);

  const joinSocial = makeCtx({ sock, groupId, senderId: 'gary@s.whatsapp.net', senderName: 'Adrian', argText: 'Grace, Sienna' });
  await listCommands.handleIn(joinSocial.ctx); // Grace confirmed, Sienna waitlisted (limit 1)
  assert.deepEqual(store.getCurrentEvent(groupId).waitlist.map((e) => e.name), ['Sienna']);

  const upgrade = makeCtx({ sock, groupId, senderId: 'other@s.whatsapp.net', argText: 'tournament Sienna' });
  const outcome = await listCommands.handleIn(upgrade.ctx);

  assert.equal(outcome.tournamentJoined.length, 0);
  assert.match(upgrade.replies[0], /already on the waitlist, not eligible for the tournament/);
});

test('handleIn: upgrading names already on the list when the tournament is disabled gets the explicit "not enabled" reply, not silent nothing', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.setTournamentEnabled(groupId, false); // tournament is ON by default now

  const joinSocial = makeCtx({ sock, groupId, senderId: 'gary@s.whatsapp.net', senderName: 'Adrian', argText: 'Grace, Henry' });
  await listCommands.handleIn(joinSocial.ctx);

  const upgrade = makeCtx({ sock, groupId, senderId: 'other@s.whatsapp.net', argText: 'tournament Grace, Henry' });
  const outcome = await listCommands.handleIn(upgrade.ctx);

  assert.equal(outcome.tournamentJoined.length, 0);
  assert.match(upgrade.replies[0], /Tournament isn't enabled/);
  const entries = store.getCurrentEvent(groupId).entries;
  assert.equal(entries.find((e) => e.name === 'Grace').tournament, false);
  assert.equal(entries.find((e) => e.name === 'Henry').tournament, false);
});

// --- !undo (dispatched through the real `commands` table, not the raw
// handler directly, since the undo-tracking wrapper that actually
// populates an undo point lives in commands/index.js, not in any
// individual handler - see its withUndoTracking() doc comment) ---

test('handleUndo (via the real dispatch table): reverses the last mutating command, e.g. a !clear', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const add = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', senderName: 'Preston', argText: '' });
  await commands['!in'](add.ctx);
  assert.deepEqual(store.getCurrentEvent(groupId).entries.map((e) => e.name), ['Preston']);

  const clear = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '' });
  await commands['!clear'](clear.ctx);
  assert.deepEqual(store.getCurrentEvent(groupId).entries, []);

  const undo = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '' });
  await commands['!undo'](undo.ctx);
  assert.match(undo.replies[0], /Undid: !clear/);
  assert.deepEqual(store.getCurrentEvent(groupId).entries.map((e) => e.name), ['Preston']);
});

test('handleUndo: running it twice in a row toggles back and forth (acts as a redo)', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const add = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', senderName: 'Preston', argText: '' });
  await commands['!in'](add.ctx);

  const firstUndo = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '' });
  await commands['!undo'](firstUndo.ctx);
  assert.deepEqual(store.getCurrentEvent(groupId).entries, []); // Preston's add undone

  const secondUndo = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '' });
  await commands['!undo'](secondUndo.ctx);
  assert.deepEqual(store.getCurrentEvent(groupId).entries.map((e) => e.name), ['Preston']); // redone
});

test('handleUndo: a view-only command (e.g. bare !location) in between does not overwrite the real undo point', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const add = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', senderName: 'Preston', argText: '' });
  await commands['!in'](add.ctx);

  const view = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await commands['!location'](view.ctx); // bare - view only, no mutation

  const undo = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '' });
  await commands['!undo'](undo.ctx);
  assert.match(undo.replies[0], /Undid: !in/);
  assert.deepEqual(store.getCurrentEvent(groupId).entries, []); // Preston's add undone, not a no-op
});

test('handleUndo: with nothing to undo yet, replies accordingly and changes nothing', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const undo = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '' });
  await commands['!undo'](undo.ctx);
  assert.match(undo.replies[0], /nothing to undo/i);
});

test('handleUndo: only an admin can run it', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const add = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', senderName: 'Preston', argText: '' });
  await commands['!in'](add.ctx);

  const undo = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', argText: '' });
  await commands['!undo'](undo.ctx);
  assert.match(undo.replies[0], /only a group admin/i);
  assert.deepEqual(store.getCurrentEvent(groupId).entries.map((e) => e.name), ['Preston']); // unchanged
});

test('handleUndo: reverses a whole !newlist, restoring the discarded old current list', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const add = makeCtx({ sock, groupId, senderId: 'jordan@s.whatsapp.net', senderName: 'Preston', argText: '' });
  await commands['!in'](add.ctx);

  const newlist = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '20/08 EBC' });
  await commands['!newlist'](newlist.ctx);
  assert.equal(store.getCurrentEvent(groupId).entries.length, 0); // fresh, empty list - the old one isn't kept anywhere

  const undo = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '' });
  await commands['!undo'](undo.ctx);
  assert.deepEqual(store.getCurrentEvent(groupId).entries.map((e) => e.name), ['Preston']); // restored
});

test('handleDate: bare command shows the current date (or "No date set") without changing it', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const noneYet = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await adminCommands.handleDate(noneYet.ctx);
  assert.match(noneYet.replies[0], /No date set/);

  store.newList(groupId, '2026-08-20', {});
  const withDate = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await adminCommands.handleDate(withDate.ctx);
  assert.match(withDate.replies[0], /Current date:/);
  assert.match(withDate.replies[0], /20th Aug Thu/);
  assert.equal(store.getCurrentEvent(groupId).date, '2026-08-20'); // unchanged
});

test('handleDate: rejects non-admins and invalid dates, and does not touch anything else on success', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setLocation(groupId, 'EBC');
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);
  store.newList(groupId, '2026-08-20', {}); // Grace now owes payment; date is 2026-08-20
  store.addEntry(groupId, 'Henry', 'sam@s.whatsapp.net', false);

  const nonAdmin = makeCtx({ sock, groupId, senderId: 'nobody@s.whatsapp.net', argText: '27/08' });
  await adminCommands.handleDate(nonAdmin.ctx);
  assert.match(nonAdmin.replies[0], /Only a group admin/);
  assert.equal(store.getCurrentEvent(groupId).date, '2026-08-20');

  const badDate = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'not-a-date' });
  await adminCommands.handleDate(badDate.ctx);
  assert.match(badDate.replies[0], /isn't a valid date/);
  assert.equal(store.getCurrentEvent(groupId).date, '2026-08-20');

  const fixed = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '27/08' });
  await adminCommands.handleDate(fixed.ctx);
  assert.equal(fixed.replies.length, 0); // no confirmation reply on success - the reposted list is proof

  const event = store.getCurrentEvent(groupId);
  // Only asserting day/month, not the year - handleDate resolves "27/08"
  // via the real parseTypedDate() against the actual current date (same as
  // handleNewlist), so the resolved YEAR depends on when this test happens
  // to run; day/month is what actually changed and is what's deterministic.
  assert.match(event.date, /-08-27$/);
  assert.notEqual(event.date, '2026-08-20');
  // Nothing else about the list was touched by the correction.
  assert.equal(event.location, 'EBC');
  assert.deepEqual(event.entries.map((e) => e.name), ['Henry']);
  assert.equal(event.duePayments.length, 1);
  assert.equal(event.duePayments[0].name, 'Grace');
});

// Real request: !date/!location/!time are the three fields lib/weather.js's
// forecast depends on matching (see store.js's emptyGroupState() doc
// comment on `weather`) - changing any of them should refresh the
// forecast immediately rather than leaving the group's weather line
// stale/null until the next scheduled 4pm refresh (same reasoning as
// !newlist's own immediate fetch, further above). Neither of these two
// groups has a !time set, so both fall back to the daily min/max range
// (see lib/weather.js's own doc comment) - handleTime's own case is
// tested separately below, since setting a parseable !time switches to a
// specific-hour reading instead.
for (const [cmdName, argText, locationOverride] of [
  ['handleDate', '27/08', 'Weather Force-Update Test Venue (date)'],
  ['handleLocation', 'Weather Force-Update Test Venue (location)', null],
]) {
  test(`${cmdName}: fetches the weather forecast immediately on a successful change`, async () => {
    const groupId = freshGroupId();
    const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
    store.setDate(groupId, '2026-08-20');
    if (locationOverride) store.setLocation(groupId, locationOverride);
    const expectedLocation = locationOverride || argText; // handleLocation's own argText IS the new location

    const realFetch = global.fetch;
    let geocodeCalls = 0;
    global.fetch = async (url) => {
      if (url.includes('nominatim')) {
        geocodeCalls += 1;
        return { ok: true, json: async () => [{ lat: '-37.95', lon: '145.15' }] };
      }
      const requestedDate = new URL(url).searchParams.get('start_date');
      return { ok: true, json: async () => ({ daily: { time: [requestedDate], weathercode: [0], temperature_2m_max: [25], temperature_2m_min: [18] } }) };
    };
    try {
      const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText });
      await adminCommands[cmdName](ctx);
    } finally {
      global.fetch = realFetch;
    }

    assert.equal(geocodeCalls, 1, 'expected exactly one fresh geocode call');
    const event = store.getCurrentEvent(groupId);
    assert.deepEqual(event.weather, { date: event.date, location: expectedLocation, icon: '☀️', tempMinC: 18, tempMaxC: 25 });
  });
}

// Real request: a parseable !time (e.g. "9PM start" -> 21:00) switches the
// forecast to that specific hour's reading instead of the day's min/max
// range - see lib/weather.js's hourlyReadingAt().
test('handleTime: fetches the weather forecast immediately on a successful change, at the new start time specifically', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setDate(groupId, '2026-08-20');
  const location = 'Weather Force-Update Test Venue (time)';
  store.setLocation(groupId, location);

  const realFetch = global.fetch;
  let geocodeCalls = 0;
  global.fetch = async (url) => {
    if (url.includes('nominatim')) {
      geocodeCalls += 1;
      return { ok: true, json: async () => [{ lat: '-37.95', lon: '145.15' }] };
    }
    const requestedDate = new URL(url).searchParams.get('start_date');
    return {
      ok: true,
      json: async () => ({
        daily: { time: [requestedDate], weathercode: [3], temperature_2m_max: [25], temperature_2m_min: [18] },
        hourly: { time: [`${requestedDate}T21:00`], weathercode: [63], temperature_2m: [19] },
      }),
    };
  };
  try {
    const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '9PM start' });
    await adminCommands.handleTime(ctx);
  } finally {
    global.fetch = realFetch;
  }

  assert.equal(geocodeCalls, 1, 'expected exactly one fresh geocode call');
  const event = store.getCurrentEvent(groupId);
  // The 9pm-specific reading (🌧️ 19°C), not the day's ☁️/min-max.
  assert.deepEqual(event.weather, { date: event.date, location, icon: '🌧️', tempC: 19 });
});

// Real request: don't just dead-end a non-admin's paste - invite them to
// reply with what they actually want, which messageMentionsBot() (index.js)
// already treats as addressing the bot, so it gets handled via the real
// !in/!out/!paid commands instead of a bulk update.
test('handleUpdate: rejects non-admins, inviting a reply with what they want (when !ai is on for this group)', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  ai.setEnabled(groupId, true);
  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'nobody@s.whatsapp.net', argText: '*Attendance*\n\n1. Grace' });
  await adminCommands.handleUpdate(ctx);
  assert.match(replies[0], /Only a group admin/);
  assert.match(replies[0], /reply to this message/i);
  assert.equal(store.getCurrentEvent(groupId).entries.length, 0);
});

test('handleUpdate: rejects non-admins with the typed-command names instead, when !ai is off for this group (a reply wouldn\'t actually be handled)', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  ai.setEnabled(groupId, false);
  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'nobody@s.whatsapp.net', argText: '*Attendance*\n\n1. Grace' });
  await adminCommands.handleUpdate(ctx);
  assert.match(replies[0], /Only a group admin/);
  assert.doesNotMatch(replies[0], /reply to this message/i);
  assert.match(replies[0], /!in.*!out.*!paid/);
  assert.equal(store.getCurrentEvent(groupId).entries.length, 0);
});

test('handleUpdate: bare command (no pasted text) shows a usage reply', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '' });
  await adminCommands.handleUpdate(ctx);
  assert.match(replies[0], /Usage:/);
});

test('handleUpdate: text with no recognizable section is rejected without changing anything', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);
  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'just some random text, not a list at all' });
  await adminCommands.handleUpdate(ctx);
  assert.match(replies[0], /Couldn't find/);
  assert.equal(store.getCurrentEvent(groupId).entries.length, 1); // unchanged
});

test('handleUpdate: applies additions/removals/moves, replies with a summary, and reposts the list', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setLimit(groupId, 1);
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);
  store.addEntry(groupId, 'Quinn', 'jo@s.whatsapp.net', false); // waitlisted (limit 1)

  const pastedEdit = [
    "Here's the corrected list, sorry for the delay:",
    '',
    '*Attendance*',
    '',
    '1. Grace',
    '2. Quinn', // moved up from the waitlist
    '3. NewPerson', // brand new
    '',
    '*Waitlist*',
    '',
    '(nobody)',
  ].join('\n');

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: pastedEdit });
  await adminCommands.handleUpdate(ctx);

  assert.match(replies[0], /Added: NewPerson/);
  assert.match(replies[0], /Moved: Quinn \(waitlist → attendance\)/);
  // Over the (still 1) limit now - should be flagged, not silently demoted.
  assert.match(replies[0], /Heads up: Attendance is now over the limit/);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.entries.length, 3);
  assert.equal(event.waitlist.length, 0);

  // Two messages: the summary reply, then the reposted list - both go
  // through sock.sendMessage, so check the LAST one specifically is the
  // freshly reposted list (containing the new roster), not just the
  // summary text repeated.
  assert.equal(sock.sentMessages.length, 2);
  const posted = sock.sentMessages[sock.sentMessages.length - 1];
  assert.match(posted.content.text, /NewPerson/);
  assert.match(posted.content.text, /\*Attendance\*/);
});

test('handleUpdate: a payment section pasted back with its BOLD date-group headers ("*13th Aug Thu*" etc.) tags every entry under one with that header\'s owedSince - including a brand-new name, which previously always landed under "No date" regardless of which header it was typed under', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);
  store.newList(groupId, '2026-08-10', {}); // Grace now owes for the 10th Aug list

  const pastedEdit = [
    '*Attendance*',
    '',
    '(empty)',
    '',
    '*Payment*',
    '',
    '*10th Aug Mon*',
    '1. Grace',
    '',
    '*13th Aug Thu*',
    '1. Preston', // brand new - typed straight under a dated header, not "No date"
  ].join('\n');

  const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: pastedEdit });
  await adminCommands.handleUpdate(ctx);

  const due = store.getCurrentEvent(groupId).duePayments;
  const alex = due.find((e) => e.name === 'Grace');
  const jordan = due.find((e) => e.name === 'Preston');
  assert.equal(alex.owedSince, '2026-08-10');
  assert.equal(jordan.owedSince, '2026-08-13');
});

test('handleUpdate: a brand-new payment name typed under "*No date*" (or with no group header at all) still gets no owedSince, same as before this feature existed', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const pastedEdit = ['*Attendance*', '', '(empty)', '', '*Payment*', '', '*No date*', '1. Uma'].join('\n');
  const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: pastedEdit });
  await adminCommands.handleUpdate(ctx);

  const due = store.getCurrentEvent(groupId).duePayments;
  assert.equal(due.find((e) => e.name === 'Uma').owedSince, undefined);
});

test('handleUpdate: a new name that fails moderation (too long) is rejected and reported, without blocking other valid changes', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const tooLong = 'X'.repeat(61); // moderation.js's MAX_NAME_LENGTH is 60
  const pastedEdit = ['*Attendance*', '', '1. Grace', `2. ${tooLong}`].join('\n');
  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: pastedEdit });
  await adminCommands.handleUpdate(ctx);

  assert.match(replies[0], /Added: Grace/);
  assert.match(replies[0], /Couldn't add:/);
  const event = store.getCurrentEvent(groupId);
  assert.equal(event.entries.length, 1);
  assert.equal(event.entries[0].name, 'Grace');
});

test('checkEntry: no longer filters profanity - names are only checked for blank/too-long (language filter removed)', () => {
  const { checkEntry } = require('../moderation');
  // Previously blocked by the leo-profanity dictionary check that used to
  // live in moderation.js - now allowed through like any other name.
  assert.equal(checkEntry('fuck').ok, true);
  assert.equal(checkEntry('').ok, false); // blank is still rejected
  assert.equal(checkEntry('X'.repeat(61)).ok, false); // still length-capped
  assert.equal(checkEntry('X'.repeat(60)).ok, true); // exactly at the cap is fine
});

test('handleUpdate: replying with the list unchanged makes no changes and does not repost it', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);

  const before = sock.sentMessages.length;
  const pastedEdit = ['*Attendance*', '', '1. Grace'].join('\n');
  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: pastedEdit });
  await adminCommands.handleUpdate(ctx);

  assert.match(replies[0], /No changes found/);
  assert.equal(sock.sentMessages.length, before + 1); // only the reply above, no list repost
});

test('handleUpdate: pasting back a tournament-formatted list UNCHANGED (🏆 Tournament / Social only, including a "(🏆 WL)" tag) is a true no-op - no corruption, no bogus reply', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setTournamentEnabled(groupId, true);
  store.setTournamentLimit(groupId, 1);
  store.addEntry(groupId, 'Derek', 'keith@s.whatsapp.net', false, true, true);
  store.addEntry(groupId, 'Frank', 'bao@s.whatsapp.net', false, true, true); // full - queued (🏆 WL)

  const before = sock.sentMessages.length;
  const pastedEdit = formatList(groupId); // exact copy, unedited
  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: pastedEdit });
  await adminCommands.handleUpdate(ctx);

  assert.match(replies[0], /No changes found/);
  assert.equal(sock.sentMessages.length, before + 1); // no repost, nothing changed
  const entries = store.getCurrentEvent(groupId).entries;
  assert.equal(entries.length, 2); // NOT corrupted into 3 (a dropped Frank + a bogus "Frank (🏆 WL)")
  const bao = entries.find((e) => e.name === 'Frank');
  assert.ok(bao, 'expected the real "Frank" entry to still exist, not a mangled "Frank (🏆 WL)"');
  assert.equal(bao.tournamentWaitlisted, true);
  assert.equal(bao.addedBy, 'bao@s.whatsapp.net'); // original metadata intact
});

// Real bug report: reordering names in a pasted-back edit (e.g. moving
// someone up the queue) used to be silently invisible - store.js's
// applyListUpdate DID persist the new order correctly, but handleUpdate's
// own "did anything change" check had no way to know that, so it replied
// "No changes found" and never reposted the list, looking exactly like the
// edit had been ignored.
test('handleUpdate: reordering names (no add/remove) is recognized as a real change - a proper reply and a repost, not "No changes found"', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);
  store.addEntry(groupId, 'Henry', 'sam@s.whatsapp.net', false);

  const before = sock.sentMessages.length;
  const pastedEdit = ['*Attendance*', '', '1. Henry', '2. Grace'].join('\n'); // swapped
  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: pastedEdit });
  await adminCommands.handleUpdate(ctx);

  assert.match(replies[0], /Reordered to match your edit/);
  assert.ok(!/No changes found/.test(replies[0]));
  assert.equal(sock.sentMessages.length, before + 2); // the summary reply AND a repost
  assert.deepEqual(
    store.getCurrentEvent(groupId).entries.map((e) => e.name),
    ['Henry', 'Grace']
  );
});

test('handleUpdate: editing who\'s listed under "🏆 Tournament" vs "Social only" actually swaps tournament membership, with a summary reply and a repost', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setTournamentEnabled(groupId, true);
  store.setTournamentLimit(groupId, 2);
  store.addEntry(groupId, 'Derek', 'keith@s.whatsapp.net', false, true, true);
  store.addEntry(groupId, 'Frank', 'bao@s.whatsapp.net', false, true, true);
  store.addEntry(groupId, 'Isaac', 'isaac@s.whatsapp.net', false, true, false);

  // Swap Isaac in for Frank by editing the pasted text directly.
  const pastedEdit = [
    '*Attendance* (3/6)',
    '',
    '🏆 *Tournament players* (2/2)',
    '',
    '1. Derek',
    '2. Isaac',
    '',
    'Social only',
    '',
    '3. Frank',
  ].join('\n');

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: pastedEdit });
  await adminCommands.handleUpdate(ctx);

  assert.match(replies[0], /Tournament:/);
  assert.match(replies[0], /Isaac \(social only → tournament\)/);
  assert.match(replies[0], /Frank \(tournament → social only\)/);

  const entries = store.getCurrentEvent(groupId).entries;
  assert.equal(entries.find((e) => e.name === 'Isaac').tournament, true);
  assert.equal(entries.find((e) => e.name === 'Frank').tournament, false);
  assert.equal(entries.length, 3); // still all three on the list - nobody removed

  // A repost happened too (tournament-only changes still count as "changed").
  const posted = sock.sentMessages[sock.sentMessages.length - 1];
  assert.match(posted.content.text, /🏆 \*Tournament\*/);
});

// --- handleUpdate: date/location/courts/time header-block editing --------
// See lib/listParser.js's parseHeaderFields() for the parsing rules this
// exercises at the command level.

test('handleUpdate: a pasted header block above *Attendance* applies date/location/courts/time changes too, summarized alongside the roster changes', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.newList(groupId, '2026-08-09', { location: 'Old Park', time: '6pm-8pm' });
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);

  const pastedEdit = [
    '16th Aug Sun',
    'Noble Park',
    'Courts 11-14 (4)',
    '7pm-9pm',
    '',
    '*Attendance*',
    '',
    '1. Grace',
    '2. NewPerson',
  ].join('\n');

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: pastedEdit });
  await adminCommands.handleUpdate(ctx);

  assert.match(replies[0], /Date: 9th Aug Sun → 16th Aug/);
  assert.match(replies[0], /Location: Old Park → Noble Park/);
  assert.match(replies[0], /Courts: not set → 11-14/);
  assert.match(replies[0], /Time: 6pm-8pm → 7pm-9pm/);
  assert.match(replies[0], /Added: NewPerson/);

  const event = store.getCurrentEvent(groupId);
  assert.match(event.date, /-08-16$/);
  assert.equal(event.location, 'Noble Park');
  assert.equal(event.courts, '11-14');
  assert.equal(event.courtCount, 4);
  assert.equal(event.time, '7pm-9pm');

  // Header changes count as "changed" too - a repost happened.
  const posted = sock.sentMessages[sock.sentMessages.length - 1];
  assert.match(posted.content.text, /Noble Park/);
});

test('handleUpdate: a header field left OUT of the pasted block is cleared, not left alone - "your edit is treated as final"', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.newList(groupId, '2026-08-09', { location: 'Old Park', time: '6pm-8pm' });
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);

  // Only date + location pasted back - courts/time omitted entirely.
  const pastedEdit = ['16th Aug Sun', 'Noble Park', '', '*Attendance*', '', '1. Grace'].join('\n');
  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: pastedEdit });
  await adminCommands.handleUpdate(ctx);

  assert.match(replies[0], /Time: 6pm-8pm → not set/);
  const event = store.getCurrentEvent(groupId);
  assert.equal(event.time, null);
  assert.equal(event.location, 'Noble Park'); // this one WAS in the block, so it's kept
});

test('handleUpdate: no header block pasted at all leaves date/location/courts/time completely untouched (backward compatible)', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.newList(groupId, '2026-08-09', { location: 'Old Park', time: '6pm-8pm' });
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);

  const pastedEdit = ['*Attendance*', '', '1. Grace', '2. NewPerson'].join('\n');
  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: pastedEdit });
  await adminCommands.handleUpdate(ctx);

  assert.match(replies[0], /Added: NewPerson/);
  assert.doesNotMatch(replies[0], /Date:|Location:|Courts:|Time:/);
  const event = store.getCurrentEvent(groupId);
  assert.match(event.date, /-08-09$/);
  assert.equal(event.location, 'Old Park');
  assert.equal(event.time, '6pm-8pm');
});

test('handleUpdate: a pasted payment section with a customized label line updates the payment-due header, same as !paymentlabel', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);
  store.newList(groupId, '2026-08-09', {}); // Grace now owes

  const pastedEdit = ['*Attendance*', '', '(empty)', '', '*Payment*', '$16 payID: 0413455423', '', '*No date*', '1. Grace'].join('\n');
  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: pastedEdit });
  await adminCommands.handleUpdate(ctx);

  assert.match(replies[0], /Payment-due header: \*Payment\* → \*\$16 payID: 0413455423\*/);
  assert.equal(store.getDuePaymentsLabel(groupId), '$16 payID: 0413455423');
});

test('handleUpdate: a payment section pasted back with NO label line (formatList()\'s own un-customized output) CLEARS an existing custom label back to the default - "your edit is final," same as date/location/courts/time', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setDuePaymentsLabel(groupId, '$16 payID: 0413455423');
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);
  store.newList(groupId, '2026-08-09', {});

  const pastedEdit = ['*Attendance*', '', '(empty)', '', '*Payment*', '', '*No date*', '1. Grace'].join('\n');
  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: pastedEdit });
  await adminCommands.handleUpdate(ctx);

  assert.match(replies[0], /Payment-due header: \*\$16 payID: 0413455423\* → \*Payment\*/);
  assert.equal(store.getDuePaymentsLabel(groupId), 'Payment');
});

test('handleUpdate: no payment section pasted at all leaves the payment-due header completely untouched', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.setDuePaymentsLabel(groupId, '$16 payID: 0413455423');
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);

  const pastedEdit = ['*Attendance*', '', '1. Grace', '2. NewPerson'].join('\n');
  const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: pastedEdit });
  await adminCommands.handleUpdate(ctx);

  assert.equal(store.getDuePaymentsLabel(groupId), '$16 payID: 0413455423');
});

test('handleUpdate: an over-length payment label in the paste is rejected with a note, without blocking the other changes', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);
  store.newList(groupId, '2026-08-09', {});

  const tooLong = 'X'.repeat(200);
  const pastedEdit = ['*Attendance*', '', '(empty)', '', '*Payment*', tooLong, '', '*No date*', '1. Grace'].join('\n');
  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: pastedEdit });
  await adminCommands.handleUpdate(ctx);

  assert.match(replies[0], /Couldn't update the payment-due header/);
  assert.equal(store.getDuePaymentsLabel(groupId), 'Payment'); // left untouched
});

test('handleUpdate: an invalid courts value in the header block is rejected with a note, without blocking the other header/roster changes', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.newList(groupId, '2026-08-09', { location: 'Old Park' });
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);

  const pastedEdit = ['16th Aug Sun', 'Noble Park', 'Courts not-a-real-spec', '', '*Attendance*', '', '1. Grace'].join('\n');
  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: pastedEdit });
  await adminCommands.handleUpdate(ctx);

  assert.match(replies[0], /Couldn't update courts/);
  assert.match(replies[0], /Location: Old Park → Noble Park/);
  const event = store.getCurrentEvent(groupId);
  assert.equal(event.courts, null); // left untouched
  assert.equal(event.location, 'Noble Park'); // this change still went through
});

test('handleUpdate: a courts change that shrinks capacity below the current headcount demotes the overflow to the waitlist, reported in the summary', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.newList(groupId, '2026-08-09', {}); // no courts set yet - no limit scaling
  store.setLimit(groupId, 10);
  for (let i = 1; i <= 8; i++) store.addEntry(groupId, `P${i}`, `p${i}@s.whatsapp.net`, false);

  // 1 court -> 6-person capacity (PLAYERS_PER_COURT) - well below the 8
  // currently on Attendance, so 2 must be demoted to the waitlist.
  const pastedEdit = ['16th Aug Sun', 'Courts 1', '', '*Attendance*', '', ...Array.from({ length: 8 }, (_, i) => `${i + 1}. P${i + 1}`)].join('\n');
  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: pastedEdit });
  await adminCommands.handleUpdate(ctx);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.courts, '1');
  assert.equal(event.courtCount, 1);
  assert.equal(event.limit, 6);
  assert.match(replies[0], /New court count moved these to the waitlist/);
  assert.equal(event.entries.length, 6);
  assert.equal(event.waitlist.length, 2);
});

test('handleUpdate: a courts change that raises capacity above the current headcount promotes waitlisted names, notified with a mention', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.newList(groupId, '2026-08-09', {});
  store.setLimit(groupId, 1);
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);
  store.addEntry(groupId, 'Quinn', 'jo@s.whatsapp.net', false); // waitlisted (limit 1)

  // Attendance/Waitlist are pasted back unchanged (Grace still in, Quinn still
  // waitlisted) - the point of this test is the courts/limit change alone
  // promoting Quinn off the waitlist afterward (store.js's setCourts()
  // handles that automatically, same as !courts). Both sections have to
  // be included explicitly - an *Attendance*-only paste would otherwise
  // be read as "clear the waitlist entirely" by applyListUpdate, removing
  // Quinn before setCourts() ever gets a chance to promote her.
  const pastedEdit = ['16th Aug Sun', 'Courts 1-2', '', '*Attendance*', '', '1. Grace', '', '*Waitlist*', '', '1. Quinn'].join('\n');
  const { ctx } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: pastedEdit });
  await adminCommands.handleUpdate(ctx);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.limit, 12); // 2 courts * PLAYERS_PER_COURT (6)
  assert.deepEqual(event.entries.map((e) => e.name).sort(), ['Grace', 'Quinn']);
  assert.equal(event.waitlist.length, 0);

  // Promotion is sent as its own mention-carrying message, same as !courts.
  const promotedMsg = sock.sentMessages.find((m) => m.content.mentions && m.content.mentions.length);
  assert.ok(promotedMsg, 'expected a promoted-notification message with mentions');
  assert.match(promotedMsg.content.text, /Quinn/);
});

// Regression test for a real, reproduced bug: !update - even a plain typed
// one, no AI involved - spuriously reported (and applied) a date change on
// EVERY use once the list's real date fell into the past relative to
// whenever the update happened to be sent, even when the admin only
// touched the roster (e.g. renaming one person) and never edited the date
// line at all. Root cause was lib/listParser.js's parseHeaderFields()
// re-deriving the header date's year from "next upcoming occurrence from
// right now" (dates.js's plain parseDisplayDate) instead of comparing
// against the list's own already-stored date first (now
// parseDisplayDateForUpdate) - see that function's doc comment. Uses a
// stored date safely in the past (2020) so this reproduces regardless of
// whatever the real "today" happens to be when the suite runs - no fixed
// referenceDate is passed here on purpose, since commands/admin.js's real
// call site doesn't pass one either (it uses the real clock).
test('handleUpdate: copying the bot\'s own posted list back unedited except for one renamed person does NOT spuriously report (or apply) a date change, even once the list\'s date is in the past', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  store.newList(groupId, '2020-01-01', { location: 'Old Park', courts: { raw: '1-2', count: 2 }, time: '7pm-9pm' });
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);
  store.addEntry(groupId, 'Nathan b', 'nathan@s.whatsapp.net', false);

  const posted = formatList(groupId);
  const edited = posted.replace('Nathan b', 'Nathan Brown'); // the ONLY intended change

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: edited });
  await adminCommands.handleUpdate(ctx);

  assert.match(replies[0], /Added: Nathan Brown/);
  assert.match(replies[0], /Removed: Nathan b/);
  assert.doesNotMatch(replies[0], /Date:/); // the actual bug: this used to always appear

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.date, '2020-01-01'); // exact original year preserved, NOT bumped forward
});

test('handlePaid: marks the sender\'s own due entry paid when no name given', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false, true); // self: true - it's Grace's own entry
  store.newList(groupId, '2026-08-20', {}); // archives Grace as owing payment

  const { ctx } = makeCtx({ sock, groupId, senderId: 'alex@s.whatsapp.net', argText: '' });
  await listCommands.handlePaid(ctx);
  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 0);
});

test('handleIn: leading "paid" adds the explicit name(s) AND marks them paid, in one message', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);
  store.addEntry(groupId, 'Henry', 'sam@s.whatsapp.net', false);
  store.newList(groupId, '2026-08-20', {}); // archives Grace and Henry as owing payment

  const { ctx } = makeCtx({ sock, groupId, senderId: 'alex@s.whatsapp.net', argText: 'paid Grace, Henry' });
  await listCommands.handleIn(ctx);

  const event = store.getCurrentEvent(groupId);
  assert.deepEqual(event.entries.map((e) => e.name), ['Grace', 'Henry']);
  assert.equal(event.duePayments.length, 0); // both marked paid
});

test('handleIn: bare "!in paid" adds the sender by push name AND marks their own due entry paid by identity', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.addEntry(groupId, 'Maxwell', 'max@s.whatsapp.net', false, true); // signed up under a different name last cycle (self: true - it's still Max's own entry)
  store.newList(groupId, '2026-08-20', {}); // archives "Maxwell" (by max@s.whatsapp.net) as owing payment

  const { ctx } = makeCtx({ sock, groupId, senderId: 'max@s.whatsapp.net', senderName: 'Max', argText: 'paid' });
  await listCommands.handleIn(ctx);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.entries[0].name, 'Max'); // added under the current push name
  // Paid resolved by WhatsApp identity, not by matching "Max" against the
  // due entry recorded as "Maxwell" - this is the whole point of using
  // resolveOwnDue() instead of reusing the literal add name.
  assert.equal(event.duePayments.length, 0);
});

test('handleIn: "paid" still applies even when the add itself is a no-op (already on the list)', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false, true); // self: true
  store.newList(groupId, '2026-08-20', {}); // Grace owes for the new cycle
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false, true); // already back on the new list (self: true)

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'alex@s.whatsapp.net', senderName: 'Grace', argText: 'paid' });
  await listCommands.handleIn(ctx);

  assert.match(replies[0], /already on the list/);
  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 0);
});

test('handleIn: a name that merely starts with "paid" (not the standalone keyword) is treated as a plain name, not a payment flag', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  const { ctx } = makeCtx({ sock, groupId, senderId: 'x@s.whatsapp.net', argText: 'Paidence' });
  await listCommands.handleIn(ctx);
  assert.equal(store.getCurrentEvent(groupId).entries[0].name, 'Paidence');
});

test('handleOut: leading "paid" removes the explicit name(s) AND marks them paid, independent of the removal outcome', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);
  store.newList(groupId, '2026-08-20', {}); // Grace owes for the new cycle, and is NOT on the new list

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'someone@s.whatsapp.net', argText: 'paid Grace' });
  await listCommands.handleOut(ctx);

  // Removal fails (Grace isn't on the current list), but paying still goes through.
  assert.match(replies[0], /Couldn't remove/);
  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 0);
});

test('handleOut: bare "!out paid" removes the sender\'s own entry and marks their own due entry paid by identity', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false, true); // self: true
  store.newList(groupId, '2026-08-20', {}); // Grace owes for the new cycle
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false, true); // back on the new list too (self: true)

  const { ctx } = makeCtx({ sock, groupId, senderId: 'alex@s.whatsapp.net', senderName: 'Grace', argText: 'paid' });
  await listCommands.handleOut(ctx);

  const event = store.getCurrentEvent(groupId);
  assert.equal(event.entries.length, 0);
  assert.equal(event.duePayments.length, 0);
});

test('handleOut: "!out paid" with nothing owed silently skips the paid part (no error, no reply about it)', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false, true); // self: true, so bare !out below finds it

  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'alex@s.whatsapp.net', senderName: 'Grace', argText: 'paid' });
  await listCommands.handleOut(ctx);

  assert.equal(store.getCurrentEvent(groupId).entries.length, 0); // removal still worked
  assert.ok(!replies.some((r) => /mark paid/i.test(r)), 'no reply should mention paying when nothing was owed');
});

test('handleIn: plain !in (no "paid") never touches duePayments', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  store.addEntry(groupId, 'Grace', 'alex@s.whatsapp.net', false);
  store.newList(groupId, '2026-08-20', {}); // Grace owes for the new cycle

  const { ctx } = makeCtx({ sock, groupId, senderId: 'alex@s.whatsapp.net', senderName: 'Grace', argText: '' });
  await listCommands.handleIn(ctx);
  assert.equal(store.getCurrentEvent(groupId).duePayments.length, 1); // untouched
});

test('handleSpamfilter: on by default, off/on toggle requires admin and always replies', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  // A fresh group - never touched !spamfilter - is already protected.
  const status = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await handleSpamfilter(status.ctx);
  assert.match(status.replies[0], /ON/);
  assert.equal(spam.isEnabled(groupId), true);

  const nonAdminTry = makeCtx({ sock, groupId, senderId: 'nobody@s.whatsapp.net', argText: 'off' });
  await handleSpamfilter(nonAdminTry.ctx);
  assert.match(nonAdminTry.replies[0], /Only a group admin/);
  assert.equal(spam.isEnabled(groupId), true);

  const adminTurnOff = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'off' });
  await handleSpamfilter(adminTurnOff.ctx);
  assert.equal(spam.isEnabled(groupId), false);
  assert.match(adminTurnOff.replies[0], /turned \*off\*/);

  const adminTurnOn = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'on' });
  await handleSpamfilter(adminTurnOn.ctx);
  assert.equal(spam.isEnabled(groupId), true);
  assert.match(adminTurnOn.replies[0], /turned \*on\*/);
});

test('handleAutokick: on by default, off/on toggle requires admin and always replies', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  // A fresh group - never touched !autokick - already has it on.
  const status = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await handleAutokick(status.ctx);
  assert.match(status.replies[0], /ON/);
  assert.equal(spam.isAutoKickEnabled(groupId), true);

  const nonAdminTry = makeCtx({ sock, groupId, senderId: 'nobody@s.whatsapp.net', argText: 'off' });
  await handleAutokick(nonAdminTry.ctx);
  assert.match(nonAdminTry.replies[0], /Only a group admin/);
  assert.equal(spam.isAutoKickEnabled(groupId), true);

  const adminTurnOff = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'off' });
  await handleAutokick(adminTurnOff.ctx);
  assert.equal(spam.isAutoKickEnabled(groupId), false);
  assert.match(adminTurnOff.replies[0], /turned \*off\*/);

  const adminTurnOn = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'on' });
  await handleAutokick(adminTurnOn.ctx);
  assert.equal(spam.isAutoKickEnabled(groupId), true);
  assert.match(adminTurnOn.replies[0], /turned \*on\*/);
});

test('handleWelcome: on by default, off/on toggle requires admin and always replies', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  // A fresh group - never touched !welcome - already greets new members.
  const status = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await handleWelcome(status.ctx);
  assert.match(status.replies[0], /ON/);
  assert.equal(welcome.isEnabled(groupId), true);

  const nonAdminTry = makeCtx({ sock, groupId, senderId: 'nobody@s.whatsapp.net', argText: 'off' });
  await handleWelcome(nonAdminTry.ctx);
  assert.match(nonAdminTry.replies[0], /Only a group admin/);
  assert.equal(welcome.isEnabled(groupId), true);

  const adminTurnOff = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'off' });
  await handleWelcome(adminTurnOff.ctx);
  assert.equal(welcome.isEnabled(groupId), false);
  assert.match(adminTurnOff.replies[0], /turned \*off\*/);

  const adminTurnOn = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'on' });
  await handleWelcome(adminTurnOn.ctx);
  assert.equal(welcome.isEnabled(groupId), true);
  assert.match(adminTurnOn.replies[0], /turned \*on\*/);
});

test('handleAi: on by default once a GEMINI_API_KEY is configured (unlike the old off-by-default), off/on toggle requires admin and always replies', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  // A fresh group - never touched !ai - is already ON, since this test file
  // sets GEMINI_API_KEY (see the top of this file) - same on-by-default
  // pattern as !spamfilter now that a key is actually configured. See
  // test/ai.test.js for the "no key configured -> stays off" case.
  const status = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await handleAi(status.ctx);
  assert.match(status.replies[0], /ON/);
  assert.equal(ai.isEnabled(groupId), true);

  const nonAdminTry = makeCtx({ sock, groupId, senderId: 'nobody@s.whatsapp.net', argText: 'off' });
  await handleAi(nonAdminTry.ctx);
  assert.match(nonAdminTry.replies[0], /Only a group admin/);
  assert.equal(ai.isEnabled(groupId), true);

  const adminTurnOff = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'off' });
  await handleAi(adminTurnOff.ctx);
  assert.equal(ai.isEnabled(groupId), false);
  assert.match(adminTurnOff.replies[0], /turned \*off\*/);

  const adminTurnOn = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'on' });
  await handleAi(adminTurnOn.ctx);
  assert.equal(ai.isEnabled(groupId), true);
  assert.match(adminTurnOn.replies[0], /turned \*on\*/);
});

test('handleAutonewlist: on by default, off/on toggle requires admin and always replies', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  // A fresh group - never touched !autonewlist - already has it on.
  const status = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await handleAutonewlist(status.ctx);
  assert.match(status.replies[0], /ON/);
  assert.equal(autoNewlist.isEnabled(groupId), true);

  const nonAdminTry = makeCtx({ sock, groupId, senderId: 'nobody@s.whatsapp.net', argText: 'off' });
  await handleAutonewlist(nonAdminTry.ctx);
  assert.match(nonAdminTry.replies[0], /Only a group admin/);
  assert.equal(autoNewlist.isEnabled(groupId), true);

  const adminTurnOff = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'off' });
  await handleAutonewlist(adminTurnOff.ctx);
  assert.equal(autoNewlist.isEnabled(groupId), false);
  assert.match(adminTurnOff.replies[0], /turned \*off\*/);

  const alreadyOff = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'off' });
  await handleAutonewlist(alreadyOff.ctx);
  assert.match(alreadyOff.replies[0], /already off/);

  const adminTurnOn = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'on' });
  await handleAutonewlist(adminTurnOn.ctx);
  assert.equal(autoNewlist.isEnabled(groupId), true);
  assert.match(adminTurnOn.replies[0], /turned \*on\*/);
});

test('handleInactivityToggle: off by default, off/on toggle requires admin and always replies', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  // A fresh group - never touched !inactivity - is off.
  const status = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await handleInactivityToggle(status.ctx);
  assert.match(status.replies[0], /OFF/);
  assert.equal(activity.isEnabled(groupId), false);

  const nonAdminTry = makeCtx({ sock, groupId, senderId: 'nobody@s.whatsapp.net', argText: 'on' });
  await handleInactivityToggle(nonAdminTry.ctx);
  assert.match(nonAdminTry.replies[0], /Only a group admin/);
  assert.equal(activity.isEnabled(groupId), false);

  const adminTurnOn = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'on' });
  await handleInactivityToggle(adminTurnOn.ctx);
  assert.equal(activity.isEnabled(groupId), true);
  assert.match(adminTurnOn.replies[0], /turned \*on\*/);

  const alreadyOn = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'on' });
  await handleInactivityToggle(alreadyOn.ctx);
  assert.match(alreadyOn.replies[0], /already on/);

  const adminTurnOff = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: 'off' });
  await handleInactivityToggle(adminTurnOff.ctx);
  assert.equal(activity.isEnabled(groupId), false);
  assert.match(adminTurnOff.replies[0], /turned \*off\*/);
});

test('adminCheck cache does not leak admin status across different groups', async () => {
  const groupA = freshGroupId();
  const groupB = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });
  // Prime the cache for groupA.
  assert.equal(await adminCheck.isGroupAdmin(sock, groupA, 'admin@s.whatsapp.net'), true);
  // A different group must be looked up independently, not assumed admin.
  assert.equal(await adminCheck.isGroupAdmin(sock, groupB, 'admin@s.whatsapp.net'), true);
  assert.equal(await adminCheck.isGroupAdmin(sock, groupB, 'stranger@s.whatsapp.net'), false);
});

// --- !help / !tips / !admin / !admintips -----------------------------------
// !tips/!admintips are the further split-out "caveats" companions to
// !help/!admin - see commands/help.js's file-level doc comment. Anyone can
// view !help/!tips; !admin/!admintips are admin-gated, same reasoning
// (their content is only useful to an admin anyway).

test('handleHelp: anyone can view it, points to !tips for the caveats, and does not include the tips content itself', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await handleHelp(ctx);
  assert.match(replies[0], /!tips/);
  assert.doesNotMatch(replies[0], /Prefer plain English/); // that's TIPS_TEXT content now, not HELP_TEXT's
});

test('handleTips: anyone can view it, and it contains the everyday caveats formerly inline in !help', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({});
  const { ctx, replies } = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await handleTips(ctx);
  assert.match(replies[0], /Prefer plain English/);
  assert.match(replies[0], /No \[name\] means yourself/i);
});

test('handleAdminHelp: only an admin can view it, and it points to !admintips for the caveats', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const nonAdmin = makeCtx({ sock, groupId, senderId: 'nobody@s.whatsapp.net', argText: '' });
  await handleAdminHelp(nonAdmin.ctx);
  assert.match(nonAdmin.replies[0], /Only a group admin/);

  const admin = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '' });
  await handleAdminHelp(admin.ctx);
  assert.match(admin.replies[0], /!admintips/);
  assert.doesNotMatch(admin.replies[0], /reads back a copy-pasted/); // that's ADMIN_TIPS_TEXT content now
});

test('handleAdminTips: only an admin can view it, and it contains the admin caveats formerly inline in !admin', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const nonAdmin = makeCtx({ sock, groupId, senderId: 'nobody@s.whatsapp.net', argText: '' });
  await handleAdminTips(nonAdmin.ctx);
  assert.match(nonAdmin.replies[0], /Only a group admin/);

  const admin = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '' });
  await handleAdminTips(admin.ctx);
  assert.match(admin.replies[0], /reads back a copy-pasted/);
  assert.match(admin.replies[0], /undo reverses/i);
});

test('the real dispatch table routes !tips and !admintips to their handlers', async () => {
  const groupId = freshGroupId();
  const sock = createFakeSock({ admins: ['admin@s.whatsapp.net'] });

  const tips = makeCtx({ sock, groupId, senderId: 'anyone@s.whatsapp.net', argText: '' });
  await commands['!tips'](tips.ctx);
  assert.match(tips.replies[0], /Prefer plain English/);

  const adminTips = makeCtx({ sock, groupId, senderId: 'admin@s.whatsapp.net', argText: '' });
  await commands['!admintips'](adminTips.ctx);
  assert.match(adminTips.replies[0], /reads back a copy-pasted/);
});