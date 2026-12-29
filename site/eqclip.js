// EQ Log Clipper core. Everything here runs in your browser: files are read from your disk, filtered in memory
// and handed back to you as a download. Nothing is sent anywhere.
//
// This mirrors EQ Log Forge's Windows clipper (LogReader, EqParser, SessionFinder and RaidClip), so the same raid
// gives the same lines, byte for byte. A line is kept only when it is recognized as combat, a spell cast, a death,
// observer status, zoning or a raid notice. Chat is never kept.
(function () {
  'use strict';

  const SECOND = 1000;
  const MINUTE = 60 * SECOND;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;
  const LEAD = 10 * MINUTE; // copied before the raid starts
  const TAIL = 5 * MINUTE; // copied after it ends
  const MAX_LINE = 16 * 1024; // longer records are skipped whole
  const MAX_INFLATED = 2 ** 30;
  const PROBE_CHARS = 65536;
  const NEVER = -Infinity;

  // Times are wall-clock readings of the log's own timestamps, stored as if they were UTC so that daylight
  // saving and the computer's time zone never shift them.
  function wallClock(epochMs) {
    const d = new Date(epochMs);
    return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(),
      d.getMilliseconds());
  }

  // ---------- Windows-1252 text ----------

  const decoder1252 = new TextDecoder('windows-1252');
  // Character code to byte for the 256 Windows-1252 characters; -1 for anything else.
  const ENCODE = (() => {
    const all = new Uint8Array(256);
    for (let i = 0; i < 256; i++) all[i] = i;
    const chars = decoder1252.decode(all);
    let max = 0;
    for (let i = 0; i < 256; i++) max = Math.max(max, chars.charCodeAt(i));
    const table = new Int16Array(max + 1).fill(-1);
    for (let i = 0; i < 256; i++) table[chars.charCodeAt(i)] = i;
    return table;
  })();

  // Collects kept lines as Windows-1252 bytes with CRLF endings.
  class LineBuffer {
    constructor() {
      this.bytes = new Uint8Array(1 << 16);
      this.length = 0;
    }

    line(text) {
      const need = this.length + text.length + 2;
      if (need > this.bytes.length) {
        let size = this.bytes.length * 2;
        while (size < need) size *= 2;
        const grown = new Uint8Array(size);
        grown.set(this.bytes.subarray(0, this.length));
        this.bytes = grown;
      }
      const out = this.bytes;
      let p = this.length;
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        const b = c < ENCODE.length ? ENCODE[c] : -1;
        out[p++] = b < 0 ? 0x3f : b;
      }
      out[p++] = 13;
      out[p++] = 10;
      this.length = p;
    }

    toBytes() {
      return this.bytes.slice(0, this.length);
    }
  }

  // .NET's char.IsWhiteSpace.
  function isWhiteSpace(c) {
    return c === 32 || (c >= 9 && c <= 13) || c === 0xa0 || c === 0x85 || c === 0x1680 ||
      (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000;
  }

  function isBlank(text) {
    for (let i = 0; i < text.length; i++) if (!isWhiteSpace(text.charCodeAt(i))) return false;
    return true;
  }

  // ---------- Timestamps ----------

  const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

  // "ddd MMM d HH:mm:ss yyyy" as .NET parses it with AllowInnerWhite: whitespace may appear before any part but not
  // after the year, the day takes one or two digits, the time parts exactly two, and the weekday must be right.
  function parseStamp(s) {
    const n = s.length;
    let i = 0;
    const skip = () => {
      while (i < n && isWhiteSpace(s.charCodeAt(i))) i++;
    };
    const word = (names) => {
      if (i + 3 > n) return -1;
      const k = names.indexOf(s.substr(i, 3).toLowerCase());
      if (k >= 0) i += 3;
      return k;
    };
    const digits = (min, max) => {
      let value = 0;
      let count = 0;
      while (count < max && i < n) {
        const c = s.charCodeAt(i);
        if (c < 48 || c > 57) break;
        value = value * 10 + c - 48;
        i++;
        count++;
      }
      return count >= min ? value : -1;
    };
    const colon = () => {
      skip();
      if (s.charCodeAt(i) !== 58) return false;
      i++;
      return true;
    };
    skip();
    const weekday = word(DAY_NAMES);
    if (weekday < 0) return NaN;
    skip();
    const month = word(MONTH_NAMES);
    if (month < 0) return NaN;
    skip();
    const day = digits(1, 2);
    skip();
    const hour = digits(2, 2);
    if (day < 0 || hour < 0 || !colon()) return NaN;
    skip();
    const minute = digits(2, 2);
    if (minute < 0 || !colon()) return NaN;
    skip();
    const second = digits(2, 2);
    skip();
    const year = digits(4, 4);
    if (second < 0 || year < 1 || i !== n || hour > 23 || minute > 59 || second > 59 || day < 1) return NaN;
    const date = new Date(0);
    date.setUTCFullYear(year, month, day);
    if (date.getUTCMonth() !== month || date.getUTCDay() !== weekday) return NaN;
    date.setUTCHours(hour, minute, second, 0);
    return date.getTime();
  }

  // ---------- Reading lines ----------

  // Splits decoded text into records the way Forge does: CR, LF or CRLF end a record; a record must start with a
  // "[ddd MMM d HH:mm:ss yyyy] " timestamp, hold no NUL and be at most 16 KiB; blank actions are skipped.
  class LineSplitter {
    constructor(visit) {
      this.visit = visit;
      this.carry = '';
      this.oversized = false;
      this.previousCr = false;
      this.number = 0;
      this.stamp = null;
      this.time = NaN;
    }

    push(text) {
      let start = 0;
      for (let k = 0; k < text.length; k++) {
        const c = text.charCodeAt(k);
        if (c === 13 || c === 10) {
          if (c !== 10 || !this.previousCr) {
            this.finish(this.carry.length === 0 ? text.slice(start, k) : this.carry + text.slice(start, k));
          }
          start = k + 1;
          this.previousCr = c === 13;
        } else {
          this.previousCr = false;
        }
      }
      if (start < text.length) {
        if (!this.oversized) this.carry += text.slice(start);
        if (this.carry.length > MAX_LINE) {
          this.oversized = true;
          this.carry = '';
        }
      }
    }

    end() {
      if (this.carry.length !== 0 || this.oversized) this.finish(this.carry);
    }

    finish(line) {
      const oversized = this.oversized;
      this.carry = '';
      this.oversized = false;
      this.number++;
      const size = line.length;
      if (oversized || size < 27 || size > MAX_LINE || line.charCodeAt(0) !== 91) return;
      const close = line.indexOf(']');
      if ((close !== 24 && close !== 25) || line.charCodeAt(close + 1) !== 32 || line.indexOf('\0') >= 0) return;
      const date = line.slice(1, close);
      if (date !== this.stamp) {
        const time = parseStamp(date);
        if (Number.isNaN(time)) return;
        this.time = time;
        this.stamp = date;
      }
      const action = line.slice(close + 2);
      if (!isBlank(action)) this.visit(this.time, line, action);
    }
  }

  // ---------- Files: plain, gzip, or a member of a zip ----------

  const u16 = (view, at) => view.getUint16(at, true);
  const u32 = (view, at) => view.getUint32(at, true);
  const u64 = (view, at) => Number(view.getBigUint64(at, true));

  // Lists a zip's members from its central directory, without reading the data.
  async function zipEntries(file) {
    const tailSize = Math.min(file.size, 65535 + 22 + 20);
    const tailStart = file.size - tailSize;
    const tail = new DataView(await file.slice(tailStart).arrayBuffer());
    let end = -1;
    for (let at = tailSize - 22; at >= 0; at--) {
      if (u32(tail, at) === 0x06054b50) {
        end = at;
        break;
      }
    }
    if (end < 0) throw new Error(`${file.name} is not a zip file.`);
    let count = u16(tail, end + 10);
    let size = u32(tail, end + 12);
    let offset = u32(tail, end + 16);
    if ((count === 0xffff || size === 0xffffffff || offset === 0xffffffff) && end >= 20 &&
      u32(tail, end - 20) === 0x07064b50) {
      const at = u64(tail, end - 12);
      const zip64 = new DataView(await file.slice(at, at + 56).arrayBuffer());
      if (u32(zip64, 0) !== 0x06064b50) throw new Error(`${file.name} has a damaged zip64 directory.`);
      count = u64(zip64, 32);
      size = u64(zip64, 40);
      offset = u64(zip64, 48);
    }
    const directory = new DataView(await file.slice(offset, offset + size).arrayBuffer());
    const utf8 = new TextDecoder('utf-8');
    const entries = [];
    for (let at = 0, i = 0; i < count && at + 46 <= directory.byteLength; i++) {
      if (u32(directory, at) !== 0x02014b50) throw new Error(`${file.name} has a damaged zip directory.`);
      const flags = u16(directory, at + 8);
      const method = u16(directory, at + 10);
      let compressed = u32(directory, at + 20);
      let length = u32(directory, at + 24);
      const nameLength = u16(directory, at + 28);
      const extraLength = u16(directory, at + 30);
      const commentLength = u16(directory, at + 32);
      let local = u32(directory, at + 42);
      const nameBytes = new Uint8Array(directory.buffer, at + 46, nameLength);
      const name = flags & 0x800 ? utf8.decode(nameBytes) : decoder1252.decode(nameBytes);
      for (let x = at + 46 + nameLength; x + 4 <= at + 46 + nameLength + extraLength;) {
        const id = u16(directory, x);
        const fieldSize = u16(directory, x + 2);
        if (id === 1) {
          let y = x + 4;
          if (length === 0xffffffff) { length = u64(directory, y); y += 8; }
          if (compressed === 0xffffffff) { compressed = u64(directory, y); y += 8; }
          if (local === 0xffffffff) local = u64(directory, y);
        }
        x += 4 + fieldSize;
      }
      entries.push({ name, method, compressed, length, local });
      at += 46 + nameLength + extraLength + commentLength;
    }
    return entries;
  }

  async function zipEntryStream(file, entry) {
    const header = new DataView(await file.slice(entry.local, entry.local + 30).arrayBuffer());
    if (header.byteLength < 30 || u32(header, 0) !== 0x04034b50) throw new Error(`Damaged zip member: ${entry.name}`);
    const start = entry.local + 30 + u16(header, 26) + u16(header, 28);
    const data = file.slice(start, start + entry.compressed).stream();
    if (entry.method === 0) return data;
    if (entry.method === 8) return data.pipeThrough(new DecompressionStream('deflate-raw'));
    throw new Error(`${entry.name} uses a zip compression this page can't read. Zip it with Windows instead.`);
  }

  // Counts raw bytes for progress; caps expanded archives at 1 GiB like Forge does.
  function counter(onBytes) {
    return new TransformStream({
      transform(chunk, controller) {
        onBytes(chunk.byteLength);
        controller.enqueue(chunk);
      }
    });
  }

  async function openText(source, onProgress) {
    const total = source.entry ? source.entry.compressed : source.file.size;
    let done = 0;
    let raw = source.entry ? await zipEntryStream(source.file, source.entry) : source.file.stream();
    if (source.entry) {
      // Progress for archives follows the expanded bytes against the expanded size.
      return limited(maybeGunzip(raw, source), source, (n) => onProgress?.(done += n, source.entry.length));
    }
    raw = raw.pipeThrough(counter((n) => onProgress?.(done += n, total)));
    const gz = /\.gz$/i.test(source.name);
    return gz ? limited(maybeGunzip(raw, source), source) : raw;
  }

  function maybeGunzip(stream, source) {
    return /\.gz$/i.test(source.name) ? stream.pipeThrough(new DecompressionStream('gzip')) : stream;
  }

  function limited(stream, source, onBytes) {
    let left = MAX_INFLATED;
    return stream.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        left -= chunk.byteLength;
        if (left < 0) throw new Error(`Expanded log exceeds 1 GiB: ${source.label}`);
        onBytes?.(chunk.byteLength);
        controller.enqueue(chunk);
      }
    }));
  }

  // Reads a log and calls visit(time, line, action) for each timestamped record, like Forge's LogReader.ScanLines.
  // A byte order mark switches to UTF-8 or UTF-16 the way .NET's StreamReader does; otherwise it is Windows-1252.
  async function scanLines(source, visit, { limit = Infinity, onProgress, signal } = {}) {
    const reader = (await openText(source, onProgress)).getReader();
    const splitter = new LineSplitter(visit);
    let decoder = null;
    let head = null;
    let remaining = limit;
    const feed = (text) => {
      if (text.length > remaining) text = text.slice(0, remaining);
      remaining -= text.length;
      splitter.push(text);
    };
    try {
      while (remaining > 0) {
        if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
        const { done, value } = await reader.read();
        if (done) break;
        let bytes = value;
        if (decoder === null) {
          head = head ? concat(head, bytes) : bytes;
          if (head.length < 4) continue;
          bytes = head;
          decoder = pickDecoder(bytes);
        }
        feed(decoder === decoder1252 ? decoder1252.decode(bytes) : decoder.decode(bytes, { stream: true }));
        await idle();
      }
      if (decoder === null && head) {
        decoder = pickDecoder(head);
        feed(decoder.decode(head));
      } else if (decoder && decoder !== decoder1252 && remaining > 0) {
        feed(decoder.decode());
      }
    } finally {
      reader.cancel().catch(() => {});
    }
    splitter.end();
  }

  function pickDecoder(bytes) {
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder('utf-8');
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le');
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be');
    return decoder1252;
  }

  function concat(a, b) {
    const joined = new Uint8Array(a.length + b.length);
    joined.set(a);
    joined.set(b, a.length);
    return joined;
  }

  // Lets the page repaint during long scans.
  let lastYield = 0;
  function idle() {
    const now = Date.now();
    if (now - lastYield < 50) return null;
    lastYield = now;
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  // ---------- Recognizing lines (Forge's EqParser) ----------

  const NAME = "[a-z][a-z0-9 '\\x60,-]{0,78}?";
  const SPELL = "[a-z][a-z0-9 '\\x60,:-]{0,95}?(?: Rk\\. ?[IVX]+)?";
  const AMOUNT = '(?<amount>[0-9]{1,15})';
  const MODIFIER = 'Critical|Lucky|Twincast|Riposte|Strikethrough|Wild Rampage|Rampage|Flurry|' +
    'Headshot|Assassinate|Double Bow Shot|Slay Undead|Locked|Finishing Blow|Deadly Strike|Crippling Blow';
  const TAGS = `(?: \\((?<tags>(?:${MODIFIER})(?: +(?:${MODIFIER}))*)\\))?`;
  const ATTACKS = ('slash bash crush punch smash backstab bite claw cleave gore hit kick maul pierce reave rend shoot ' +
    'slam slice smite stab sting strike sweep').split(' ');
  // Same alternation order as Forge's verb table.
  const VERBS = ['frenzy on', 'frenzies on'];
  for (const attack of ATTACKS) VERBS.push(attack + (attack.endsWith('h') ? 'es' : 's'), attack);
  const ELEMENTS = 'fire|cold|magic|poison|disease|chromatic|prismatic|physical|corruption|unresistable|non-melee';

  // A name used twice in one pattern gets a numbered twin; field() reads whichever one matched.
  const actor = (group = 'actor') => `(?<${group}>${NAME})`;
  const target = (group = 'target') => `(?<${group}>${NAME})`;
  const spell = (group = 'spell') => `(?<${group}>${SPELL})`;
  const owner = `(?:(?<actor>your)|${actor('actor2')}'s)`;
  const rule = (pattern) => new RegExp(`^(?:${pattern})$`, 'i');

  const Melee = rule(`${actor()} (?<verb>${VERBS.join('|')}) ${target()} for ${AMOUNT} points? of damage\\.${TAGS}`);
  const Direct = rule(`${actor()} hit ${target()} for ${AMOUNT} points? of (?<element>${ELEMENTS}) damage by ` +
    `${spell()}\\.${TAGS}`);
  const Tick = rule(`${target()} (?:has|have) taken ${AMOUNT} damage (?:from (?<actor>your) ${spell()}|from ` +
    `${spell('spell2')} by ${actor('actor2')}|from ${spell('spell3')}(?: by )?|by ${spell('spell4')})\\.${TAGS}`);
  const Shield = rule(`${target()} (?:is|are) (?<effect>pierced|burned|tormented|frozen|chilled|scorched) by ` +
    `${owner} (?<spell>thorns|flames|frost|fire|ice|spikes) for ${AMOUNT} points of non-melee damage[.!]${TAGS}`);
  const ReverseShield = rule(`${target()} (?:was|are) chilled to the bone for ${AMOUNT} points of non-melee ` +
    `damage[.!]${TAGS}`);
  const NonMelee = rule(`${target()} (?:was|were) hit by non-melee for ${AMOUNT} points of damage\\.${TAGS}`);
  const Heal = rule(`(?:Your ward heals you as it breaks! |You are generously healed\\. |${NAME} glows with holy ` +
    `light\\. |${NAME}'s promised interposition is fulfilled |${NAME} is soothed by Brell's Soothing Wave\\. )?` +
    `${actor()}(?: has| have)? healed ${target()}(?<hot> over time)? for (?<negative>-)?${AMOUNT}` +
    `(?: \\((?<asked>[0-9]{1,15})\\))? hit points(?: by ${spell()})?\\.${TAGS}`);
  const Defense = rule(`${actor()} (?:try|tries) to (?<verb>${ATTACKS.join('|')}|frenzy on) ${target()}, but ` +
    `(?:(?<miss>miss(?:es)?)|(?<defender>${NAME}) (?<result>parry|parries|ripostes?|dodges?|blocks?|` +
    `(?:is|are) INVULNERABLE)(?: with (?:your|his|her|its|their) (?<item>shield|staff))?|(?<skin>your|${NAME}'s) ` +
    `magical skin absorbs the blow)!${TAGS}`);
  const Absorb = rule(`(?:(?<target>your)|${target('target2')}'s) magical skin absorbs the damage of ${owner} ` +
    `(?<spell>thorns|flames|frost)\\.`);
  const Death = rule(`(?:(?<actor>You) have slain ${target()}!|${target('target2')} (?:was|has been|have been) ` +
    `slain by ${actor('actor2')}?!|${target('target3')}(?: has| have)? died\\.)`);
  const DivineHeal = rule(`(?<actor>The gods) have healed ${target()} for ${AMOUNT} points of damage\\.`);
  const Cast = rule(`${actor()} begins? (?:(?<mode>casting|singing) ${spell()}\\.|to (?<mode2>cast a spell|` +
    `sing a song)\\. <${spell('spell2')}>)`);
  const Raid = rule('(?<actor>[a-z]{1,24}) (?<raid>(?:has |have )?joined the (?:raid|group)|(?:has|have) left the ' +
    '(?:raid|group)|is now the leader of your raid)\\.');
  const Frame = rule(`Targeted \\((?<frame>NPC|Player)\\):? +${target()}`);
  const Zone = rule(`You have entered ${target()}\\.`);
  // A summon naming its master after /pet leader; only this exact sentence passes.
  const PetLeader = rule("(?<actor>[a-z][a-z0-9 \\x60-]{0,63}?) says,? 'My leader is (?<target>[a-z]{1,24})\\.?'");
  const ResurrectionXp = rule('You regain some experience from resurrection\\. \\([0-9]+(?:\\.[0-9]+)?%\\)');
  const Character = rule('[a-z]{1,24}');
  // .NET's \b uses Unicode word characters.
  const WORD = '[\\p{L}\\p{Mn}\\p{Nd}\\p{Pc}]';
  const Speech = new RegExp(`(?<!${WORD})(?:says?|tells?|told|shouts?|auctions?|whispers?|ooc|guildsay|emotes?)` +
    `(?!${WORD})|, *['"]`, 'iu');

  const OBSERVER = new Map([
    ['Returning to Bind Location. Please wait', 'Release'],
    ['You have returned to your bind point', 'Release'],
    ['You have returned to your bind location', 'Release'],
    ['You have been returned to your bind point', 'Release'],
    ['You have been returned to your bind location', 'Release'],
    ['You have been resurrected', 'Resurrection'],
    ['You regain some experience from resurrection', 'Resurrection'],
    ['You feel weak from your recent return to the living', 'Resurrection'],
    ['You have been charmed', 'Charm'],
    ['You are charmed', 'Charm'],
    ['You are no longer charmed', 'CharmEnd'],
    ['You lose control of yourself', 'ControlLost'],
    ['You lost control of yourself', 'ControlLost'],
    ['You have lost control of yourself', 'ControlLost'],
    ['You regain control of yourself', 'ControlEnd'],
    ['You regain control', 'ControlEnd'],
    ['You have regained control of yourself', 'ControlEnd'],
    ['You flee in panic', 'Fear'],
    ['You flee in terror', 'Fear'],
    ['You freeze in terror', 'Fear'],
    ['Your mind fills with fear', 'Fear'],
    ['Your mind is wracked by fear', 'Fear'],
    ['You are overcome with fear', 'Fear'],
    ['You are too frightened to fight', 'Fear'],
    ['You are no longer afraid', 'FearEnd']
  ].map(([text, kind]) => [text.toLowerCase(), kind]));

  const COMBAT = new Set(['Damage', 'Heal', 'Defense', 'Death']);
  const PRONOUNS = new Set(['itself', 'himself', 'herself', 'themselves']);
  const COMPANIONS = new Set(['your pet', 'your warder', 'your ward', 'your familiar']);

  function field(match, key) {
    const groups = match.groups;
    for (const name of [key, key + '2', key + '3', key + '4']) if (groups[name] !== undefined) return groups[name];
    return '';
  }

  // The kind of event Forge reads from a line (Damage, Heal, Defense, Death, Cast, Identity, Zone, Loading or an
  // observer status), or null when Forge ignores it. Chat always gives null.
  function parse(character, action) {
    if (action.length === 0 || action.length > 512) return null;
    const lower = action.toLowerCase();
    if (lower.startsWith('you regain ') && ResurrectionXp.test(action) && Character.test(character)) {
      return 'Resurrection';
    }
    if (lower.startsWith('you') || lower.startsWith('returning to bind')) {
      const signal = OBSERVER.get(lower.replace(/[.!]+$/, ''));
      if (signal && Character.test(character)) return signal;
    }

    const has = (fragment) => lower.includes(fragment);
    const r = has("'my leader is ") ? PetLeader
      : has('the gods have healed ') ? DivineHeal
      : has(' points of damage.') || has(' point of damage.') ? (has(' hit by non-melee ') ? NonMelee : Melee)
        : has(' damage by ') && (has(' points of ') || has(' point of ')) ? Direct
          : has(' taken ') ? Tick
            : has(' points of non-melee damage') ? (has(' chilled to the bone ') ? ReverseShield : Shield)
              : has(' healed ') ? Heal
                : has(', but ') ? Defense
                  : has(' magical skin absorbs the damage of ') ? Absorb
                    : has(' slain ') || has(' died.') ? Death
                      : has(' begin') ? Cast
                        : has(' raid.') || has(' group.') ? Raid
                          : has('targeted (') ? Frame
                            : has('you have entered ') ? Zone : null;
    if (r === null) return lower === 'loading, please wait...' && Character.test(character) ? 'Loading' : null;

    if (!Character.test(character) || (r !== PetLeader && Speech.test(action))) return null;
    // Passive ticks have no healer; "over time" is not the name of a recipient.
    if (r === Heal && (has(' been healed ') || has(' is healed ') || has(' are healed ') || has(' was healed '))) {
      return null;
    }
    const match = r.exec(action);
    if (!match) return null;
    const entity = (value) => {
      const v = value.toLowerCase();
      if (v === 'you' || v === 'your' || v === 'yourself') return character;
      if (COMPANIONS.has(v)) return character + '`s ' + v.slice(5);
      return value;
    };
    const who = entity(field(match, 'actor'));
    const rawTarget = field(match, 'target');
    const whom = PRONOUNS.has(rawTarget.toLowerCase()) ? who : entity(rawTarget);
    if (who !== who.trim() || whom !== whom.trim()) return null;
    const digits = field(match, 'amount');
    if (digits.length > 0 && Number(digits) >= 2 ** 48) return null;

    switch (r) {
      case Melee: case Direct: case Tick: case Shield: case ReverseShield: case NonMelee:
        return 'Damage';
      case Absorb:
        return 'Defense';
      case DivineHeal:
        return 'Heal';
      case Heal:
        return field(match, 'hot').length === 0 && field(match, 'negative').length !== 0 ? null : 'Heal';
      case Defense: {
        let result;
        switch (field(match, 'result').toLowerCase()) {
          case 'parry': case 'parries': result = 'parries'; break;
          case 'riposte': case 'ripostes': result = 'ripostes'; break;
          case 'block': case 'blocks': result = 'blocks'; break;
          case 'dodge': case 'dodges': result = 'dodges'; break;
          case 'is invulnerable': case 'are invulnerable': result = 'is INVULNERABLE'; break;
          default: result = field(match, 'miss').length > 0 ? 'misses' : 'absorbs';
        }
        let defender = field(match, 'defender');
        if (result === 'absorbs') {
          const skin = field(match, 'skin');
          defender = skin.toLowerCase().endsWith("'s") ? skin.slice(0, -2) : skin;
        }
        if (result !== 'misses' && entity(defender).toLowerCase() !== whom.toLowerCase()) return null;
        if (field(match, 'item').length > 0 && result !== 'blocks') return null;
        return 'Defense';
      }
      case Death:
        return 'Death';
      case Cast:
        return 'Cast';
      case Raid: case Frame: case PetLeader:
        return 'Identity';
      default: {
        const place = whom.toLowerCase();
        return place === 'a safe area' || place.startsWith('an area where ') ? null : 'Zone';
      }
    }
  }

  const isCombat = (kind) => kind !== null && COMBAT.has(kind);

  // ---------- Raids (Forge's SessionFinder) ----------

  const NONE = 0, JOIN = 1, LEAVE = 2, INVITE = 3, ROSTER = 4, COMBAT_SIGNAL = 5, CONTEXT = 6;
  const REJOIN_GAP = 10 * MINUTE;
  const IDLE_GAP = 45 * MINUTE;
  const LONG_BREAK = 2 * HOUR;
  const RosterLine = /^(?<who>[A-Za-z]+) (?<verb>joined|has joined|has left|was removed from|has been removed from) the raid[.!]$/i;
  const Invitation = /^(?:[A-Za-z]+ (?:has invited|invites) you to join (?:a|the|their) raid|You have been invited to join (?:a|the) raid(?: by [a-z]+)?)[.!](?: +Would you like to join\?.*)?$/i;
  const MENTIONS_RAID = /raid/i;
  const JOINS = new Set(['you formed a raid', 'you have joined the raid', 'you have joined a raid', 'you joined a raid',
    'you have been added to the raid', 'you have been added to a raid', 'you are now in a raid']);
  const LEAVES = new Set(['you have left the raid', 'you left the raid', 'you have been removed from the raid',
    'you have been kicked from the raid', 'you are no longer in a raid', 'you have disbanded the raid',
    'you were removed from the raid', 'your raid was disbanded', 'the raid has been disbanded',
    'your raid has been disbanded', 'the raid was disbanded']);
  const ROSTERS = new Set(['the raid leader has unlocked the raid', 'the raid leader has locked the raid',
    'you gained raid experience', 'you gain raid experience']);

  // Raid membership, invitations and roster notices: system text that carries no chat.
  function membership(action, character) {
    if (action === 'LOADING, PLEASE WAIT...' || action === 'Returning to Bind Location. Please wait...' ||
      action.startsWith('You have entered ')) return CONTEXT;
    if (action.length > 180 || !MENTIONS_RAID.test(action) || action.includes(", '")) return NONE;
    const key = action.replace(/[.!]+$/, '').toLowerCase();
    if (JOINS.has(key)) return JOIN;
    if (LEAVES.has(key)) return LEAVE;
    if (ROSTERS.has(key)) return ROSTER;
    const lower = action.toLowerCase();
    if (lower === `${character} has been delegated raid master looter.`.toLowerCase()) return ROSTER;
    if (lower.startsWith('the raid leader has locked the raid.')) return ROSTER;
    if (Invitation.test(action)) return INVITE;
    const match = RosterLine.exec(action);
    if (!match) return NONE;
    const who = match.groups.who.toLowerCase();
    if (who !== character.toLowerCase() && who !== 'you') return ROSTER;
    return match.groups.verb.toLowerCase().endsWith('joined') ? JOIN : LEAVE;
  }

  const isRaidNotice = (action, character) => membership(action.trimEnd(), character) !== NONE;

  const looksLikeCombat = (action) => action.includes(' damage') || action.includes(' healed ') ||
    action.includes(', but ') || action.includes(' slain ') || action.endsWith(' died.');

  function session(start, end, joined, left, rejoins, raidSignals, invitedAt) {
    return {
      start, end, joined, left, rejoins, raidSignals, invitedAt,
      likelyRaid: joined || left || raidSignals,
      kind: joined || left ? 'Raid' : raidSignals ? 'Likely raid' : 'Combat'
    };
  }

  // Raids and combat sessions in one character's log, newest first.
  function findSessions(source, options = {}) {
    return reading(source, () => scanSessions(source, options));
  }

  async function scanSessions(source, options) {
    const character = source.character;
    const sessions = [];
    let start = null, invite = null, acceptedInvite = null, context = null, previous = null;
    let last = NEVER, lastCombat = NEVER;
    let joined = false, roster = false, hasCombat = false;
    let rejoins = 0;

    const finish = (left = false) => {
      if (start !== null && (hasCombat || left)) {
        const found = session(start, last, joined, left, rejoins, roster, acceptedInvite);
        if (hasCombat) sessions.push(found);
        previous = left ? found : null;
      }
      start = invite = acceptedInvite = context = null;
      joined = roster = hasCombat = false;
      rejoins = 0;
      lastCombat = NEVER;
    };

    await scanLines(source, (time, line, action) => {
      let signal = membership(action.trimEnd(), character);
      if (signal === NONE) {
        if (time === lastCombat || !looksLikeCombat(action) || !isCombat(parse(character, action))) return;
        signal = COMBAT_SIGNAL;
      }
      if (start !== null && (time < last || time - start >= DAY || time - last > (joined ? LONG_BREAK : IDLE_GAP))) {
        finish();
      }
      if (signal === CONTEXT) {
        if (start !== null && time - last <= 5 * MINUTE) last = time;
        else context = time;
        return;
      }
      if (signal === INVITE) {
        invite = time;
        return;
      }
      if (signal === JOIN) {
        // Re-open a recently closed session even if some combat was observed during the disconnect.
        if (previous !== null && time >= previous.end && time - previous.end <= REJOIN_GAP &&
          time - previous.start < DAY) {
          if (sessions.length > 0 && sessions[sessions.length - 1] === previous) {
            sessions.pop();
            hasCombat = true;
          }
          start = previous.start;
          joined = previous.joined;
          acceptedInvite = previous.invitedAt;
          roster = roster || previous.raidSignals;
          rejoins = previous.rejoins + 1;
        } else if (joined && time - last <= REJOIN_GAP) {
          if (time !== last) rejoins++;
        } else {
          const invitation = invite;
          finish();
          start = time;
          joined = true;
          if (invitation !== null && time >= invitation && time - invitation <= REJOIN_GAP) acceptedInvite = invitation;
        }
        previous = null;
        invite = null;
      } else if (signal === LEAVE) {
        if (start !== null) {
          last = time;
          finish(true);
        }
        return;
      } else if (signal === ROSTER) {
        roster = true;
      } else {
        hasCombat = true;
        lastCombat = time;
      }
      if (start === null) start = context !== null && time >= context && time - context <= 5 * MINUTE ? context : time;
      last = time;
    }, options);
    finish();
    return sessions.sort((a, b) => b.start - a.start);
  }

  // ---------- Clipping (Forge's RaidClip) ----------

  const pad = (n, width = 2) => String(n).padStart(width, '0');
  const fileStamp = (t) => {
    const d = new Date(t);
    return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}_` +
      `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
  };
  const clipName = (source, start) => `eqlog_${source.character}_${source.server}_raid_${fileStamp(start)}`;

  // One character's shareable lines for one raid: the raid plus ten minutes before and five after, and the last zone
  // entered before that so the parser knows where the raid began.
  async function collect(source, start, end, options = {}) {
    if (needsIdentity(source)) throw new Error('Choose the character who recorded this log first.');
    if (end < start) throw new Error('The raid ends before it starts.');
    return reading(source, () => clip(source, start, end, options));
  }

  async function clip(source, start, end, options) {
    const from = start - LEAD;
    const to = end + TAIL;
    const out = new LineBuffer();
    let kept = 0, scanned = 0, combat = 0, first = null, last = null;
    let zone = null, loading = null;
    await scanLines(source, (time, line, action) => {
      if (time < from) {
        if (action.startsWith('You have entered ') && parse(source.character, action) === 'Zone') {
          zone = line;
          loading = null;
        } else if (action.toLowerCase() === 'loading, please wait...') {
          loading = line;
        }
        return;
      }
      if (time > to) return;
      scanned++;
      const kind = parse(source.character, action);
      if (kind === null && !isRaidNotice(action, source.character)) return;
      if (isCombat(kind) && time >= start && time <= end) combat++;
      if (kept === 0) {
        if (zone !== null) out.line(zone);
        if (loading !== null) out.line(loading);
        first = time;
      }
      out.line(line);
      kept++;
      last = time;
    }, options);
    return { source, start, entry: clipName(source, start) + '.txt', bytes: out.toBytes(), kept, scanned, combat, first, last };
  }

  // Other characters' logs with combat during the raid: usually characters boxed by the same person. A log that can't
  // be read is reported in `skipped` rather than stopping the clip.
  async function findBoxed(logs, main, raid, { onCheck, ...options } = {}) {
    const same = (a, b) => a.toLowerCase() === b.toLowerCase();
    const candidates = logs.filter((other) => !needsIdentity(other) && !same(other.character, main.character) &&
      same(other.server, main.server) && other.modified >= raid.start - LEAD);
    const best = new Map();
    const skipped = [];
    for (let i = 0; i < candidates.length; i++) {
      onCheck?.(i, candidates.length, candidates[i]);
      let part;
      try {
        part = await collect(candidates[i], raid.start, raid.end, options);
      } catch (error) {
        if (error?.name === 'AbortError') throw error;
        skipped.push({ source: candidates[i], reason: error.message });
        continue;
      }
      if (part.combat < 10) continue;
      const key = part.source.character.toLowerCase();
      if (!best.has(key) || part.kept > best.get(key).kept) best.set(key, part);
    }
    return { checked: candidates.length, parts: [...best.values()], skipped };
  }

  // ---------- Finding logs ----------

  const EXTENSIONS = new Set(['.txt', '.log', '.gz']);
  const LOG_NAME = /^eqlog_([a-z]+)_([a-z0-9]+?)(?=[._ -]|(?:19|20)\d{2}[-_.]?\d{2})/i;
  const baseName = (path) => path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  const extension = (name) => {
    const dot = name.lastIndexOf('.');
    return dot < 0 ? '' : name.slice(dot).toLowerCase();
  };
  const needsIdentity = (source) => !source.character || !source.character.trim() || !source.server ||
    !source.server.trim();

  function makeSource(file, { path = file.name, install = '', entry = null, reopen = null } = {}) {
    const name = baseName(entry ? entry.name : path);
    return {
      file, entry, path, install, name, reopen,
      label: entry ? `${baseName(path)} : ${name}` : name,
      character: '',
      server: '',
      modified: wallClock(file.lastModified ?? Date.now()),
      size: entry ? entry.length : file.size
    };
  }

  // Chromium won't read a chosen file once it has changed on disk, which EverQuest does all the time while a character
  // is logged in. Sources that can be reopened (a chosen or dropped folder, dropped files) get a fresh copy before
  // every read, and again if the log grows while it is being read.
  const isStale = (error) => error?.name === 'NotReadableError' ||
    (error?.name === 'TypeError' && /network error|failed to fetch/i.test(error.message ?? ''));

  async function reading(source, read) {
    for (let attempt = 1; ; attempt++) {
      if (source.reopen) {
        source.file = await source.reopen();
        source.modified = wallClock(source.file.lastModified ?? Date.now());
        if (!source.entry) source.size = source.file.size;
      }
      try {
        return await read();
      } catch (error) {
        if (!isStale(error)) throw error;
        if (source.reopen && attempt < 5) continue;
        throw new Error(`${source.label} changed after it was chosen, because EverQuest is still writing to it. ` +
          (source.reopen ? 'Try again in a moment.'
            : 'Choose it again, or use Choose your EverQuest folder, which reads new lines by itself.'));
      }
    }
  }

  // Turns files into character logs, newest first. Items are { file, path?, install? }. Original eqlog_Name_server
  // names are read from the name; with includeRenamed, other timestamped logs are kept for the user to identify.
  // Zip files contribute each log inside them. Files that can't be read are reported in `skipped`.
  async function discover(items, { includeRenamed = true } = {}) {
    const logs = [];
    const skipped = [];
    const seen = new Set();
    const add = async (item, entry) => {
      const source = makeSource(item.file, { ...item, entry });
      const key = `${source.path.toUpperCase()}|${entry ? entry.name : ''}`;
      if (seen.has(key) || !EXTENSIONS.has(extension(source.name))) return;
      seen.add(key);
      const match = LOG_NAME.exec(source.name);
      if (match) {
        if (match[1].toLowerCase() !== 'raidmaster') logs.push({ ...source, character: match[1], server: match[2] });
        return;
      }
      if (!includeRenamed) return;
      let timestamped = false;
      await reading(source, () => scanLines(source, () => { timestamped = true; }, { limit: PROBE_CHARS }));
      if (timestamped) logs.push(source);
    };
    for (const item of items) {
      try {
        if (/\.zip$/i.test(item.file.name)) {
          const names = new Set();
          for (const entry of await zipEntries(item.file)) {
            if (names.has(entry.name)) continue;
            names.add(entry.name);
            await add(item, entry);
          }
        } else {
          await add(item, null);
        }
      } catch (error) {
        skipped.push({ name: item.path ?? item.file.name, reason: error.message });
      }
    }
    return { logs: logs.sort((a, b) => b.modified - a.modified), skipped };
  }

  // Assigns the character and server to a renamed log, with the same rules as Forge.
  function identify(source, character, server) {
    character = character.trim();
    server = server.trim();
    if (character.length < 1 || character.length > 24 || !/^[A-Za-z]+$/.test(character) ||
      character.toLowerCase() === 'raidmaster') {
      throw new Error('Enter the character who recorded this log, using letters only. Raidmaster is reserved.');
    }
    if (server.length < 1 || server.length > 32 || !/^[A-Za-z0-9]+$/.test(server)) {
      throw new Error('Enter the server short name using letters and numbers only, for example teek.');
    }
    return {
      ...source,
      character: character[0].toUpperCase() + character.slice(1).toLowerCase(),
      server: server.toLowerCase()
    };
  }

  // ---------- Zip ----------

  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  async function deflateRaw(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  // A standard zip of { name, bytes } files, deflated.
  async function zip(files, now = new Date()) {
    const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    const ascii = new TextEncoder();
    const body = [];
    const directory = [];
    let offset = 0;
    for (const file of files) {
      const name = ascii.encode(file.name);
      const data = await deflateRaw(file.bytes);
      const crc = crc32(file.bytes);
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);
      local.setUint16(8, 8, true);
      local.setUint16(10, time, true);
      local.setUint16(12, date, true);
      local.setUint32(14, crc, true);
      local.setUint32(18, data.length, true);
      local.setUint32(22, file.bytes.length, true);
      local.setUint16(26, name.length, true);
      body.push(local, name, data);
      const central = new DataView(new ArrayBuffer(46));
      central.setUint32(0, 0x02014b50, true);
      central.setUint16(4, 20, true);
      central.setUint16(6, 20, true);
      central.setUint16(10, 8, true);
      central.setUint16(12, time, true);
      central.setUint16(14, date, true);
      central.setUint32(16, crc, true);
      central.setUint32(20, data.length, true);
      central.setUint32(24, file.bytes.length, true);
      central.setUint16(28, name.length, true);
      central.setUint32(42, offset, true);
      directory.push(central, name);
      offset += 30 + name.length + data.length;
    }
    const size = directory.reduce((n, part) => n + part.byteLength, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, size, true);
    end.setUint32(16, offset, true);
    return new Blob([...body, ...directory, end], { type: 'application/zip' });
  }

  // One archive with a file per character, named like the Windows clipper's.
  async function save(parts, now = new Date()) {
    if (parts.length === 0) throw new Error('Nothing to save.');
    const empty = parts.find((part) => part.kept === 0);
    if (empty) throw new Error(`No combat or raid lines for ${empty.source.character} around that raid.`);
    if (new Set(parts.map((part) => part.entry.toLowerCase())).size !== parts.length) {
      throw new Error('Choose one log per character.');
    }
    const name = parts.length === 1 ? parts[0].entry.replace(/\.txt$/, '')
      : `eqlog_${parts.map((part) => part.source.character).join('+')}_${parts[0].source.server}_raid_` +
        fileStamp(parts[0].start);
    const blob = await zip(parts.map((part) => ({ name: part.entry, bytes: part.bytes })), now);
    return { name: `${name}.zip`, blob };
  }

  const api = {
    LEAD, TAIL, wallClock, parseStamp, parse, isCombat, isRaidNotice, scanLines, findSessions, collect, findBoxed,
    discover, identify, needsIdentity, save, zip, zipEntries, zipEntryStream, crc32
  };
  globalThis.EQClip = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})();
