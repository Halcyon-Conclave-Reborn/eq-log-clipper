// EQ Log Clipper page. Reads the files you pick, finds raids and saves the clip as a download; see eqclip.js.
(function () {
  'use strict';
  const C = globalThis.EQClip;
  const $ = (id) => document.getElementById(id);
  const state = { logs: [], log: null, raids: [], main: null, boxed: [], download: null };

  // ---------- Formatting (times are the log's own wall clock) ----------

  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (n) => String(n).padStart(2, '0');
  const at = (t) => new Date(t);
  const clock = (t) => `${pad(at(t).getUTCHours())}:${pad(at(t).getUTCMinutes())}`;
  const day = (t) => `${DAYS[at(t).getUTCDay()]} ${MONTHS[at(t).getUTCMonth()]} ${at(t).getUTCDate()}`;
  const length = (ms) => `${Math.floor(ms / 3600000)}h ${pad(Math.floor(ms / 60000) % 60)}m`;
  const count = (n) => n.toLocaleString('en-US');
  const size = (bytes) => bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'class') node.className = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value);
    }
    for (const child of children) if (child !== null && child !== undefined && child !== false) node.append(child);
    return node;
  }

  function status(message, error = false) {
    const box = $('status');
    box.hidden = !message;
    box.textContent = message ?? '';
    box.classList.toggle('error', error);
    box.setAttribute('role', error ? 'alert' : 'status');
  }

  function progress(id, text, done = 0, total = 0) {
    const box = $(id);
    box.hidden = text === null;
    if (text === null) return;
    const bar = box.querySelector('progress');
    if (total > 0) {
      bar.max = total;
      bar.value = Math.min(done, total);
    } else {
      bar.removeAttribute('value');
    }
    box.querySelector('span').textContent = text;
  }

  function show(step) {
    const steps = ['step-character', 'step-raid', 'step-save'];
    steps.forEach((id, i) => { $(id).hidden = i + 2 > step; });
    if (step > 1) $(steps[step - 2]).scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // Work can start more work (one log found opens it at once), so controls unlock when the last piece ends.
  let depth = 0;
  async function busy(work) {
    if (depth++ === 0) {
      document.body.classList.add('busy');
      document.querySelectorAll('button, input').forEach((control) => { control.disabled = true; });
    }
    try {
      await work();
    } catch (error) {
      console.error(error);
      status(error.message || String(error), true);
    } finally {
      if (--depth === 0) {
        document.body.classList.remove('busy');
        document.querySelectorAll('button, input').forEach((control) => { control.disabled = false; });
      }
    }
  }

  function choose(list, button) {
    list.querySelectorAll('button').forEach((b) => b.classList.toggle('chosen', b === button));
  }

  // ---------- Getting files ----------

  const isLog = (name) => /^eqlog_.*\.txt$/i.test(name);

  // Folders: the EverQuest folder, its Logs folder, or a folder holding several installs. Works on both
  // FileSystemDirectoryHandle (folder picker) and dropped folders (wrapped by fromEntry).
  async function folderLogs(dir) {
    const items = [];
    const children = async (folder) => {
      const list = [];
      for await (const entry of folder.values()) list.push(entry);
      return list;
    };
    const take = async (entries, install, prefix) => {
      for (const entry of entries) {
        if (entry.kind === 'file' && isLog(entry.name)) {
          items.push({ file: await entry.getFile(), path: `${prefix}/${entry.name}`, install, reopen: () => entry.getFile() });
        }
      }
    };
    const top = await children(dir);
    const own = dir.name.toLowerCase() === 'logs' ? '' : dir.name;
    await take(top, own, dir.name);
    const logs = top.find((e) => e.kind === 'directory' && e.name.toLowerCase() === 'logs');
    if (logs) await take(await children(logs), dir.name, `${dir.name}/${logs.name}`);
    if (items.length === 0) {
      for (const install of top.filter((e) => e.kind === 'directory')) {
        const inner = (await children(install)).find((e) => e.kind === 'directory' && e.name.toLowerCase() === 'logs');
        if (inner) await take(await children(inner), install.name, `${dir.name}/${install.name}/${inner.name}`);
      }
    }
    return items;
  }

  function fromEntry(entry) {
    return {
      name: entry.name,
      kind: entry.isDirectory ? 'directory' : 'file',
      getFile: () => new Promise((resolve, reject) => entry.file(resolve, reject)),
      async *values() {
        const reader = entry.createReader();
        for (;;) {
          const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
          if (batch.length === 0) return;
          for (const child of batch) yield fromEntry(child);
        }
      }
    };
  }

  // Firefox and Safari: a folder chosen with <input webkitdirectory> arrives as a flat list of every file in it.
  function flatFolderLogs(files) {
    const items = [];
    for (const file of files) {
      const parts = (file.webkitRelativePath || file.name).split('/');
      const name = parts[parts.length - 1];
      if (!isLog(name)) continue;
      const parent = parts.length >= 2 ? parts[parts.length - 2] : '';
      if (parts.length === 2) items.push({ file, path: parts.join('/'), install: parts[0] });
      else if (parent.toLowerCase() === 'logs' && parts.length <= 4) {
        items.push({ file, path: parts.join('/'), install: parts[parts.length - 3] });
      }
    }
    return items;
  }

  // ---------- Remembering folders (Edge and Chrome keep the handles in this browser only) ----------

  const REMEMBERED = 3;

  function database() {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open('eq-log-clipper', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('folders');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
  }

  function stored(db, key) {
    return new Promise((resolve) => {
      const get = db.transaction('folders').objectStore('folders').get(key);
      get.onsuccess = () => resolve(get.result ?? null);
      get.onerror = () => resolve(null);
    });
  }

  // Most recent first. Earlier versions kept a single folder under 'everquest'.
  async function recall() {
    try {
      const db = await database();
      const recent = await stored(db, 'recent');
      if (recent) return recent;
      const single = await stored(db, 'everquest');
      return single ? [single] : [];
    } catch {
      return [];
    }
  }

  async function remember(handle) {
    try {
      const recent = [handle];
      for (const other of await recall()) {
        if (recent.length < REMEMBERED && !await other.isSameEntry(handle)) recent.push(other);
      }
      const db = await database();
      const store = db.transaction('folders', 'readwrite').objectStore('folders');
      store.put(recent, 'recent');
      store.delete('everquest');
    } catch {
      // Remembering is a convenience only.
    }
  }

  // One button per remembered folder, so each permission prompt comes from its own click.
  async function showRemembered() {
    document.querySelectorAll('.reuse').forEach((button) => button.remove());
    let after = $('pick-folder');
    for (const handle of await recall()) {
      const button = el('button', { type: 'button', class: 'reuse' }, `Use ${handle.name} again`);
      button.addEventListener('click', () => busy(async () => {
        let allowed = await handle.queryPermission({ mode: 'read' });
        if (allowed !== 'granted') allowed = await handle.requestPermission({ mode: 'read' });
        if (allowed !== 'granted') {
          throw new Error(`The browser didn't allow reading ${handle.name}. Choose the folder again.`);
        }
        await load(await folderLogs(handle), []);
      }));
      after.after(button);
      after = button;
    }
  }

  // ---------- Step 2: characters ----------

  const logKey = (log) => `${log.path.toUpperCase()}|${log.entry ? log.entry.name : ''}`;

  // Each choice adds to the list, so characters boxed from different EverQuest folders can share one zip. Two
  // installs often share a folder name (a copied install, say), so the same log can turn up twice: the copy written
  // last is kept, since it has the latest raids. Choosing the same file again refreshes it.
  async function load(folderItems, fileItems) {
    status(null);
    status('Reading your logs…');
    const named = await C.discover(folderItems, { includeRenamed: false });
    const imported = await C.discover(fileItems, { includeRenamed: true });
    const found = [...named.logs, ...imported.logs];
    const logs = new Map(state.logs.map((log) => [logKey(log), log]));
    const older = [];
    for (const log of found) {
      const listed = logs.get(logKey(log));
      if (listed && listed.modified > log.modified) older.push(log.label);
      else logs.set(logKey(log), log);
    }
    state.logs = [...logs.values()].sort((a, b) => b.modified - a.modified);
    const skipped = [...named.skipped, ...imported.skipped];
    const notes = [];
    if (skipped.length) notes.push(`Couldn't read ${skipped.map((s) => `${s.name} (${s.reason})`).join(', ')}.`);
    if (older.length) {
      notes.push(`Left out the copy of ${older.join(', ')} just chosen: the one already listed was written ` +
        'more recently.');
    }
    status(notes.length ? notes.join(' ') : null, skipped.length > 0);
    labelPickers();
    if (found.length === 0) {
      status("No EverQuest logs there. Choose the EverQuest folder (the one with eqgame.exe in it) or its Logs " +
        'folder, or pick the log files themselves. No logs yet? Type /log on in game.', true);
      return;
    }
    showLogs();
  }

  function labelPickers() {
    const any = state.logs.length > 0;
    $('pick-folder').textContent = any ? 'Add another EverQuest folder' : 'Choose your EverQuest folder';
    $('pick-files-button').textContent = any ? 'Add log files' : 'Choose log files';
    $('start-over').hidden = !any;
  }

  function startOver() {
    if (state.download) URL.revokeObjectURL(state.download);
    Object.assign(state, { logs: [], log: null, raids: [], main: null, boxed: [], download: null });
    $('logs').replaceChildren();
    $('identity').hidden = true;
    status(null);
    show(1);
    labelPickers();
  }

  function showLogs() {
    const list = $('logs');
    list.replaceChildren();
    $('identity').hidden = true;
    const installs = new Set(state.logs.map((log) => log.install)).size;
    // No log opens by itself, even when there's only one: reading a big log takes a while and the buttons that add
    // another folder wait for it.
    for (const log of state.logs) {
      const title = log.character ? `${log.character}` : 'Renamed log';
      const button = el('button', { type: 'button' },
        el('span', { class: 'title' }, title, log.server ? el('span', { class: 'tag' }, `  ${log.server}`) : null),
        el('span', { class: 'side' }, `${day(log.modified)}, ${clock(log.modified)} · ${size(log.size)}`),
        el('span', { class: 'detail' }, log.label + (installs > 1 && log.install ? `  ·  in ${log.install}` : '')));
      button.addEventListener('click', () => {
        choose(list, button);
        pickLog(log);
      });
      list.append(el('li', {}, button));
    }
    show(2);
  }

  function pickLog(log) {
    if (!C.needsIdentity(log)) {
      $('identity').hidden = true;
      busy(() => findRaids(log));
      return;
    }
    show(2);
    const form = $('identity');
    form.hidden = false;
    $('identity-question').textContent = `Which character wrote ${log.label}?`;
    $('identity-name').value = '';
    $('identity-name').focus();
    form.onsubmit = (event) => {
      event.preventDefault();
      try {
        const named = C.identify(log, $('identity-name').value, $('identity-server').value);
        status(null);
        busy(() => findRaids(named));
      } catch (error) {
        status(error.message, true);
      }
    };
  }

  // ---------- Step 3: raids ----------

  async function findRaids(log) {
    state.log = log;
    show(3);
    $('raids').replaceChildren();
    $('raid-note').hidden = true;
    $('more-raids').hidden = true;
    const label = `Looking for raids in ${size(log.size)} of ${log.character}'s log…`;
    progress('raid-progress', label);
    const sessions = await C.findSessions(log, {
      onProgress: (done, total) => progress('raid-progress', label, done, total)
    });
    progress('raid-progress', null);
    let raids = sessions.filter((s) => s.likelyRaid);
    if (raids.length === 0 && sessions.length > 0) {
      raids = sessions;
      $('raid-note').textContent = 'No raid joins found, so these are your recent combat sessions.';
      $('raid-note').hidden = false;
    }
    if (raids.length === 0) throw new Error(`No combat found in ${log.label}.`);
    state.raids = raids;
    listRaids(9);
  }

  function listRaids(limit) {
    const list = $('raids');
    list.replaceChildren();
    for (const raid of state.raids.slice(0, limit)) {
      const extra = raid.rejoins > 0 ? ` · ${raid.rejoins} ${raid.rejoins === 1 ? 'rejoin' : 'rejoins'}` : '';
      const button = el('button', { type: 'button' },
        el('span', { class: 'title' }, `${day(raid.start)}  ·  ${clock(raid.start)} – ${clock(raid.end)}`),
        el('span', { class: 'side' }, `${length(raid.end - raid.start)} · ${raid.kind}${extra}`));
      button.addEventListener('click', () => {
        choose(list, button);
        busy(() => clipRaid(raid));
      });
      list.append(el('li', {}, button));
    }
    const more = $('more-raids');
    more.hidden = state.raids.length <= limit;
    more.textContent = `Show ${state.raids.length - limit} older`;
    more.onclick = () => listRaids(state.raids.length);
  }

  // ---------- Step 4: copy, boxed characters, save ----------

  async function clipRaid(raid) {
    show(4);
    for (const id of ['boxed', 'boxed-skipped', 'save', 'result']) $(id).hidden = true;
    $('main-summary').textContent = '';
    const log = state.log;
    progress('save-progress', 'Copying the raid…');
    const main = await C.collect(log, raid.start, raid.end, {
      onProgress: (done, total) => progress('save-progress', 'Copying the raid…', done, total)
    });
    if (main.kept === 0) throw new Error(`No combat or raid lines for ${log.character} around that raid.`);
    state.main = main;
    $('main-summary').textContent = `${log.character}: ${count(main.kept)} lines to keep, ` +
      `${clock(main.first)} – ${clock(main.last)}.`;
    const others = state.logs.filter((other) => other !== log);
    const found = await C.findBoxed(others, log, raid, {
      onCheck: (i, total, other) => progress('save-progress',
        `Checking ${total} other character ${total === 1 ? 'log' : 'logs'} for the same raid: ${other.character}…`, i, total)
    });
    progress('save-progress', null);
    state.boxed = found.parts;
    const list = $('boxed-list');
    list.replaceChildren();
    for (const part of found.parts) {
      list.append(el('li', {}, el('label', {},
        el('input', { type: 'checkbox', checked: '', 'data-character': part.source.character }),
        el('span', {}, el('strong', {}, part.source.character),
          el('span', { class: 'detail' }, `  ${count(part.combat)} combat lines · ${part.source.label}`)))));
    }
    $('boxed').hidden = found.parts.length === 0;
    $('boxed-skipped').hidden = found.skipped.length === 0;
    $('boxed-skipped').textContent = found.skipped.length === 0 ? '' : `Couldn't check ` +
      found.skipped.map((s) => `${s.source.character} (${s.reason})`).join('; ');
    $('save').hidden = false;
    $('save').focus();
  }

  async function save() {
    const picked = new Set([...$('boxed-list').querySelectorAll('input:checked')].map((i) => i.dataset.character));
    const parts = [state.main, ...state.boxed.filter((part) => picked.has(part.source.character))];
    const { name, blob } = await C.save(parts);
    if (state.download) URL.revokeObjectURL(state.download);
    state.download = URL.createObjectURL(blob);
    const link = $('result-link');
    link.href = state.download;
    link.download = name;
    link.click();
    $('result-file').textContent = `Saved ${name} (${size(blob.size)}), usually to your Downloads folder.` +
      (parts.length > 1 ? ` It holds a separate log for each character: ${parts.map((p) => p.source.character).join(', ')}.` : '');
    $('result-parts').replaceChildren(...parts.map((part) => el('li', {},
      `${part.source.character}: kept ${count(part.kept)} of ${count(part.scanned)} lines between ` +
      `${clock(part.first)} and ${clock(part.last)}. Everything else was left out.`)));
    $('result').hidden = false;
  }

  // ---------- Wiring ----------

  function supported() {
    try {
      new TextDecoder('windows-1252');
      return typeof CompressionStream === 'function' && typeof DecompressionStream === 'function' &&
        typeof Blob.prototype.stream === 'function';
    } catch {
      return false;
    }
  }

  async function init() {
    if (!supported()) {
      $('unsupported').hidden = false;
      $('step-logs').hidden = true;
      return;
    }
    const picker = typeof window.showDirectoryPicker === 'function';
    $('pick-folder').addEventListener('click', () => {
      if (!picker) {
        $('pick-folder-input').click();
        return;
      }
      busy(async () => {
        let dir;
        try {
          dir = await window.showDirectoryPicker({ id: 'everquest', mode: 'read' });
        } catch (error) {
          if (error.name === 'AbortError') return;
          throw error;
        }
        await remember(dir);
        await showRemembered();
        await load(await folderLogs(dir), []);
      });
    });
    $('pick-folder-input').addEventListener('change', (event) => {
      const files = [...event.target.files];
      event.target.value = '';
      busy(() => load(flatFolderLogs(files), []));
    });
    $('pick-files-button').addEventListener('click', () => $('pick-files').click());
    $('pick-files').addEventListener('change', (event) => {
      const files = [...event.target.files];
      event.target.value = '';
      busy(() => load([], files.map((file) => ({ file }))));
    });
    $('save').addEventListener('click', () => busy(save));
    $('start-over').addEventListener('click', startOver);

    const drop = $('drop');
    for (const name of ['dragenter', 'dragover']) {
      document.addEventListener(name, (event) => {
        event.preventDefault();
        drop.classList.add('over');
      });
    }
    document.addEventListener('dragleave', (event) => {
      if (event.relatedTarget === null) drop.classList.remove('over');
    });
    document.addEventListener('drop', (event) => {
      event.preventDefault();
      drop.classList.remove('over');
      // Entries must be taken during the event; the list is emptied once it returns.
      const folders = [];
      const files = [];
      for (const item of event.dataTransfer.items) {
        if (item.kind !== 'file') continue;
        const entry = item.webkitGetAsEntry?.();
        const file = item.getAsFile();
        if (entry?.isDirectory) folders.push(fromEntry(entry));
        else if (entry?.isFile) files.push({ file, reopen: fromEntry(entry).getFile });
        else if (file) files.push({ file });
      }
      busy(async () => {
        const folderItems = [];
        for (const folder of folders) folderItems.push(...await folderLogs(folder));
        await load(folderItems, files);
      });
    });

    if (picker) await showRemembered();
  }

  init();
})();
