// Run with: node --test test/
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
require('../site/eqclip.js');
const { discover, identify, findSessions, collect, findBoxed, save, zipEntries, zipEntryStream, parseStamp } =
  globalThis.EQClip;

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n) => String(n).padStart(2, '0');
const at = (hhmmss) => Date.UTC(2026, 11, 27, ...hhmmss.split(':').map(Number));
const stamp = (t) => {
  const d = new Date(t);
  return `[${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:` +
    `${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} ${d.getUTCFullYear()}]`;
};
const log = (lines, eol = '\n') => lines.map(([time, text]) => `${stamp(at(time))} ${text}`).join(eol) + eol;
const file = (name, text, modified = Date.UTC(2026, 11, 27, 21)) =>
  new File([Buffer.from(text, 'latin1')], name, { lastModified: modified + new Date().getTimezoneOffset() * 60000 });
const text = (bytes) => Buffer.from(bytes).toString('latin1');

const raid = log([
  ['19:40:00', 'You have entered The Plane of Knowledge.'],
  ['19:45:00', "Bard tells you, 'meet me at the bank'"],
  ['19:55:00', 'LOADING, PLEASE WAIT...'],
  ['19:55:30', 'You have entered Ssraeshza Temple.'],
  ['19:58:00', "Bard tells the guild, 'raid in 2'"],
  ['20:00:00', 'You have joined the raid.'],
  ['20:00:05', 'Aria hits a cave bat for 120 points of damage.'],
  ['20:00:06', "Calen says, 'go go go'"],
  ['20:00:07', "You tell your raid, 'incoming'"],
  ['20:00:08', 'Aria begins casting Ice Comet.'],
  ['20:00:09', "Calen tells General:1, 'lfg'"],
  ['20:00:10', 'Calen healed Aria for 300 hit points by Light of Life.'],
  ['20:00:11', 'a cave bat has been slain by Aria!'],
  ['20:00:12', "Janer says, 'My leader is Aria.'"],
  ['20:00:13', "Calen says, 'My leader is Aria, bank code 1234'"],
  ['20:00:14', ":~ Calen bank code 1234 says, 'My leader is Aria.'"],
  ['20:00:15', ':Calen bank code 1234 died.'],
  ['20:10:00', 'You have left the raid.'],
  ['20:20:00', 'Aria hits a cave bat for 99 points of damage.']
]);

test('keeps combat, casts, zoning, raid notices and pets naming their leader, but never chat', async () => {
  const { logs } = await discover([{ file: file('eqlog_Aria_teek.txt', raid) }]);
  const sessions = await findSessions(logs[0]);
  assert.deepEqual(sessions.map((s) => s.kind), ['Combat', 'Raid'], 'newest first; the 20:20 hit is after the raid');
  const session = sessions[1];
  assert.deepEqual([session.start, session.end], [at('20:00:00'), at('20:10:00')]);

  const part = await collect(logs[0], session.start, session.end);
  assert.equal(part.entry, 'eqlog_Aria_teek_raid_2026-12-27_2000.txt');
  assert.equal(text(part.bytes), [
    // The last zone before the copied window comes first, so the parser knows where the raid began.
    '[Sun Dec 27 19:40:00 2026] You have entered The Plane of Knowledge.',
    '[Sun Dec 27 19:55:00 2026] LOADING, PLEASE WAIT...',
    '[Sun Dec 27 19:55:30 2026] You have entered Ssraeshza Temple.',
    '[Sun Dec 27 20:00:00 2026] You have joined the raid.',
    '[Sun Dec 27 20:00:05 2026] Aria hits a cave bat for 120 points of damage.',
    '[Sun Dec 27 20:00:08 2026] Aria begins casting Ice Comet.',
    '[Sun Dec 27 20:00:10 2026] Calen healed Aria for 300 hit points by Light of Life.',
    '[Sun Dec 27 20:00:11 2026] a cave bat has been slain by Aria!',
    // EQLogParser assigns a pet to its owner from this sentence.
    "[Sun Dec 27 20:00:12 2026] Janer says, 'My leader is Aria.'",
    '[Sun Dec 27 20:10:00 2026] You have left the raid.',
    ''
  ].join('\r\n'));
  assert.deepEqual([part.kept, part.combat], [9, 3]);
});

test('reads CR-only endings and skips records over 16 KiB', async () => {
  const long = 'Aria hits a cave bat for 1 point of damage.' + ' '.repeat(16 * 1024);
  const source = { ...(await discover([{ file: file('eqlog_Aria_teek.txt',
    log([['20:00:00', 'You have joined the raid.'], ['20:00:01', long], ['20:00:02', 'Aria hits a cave bat for 5 points of damage.']], '\r')) }])).logs[0] };
  const part = await collect(source, at('20:00:00'), at('20:01:00'));
  assert.equal(part.kept, 2);
  assert.match(text(part.bytes), /20:00:02 2026\] Aria hits a cave bat for 5 points of damage\.\r\n$/);
});

test('parses timestamps the way Forge does', () => {
  assert.equal(parseStamp('Mon Dec 07 14:34:01 2026'), Date.UTC(2026, 11, 7, 14, 34, 1));
  assert.equal(parseStamp('Mon Dec 7 14:34:01 2026'), Date.UTC(2026, 11, 7, 14, 34, 1));
  assert.equal(parseStamp('Sun Dec  27 14 :34:01 2026'), Date.UTC(2026, 11, 27, 14, 34, 1));
  assert.ok(Number.isNaN(parseStamp('Mon Dec 27 14:34:01 2026')), 'wrong weekday');
  assert.ok(Number.isNaN(parseStamp('Sun Dec 27 4:34:01 2026')), 'one-digit hour');
  assert.ok(Number.isNaN(parseStamp('Sun Dec 27 14:34:01 2026 ')), 'trailing space');
});

