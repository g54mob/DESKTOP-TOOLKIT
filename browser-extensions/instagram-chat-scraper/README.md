# Instagram Chat Scraper (Brave / Chrome extension)

Exports the Instagram DM conversation open in the current tab to **JSON, CSV,
TXT or HTML**. Everything runs in your browser: the extension talks only to
instagram.com with the session you are already logged in with, and the file
is saved with a normal download.

## Install in Brave

```bash
cd browser-extensions/instagram-chat-scraper
npm run build          # generates assets/ icons, assembles dist/instagram-chat-scraper/
```

1. Open `brave://extensions`.
2. Turn on **Developer mode** (top right).
3. **Load unpacked** -> pick `browser-extensions/instagram-chat-scraper/dist/instagram-chat-scraper`.
4. Pin the extension (puzzle icon -> pin).

No `npm install` needed: the build and the icon generator are dependency-free.
Works the same in Chrome / Edge (`chrome://extensions`, `edge://extensions`).

## Use

1. Open `https://www.instagram.com/direct/inbox/` and click a conversation.
2. Click the extension icon, pick a format, click **Export conversation**.
3. The popup can be closed -- the export keeps running in the tab. Reopen it
   to see progress, cancel, or save the same result in another format.

Options:

| Option | Meaning |
|--------|---------|
| Format | JSON (full records + meta), CSV (Excel-safe, UTF-8 BOM), TXT (readable log), HTML (self-contained chat view) |
| Days back | Fetch messages from now back to N days ago (e.g. `10` = last 10 days; empty = all time). Stops API paging and page scrolling as soon as older messages are reached |
| Message limit | Keep only the newest N messages (empty = all) |
| Method | **Auto**: Instagram API, falling back to page scroll. **Instagram API**: exact timestamps, usernames, reactions, replies, media links. **Page scroll**: reads the rendered chat (works for end-to-end encrypted chats the API cannot see; no exact times, only the date separators shown on screen) |
| Include photo / video / voice links | Off = text only |

Media links are Instagram CDN URLs: they expire after a while, so download
anything you want to keep soon after exporting.

## Record shape (JSON)

```json
{
  "meta": { "title": "...", "thread_id": "...", "participants": ["..."], "exported_at": "...", "method": "api", "message_count": 0 },
  "messages": [
    { "id": "...", "timestamp": "2026-10-29T20:41:00.000Z", "time_label": "", "sender": "maya.l",
      "sender_name": "Maya", "is_me": false, "type": "text", "text": "hi", "link": "",
      "media": [{ "kind": "image", "url": "https://..." }],
      "reactions": [{ "emoji": "...", "sender": "you" }],
      "reply_to": { "id": "...", "sender": "...", "text": "..." } }
  ]
}
```

## Limits and etiquette

- Export only conversations you are part of; the other people in them did not
  sign up for an archive. Instagram's terms restrict automated collection --
  this tool is meant for personal backups of your own chats.
- API mode pauses ~1 s between pages and backs off on HTTP 429. Very long
  chats take minutes; don't hammer it.
- Instagram changes its web app often. If page-scroll mode stops finding
  messages, the selectors in `content.js` (`findChatContext`, `rowsOf`,
  `parseRow`) are the place to look.

## Files

| File | Role |
|------|------|
| `manifest.json` | MV3 manifest (permissions: activeTab, scripting, storage; host: instagram.com) |
| `content.js` | Runs in the Instagram tab: API pager, DOM scroller, job state, download |
| `lib/format.js` | Pure normaliser + JSON/CSV/TXT/HTML writers (shared with the tests) |
| `popup.html/.css/.js` | Toolbar popup; polls the tab for progress |
| `generate-icon.js` | Renders `assets/icon{16,32,48,128}.png` (16 px is hand-drawn on the grid) |
| `build.js` | Copies the explicit file list to `dist/instagram-chat-scraper/` |
| `test/format.test.js` | `npm test` |
| `tools/harness.js` | Electron e2e: fake instagram.com (lazy-loading DM page + virtualised column-reverse page + paged direct_v2 API), runs the real content script in every mode, screenshots the popup |

Run the harness from WSL with any app's Electron:

```bash
../../screen-dimmer/node_modules/electron/dist/electron.exe "$(wslpath -w tools/harness.js)" "$(wslpath -w shots)"
```

It prints PASS/FAIL per check and writes `shots/report.json` + PNGs.
