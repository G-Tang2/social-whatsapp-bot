// commands/resync.js
// !resync <hours> - admin-only, deliberate recovery path for a message
// WhatsApp's own offline-redelivery queue never redelivers at all (seen in
// practice: a natural-language "@Snoopy remove me" sent during a multi-hour
// outage left zero trace anywhere in the bot's own logs once it reconnected
// - the message simply never arrived, so there was nothing for the
// automatic catch-up gate in index.js to even see, let alone drop). Unlike
// that automatic catch-up (which only ever replays what Baileys actually
// redelivers through messages.upsert), !resync instead asks the phone the
// bot is linked to directly for its chat history over the given window -
// see index.js's resyncGroupHistory()/fetchMessageHistory() usage, wired in
// here as the `resyncHistory` ctx function so this file doesn't need to
// reach into sock.ev/Baileys internals itself.
//
// Deliberately restricted to the exact same safe subset the automatic
// catch-up already uses - !in/!out/!paid (typed or natural-language),
// never admin commands - since resyncGroupHistory() replays every
// recovered message through handleMessage(sock, msg, 'append'), which
// already enforces that boundary. See the README's "Catching up after a
// network outage" section for why re-running an old admin command after an
// unpredictable delay could do more harm than the missed command itself -
// exactly as true for a manually-triggered resync as for an automatic one.

const { isGroupAdmin } = require('../lib/adminCheck');
const { COMMAND_PREFIX, RESYNC_MAX_HOURS } = require('../lib/config');

async function handleResync(ctx) {
  const { sock, groupId, senderId, argText, reply, resyncHistory } = ctx;
  const admin = await isGroupAdmin(sock, groupId, senderId);
  if (!admin) {
    await reply('Only a group admin can ask me to resync chat history - doghouse rules, sorry!');
    return;
  }

  const match = (argText || '').trim().match(/^(\d+(?:\.\d+)?)/);
  if (!match) {
    await reply(
      `Usage: ${COMMAND_PREFIX}resync <hours>\nExample: ${COMMAND_PREFIX}resync 5 - pulls chat history for the last 5 hours straight from the phone I'm linked to and reprocesses any ${COMMAND_PREFIX}in/${COMMAND_PREFIX}out/${COMMAND_PREFIX}paid requests (typed or natural-language) found in it. Use this if I was offline for a while and may have missed something. Needs that phone to be online and reachable - admin commands are never replayed this way, same as a normal reconnect's automatic catch-up.`
    );
    return;
  }
  const hours = Math.min(RESYNC_MAX_HOURS, Math.max(0.1, parseFloat(match[1])));

  await reply(
    `Pulling chat history for the last ${hours} hour(s) from the phone I'm linked to - this can take a little while, and needs that phone to be online...`
  );

  const { recoveredCount, timedOut } = await resyncHistory(hours);

  if (timedOut && !recoveredCount) {
    await reply(
      'Couldn\'t reach the phone I\'m linked to for chat history (it may be offline) - nothing was recovered. Try again once it\'s back online.'
    );
    return;
  }

  if (!recoveredCount) {
    await reply(`No messages found in the last ${hours} hour(s).`);
    return;
  }

  await reply(
    `Found ${recoveredCount} message(s) from the last ${hours} hour(s) and reprocessed ${recoveredCount === 1 ? 'it' : 'them'}${timedOut ? ' (the phone stopped responding partway through, so this may be incomplete)' : ''} - anything that resolved to a ${COMMAND_PREFIX}in/${COMMAND_PREFIX}out/${COMMAND_PREFIX}paid request will show up in a moment.`
  );
}

module.exports = { handleResync };
