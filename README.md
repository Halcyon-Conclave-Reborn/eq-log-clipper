# EQ Log Clipper (web)

A web page that cuts one raid out of an EverQuest log into a small zip for a merged raid parse. Raiders pick their
EverQuest folder, choose the character and raid, and download the zip to send to whoever runs the parse. It is
built for [EQ Log Forge](#eq-log-forge) on the Teek server, and the files it makes also open in EQLogParser.

## Privacy

- Everything happens in the browser. The log is read from the raider's disk and the zip is handed back as a download.
  There is no server-side code: GitHub Pages only serves the files in `site/`.
- `site/index.html` sets a Content-Security-Policy with `connect-src 'none'` and `form-action 'none'`, so the browser
  blocks the page from sending data anywhere. Once loaded, the page works offline.
- A line is copied only when it is recognized as combat, a spell cast, a death, observer status (fear, charm,
  resurrection), zoning, a raid notice or a pet naming its owner after `/pet leader`
  (`Janer says, 'My leader is Linar.'`, exactly that sentence, which parsers use to credit the pet's damage to its
  owner). Only lines from ten minutes before the raid to five minutes after are copied, plus the last zone entered
  before that. Tells, says, shouts, emotes (`/em`), guild, group, raid, channel, OOC and auction chat are never copied.
  Kept lines are byte-for-byte what the log wrote.
- In Edge and Chrome the page can remember the last three folders chosen, in this browser only, so next time one click
  (and the browser's permission prompt) reopens each.

## Using it

1. **Choose your EverQuest folder** (the one holding `eqgame.exe`), its `Logs` folder, or a folder holding several
   installs. Firefox lists every file in the folder first; that can take a moment. You can also choose or drop log
   files, renamed excerpts (the page asks whose log it is) or zip files. Every choice adds to the list, so someone
   boxing from EverQuest folders in different places chooses each one; **Start over** clears the list. Edge and
   Chrome offer the last three folders again next time.
2. Pick the character. Logs are listed by when they were last written, labelled by install when there are several.
3. Pick the raid. Raids are found from raid joins, leaves and roster notices; without any, recent combat sessions
   are listed.
4. Other characters' logs with at least ten combat lines during the raid (same server, written since the raid began)
   are offered for the same zip, for people who box. Save, then send the zip. Don't unzip it or rename the files
   inside: the parser reads whose log each one is from those names.

Edge and Chrome won't open anything inside `Program Files` with the folder button (Chromium blocks it). For a Steam
install there, drag the log files onto the page, or use **Choose log files**.

While a character is logged in, EverQuest keeps adding to its log, and a browser won't read a chosen file once it has
changed. Logs found through the folder button or dragged onto the page are opened again before each read, so they
keep working. With **Choose log files** the page asks you to choose the log again.

## How it works

`site/eqclip.js` holds the rules, mirroring EQ Log Forge's Windows clipper (`LogReader`, `EqParser`, `SessionFinder`
and `RaidClip`): Windows-1252 text, CR/LF/CRLF records, Forge's timestamp parsing, 16 KiB record limit, line
recognition, raid detection and the clip window. `site/app.js` is the page. There are no dependencies or build step.

The two implementations were compared on 30 real logs (760 MB): all 399 detected sessions and 93 raid clips
(269 MB of kept lines) matched byte for byte, as did clips saved from the page in Edge.

## Development

```
node --test test/                       # unit tests (Node 22 or later)
python -m http.server --directory site  # then open http://localhost:8000
```

Pushes to `main` run the tests and publish `site/` to GitHub Pages through `.github/workflows/pages.yml`. In the
repository settings, set **Pages → Build and deployment → Source** to **GitHub Actions** once.

## EQ Log Forge

EQ Log Forge is a separate Windows app that merges several raiders' logs into one deduplicated log, so damage done
out of one logger's range still counts. It reads these zips directly, one observer per file inside.

## License

MIT. See [LICENSE](LICENSE).