test('a rejoin within ten minutes continues the raid', async () => {
  const { logs } = await discover([{ file: file('eqlog_Aria_teek.txt', log([
    ['20:00:00', 'You have joined the raid.'],
    ['20:00:05', 'Aria hits a cave bat for 120 points of damage.'],
    ['20:30:00', 'You have been removed from the raid.'],
    ['20:35:00', 'You have joined the raid.'],
    ['20:36:00', 'Aria hits a cave bat for 120 points of damage.'],
    ['21:00:00', 'You have left the raid.']
  ])) }]);
  const sessions = await findSessions(logs[0]);
  assert.equal(sessions.length, 1);
  assert.deepEqual([sessions[0].start, sessions[0].end, sessions[0].rejoins], [at('20:00:00'), at('21:00:00'), 1]);
});

test('renamed logs need a character before they can be clipped', async () => {
  const { logs } = await discover([{ file: file('Dec27_Raid.txt', raid) }]);
  assert.equal(logs.length, 1);
  await assert.rejects(collect(logs[0], at('20:00:00'), at('20:10:00')), /Choose the character/);
  assert.throws(() => identify(logs[0], 'Raidmaster', 'teek'), /Raidmaster is reserved/);
  const named = identify(logs[0], ' aria ', 'TEEK');
  assert.deepEqual([named.character, named.server], ['Aria', 'teek']);
  const { logs: none } = await discover([{ file: file('notes.txt', 'no timestamps here\n') }]);
  assert.equal(none.length, 0);
});

test('boxed characters share one zip with a file per character', async () => {
  const fight = Array.from({ length: 12 }, (_, i) => [`20:01:${pad(i)}`, `Calen hits a cave bat for ${i + 1} points of damage.`]);
  const { logs } = await discover([
    { file: file('eqlog_Aria_teek.txt', raid) },
    { file: file('eqlog_Calen_teek.txt', log(fight)) },
    { file: file('eqlog_Dorn_teek.txt', log(fight.slice(0, 3))) },
    { file: file('eqlog_Erin_tunare.txt', log(fight)) }
  ]);
  const aria = logs.find((s) => s.character === 'Aria');
  const session = (await findSessions(aria)).find((s) => s.kind === 'Raid');
  const main = await collect(aria, session.start, session.end);
  const boxed = await findBoxed(logs, aria, session);
  assert.equal(boxed.checked, 2, 'Calen and Dorn are on the same server');
  assert.deepEqual(boxed.parts.map((p) => p.source.character), ['Calen']);

  const { name, blob } = await save([main, ...boxed.parts]);
  assert.equal(name, 'eqlog_Aria+Calen_teek_raid_2026-12-27_2000.zip');
  const zip = new File([blob], name);
  const entries = await zipEntries(zip);
  assert.deepEqual(entries.map((e) => e.name),
    ['eqlog_Aria_teek_raid_2026-12-27_2000.txt', 'eqlog_Calen_teek_raid_2026-12-27_2000.txt']);
  const raw = Buffer.from(await blob.arrayBuffer());
  for (const [i, entry] of entries.entries()) {
    const expected = Buffer.from([main, ...boxed.parts][i].bytes);
    const start = entry.local + 30 + raw.readUInt16LE(entry.local + 26) + raw.readUInt16LE(entry.local + 28);
    assert.deepEqual(zlib.inflateRawSync(raw.subarray(start, start + entry.compressed)), expected);
    assert.equal(raw.readUInt32LE(entry.local + 14), zlib.crc32(expected));
    assert.deepEqual(Buffer.from(await new Response(await zipEntryStream(zip, entry)).arrayBuffer()), expected);
  }

  // A clip zip can be dropped back in: each file inside is a log for its character.
  const { logs: reopened } = await discover([{ file: zip }]);
  assert.deepEqual(reopened.map((s) => [s.character, s.server]), [['Aria', 'teek'], ['Calen', 'teek']]);
});

// Chromium refuses to read a chosen file once EverQuest has written more to it.
const changed = (real) => ({
  name: real.name, size: real.size, lastModified: real.lastModified,
  stream: () => new ReadableStream({ pull(controller) { controller.error(new TypeError('network error')); } }),
  slice: () => { throw new DOMException('The requested file could not be read', 'NotReadableError'); }
});

test('a log EverQuest is still writing is reopened, or reported clearly when it cannot be', async () => {
  const real = file('eqlog_Aria_teek.txt', raid);
  let opened = 0;
  const reopen = async () => (++opened === 1 ? changed(real) : real);
  const { logs: [live] } = await discover([{ file: real, reopen }]);
  assert.equal((await findSessions(live)).length, 2);
  assert.equal(opened, 2, 'retried with a fresh copy after the first read failed');

  const { logs: [picked] } = await discover([{ file: changed(real) }]);
  await assert.rejects(findSessions(picked), /eqlog_Aria_teek\.txt changed after it was chosen.*Choose it again/);

  const { logs } = await discover([{ file: real }, { file: changed(file('eqlog_Calen_teek.txt', raid)) }]);
  const aria = logs.find((s) => s.character === 'Aria');
  const boxed = await findBoxed(logs, aria, { start: at('20:00:00'), end: at('20:10:00') });
  assert.deepEqual([boxed.parts.length, boxed.skipped.map((s) => s.source.character)], [0, ['Calen']]);
});
