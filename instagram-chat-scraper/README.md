# Instagram Chat Scraper

Sign in to Instagram inside the app, pick a DM conversation and a date range,
press **Start**: the conversation is saved as a readable `.txt` file, plus an
`_analysis.txt` report, and the Analysis tab shows who writes most, reply
times, when you talk, streaks, top words and emoji.

Everything stays on your machine. The app talks only to instagram.com, with
your own session, at the pace Instagram's own web client uses.

## Run

```powershell
cd instagram-chat-scraper
npm install
npx electron .          # or double-click instagram-chat-scraper.cmd
npm run build           # dist\InstagramChatScraper Setup *.exe
```

## Use

1. **Sign in** in the Instagram tab (right). The session lives in this app's
   own browser profile (`persist:instagram`), so you do it once. **Sign out**
   (top right, click twice) forgets it.
2. **Conversation**: your most recent chats are listed (filterable). For an
   older chat, open it in the Instagram tab and press **Use chat open in tab**.
   **Hide list** collapses the step to just the chat you picked (the other
   people leave the screen, the steps below get the room); click the picked
   chat or **Show N chats** to bring the list back. Remembered.
3. **Date range**: presets (7 / 30 / 90 days, 1 year, All) or any From / To.
   Both days are inclusive, local time.
4. **Save to**: the folder (default `Documents\Instagram Chat Scraper`), the
   file name it will get, the method, media links on/off, analysis on/off.
5. **Start**. Progress shows pages read, messages in range, how far back it
   is and the time left. Cancel any time; nothing is written until the end.

Files are never overwritten: the same chat and range again becomes `_1`,
`_2`, ... The Analysis tab keeps a list of every export; from there you can
open the `.txt`, open the report, show the folder, or also save the same
export as **JSON**, **CSV** (Excel-safe, UTF-8) or a self-contained **HTML**
chat page.

## The Instagram pane

While a chat is open, Instagram's own left side (its icon rail and chat list)
is hidden so the conversation gets the whole pane. **Show chat list** in the
pane's toolbar brings it back, **Hide chat list** hides it again; the choice is
remembered. On Instagram's Messages page (no chat open) the list always shows,
so a chat can be picked there. Instagram's class names are generated, so the
app finds that left side by layout (tall columns left of the open chat's
message box) and closes the space Instagram reserves for the rail.

## Output

```
Instagram conversation : maya.l
Participants           : maya.l (Maya Lindqvist), me.myself (you)
Date range             : 2026-11-15 .. 2026-11-30   (times are local, UTC+06:00)
Messages               : 412
Exported               : 2026-12-14 15:02 via Instagram's own data (GraphQL)
==============================================================================

--- Saturday, 15 November 2026 --------------------------------------------
[09:14] maya.l: good morning!
[09:15] me.myself: hey
        | reply to maya.l: good morning!
        reactions: <3 maya.l
[09:20] maya.l: [shared from some.creator]
        caption: the post's caption
        link: https://www.instagram.com/reel/.../
        [preview] https://scontent...
```

`_analysis.txt` has: overview, participants (messages, share, words, media,
links, reactions, questions, laughs), conversation dynamics (conversations,
who starts and ends them, median / p90 reply time, messages per turn,
longest run, streaks, longest silence), activity by hour / weekday / day,
busiest days, top words, emoji, reactions, media and the longest message per
person. Definitions: a new conversation starts after 6 h of silence; a reply
time is counted only inside a conversation; shared posts are not anyone's
words, so their captions never count as text.

## How it reads Instagram (and why)

Instagram's web client no longer has the old `direct_v2` REST API: since
late 2026 those endpoints answer 404 even from Instagram's own page. DMs are
read through GraphQL instead (`PolarisDirectInboxQuery`,
`IGDThreadDetailQuery`, then `IGDMessageListOffMsysQuery` for older pages).

The app never invents a request. A DevTools observer on the Instagram tab
records the page's own GraphQL requests (tokens, `doc_id`, variables), and
the app replays them from inside the page with only the thread id and cursor
changed, ~1 s apart. When Instagram deploys new `doc_id`s the app learns them
from the page; if the older-messages query has not been seen yet it scrolls
the open chat once so the page shows it.

| Method | What it does |
|--------|--------------|
| Auto | Instagram data, falling back to page text |
| Instagram data | GraphQL replay: exact timestamps, usernames, replies, reactions, shares, media links |
| Page text | Scrolls the open chat and reads what is drawn. For end-to-end encrypted chats, which never pass through GraphQL. Times come from the date separators only |

Media links are Instagram CDN URLs and expire; download anything you want to
keep soon after exporting.

## Security and privacy

- The Instagram `<webview>` is sandboxed with no preload and no Node; main
  pins its partition, its URL and its navigation (Instagram, plus Facebook for
  sign-in), denies every permission except clipboard write and fullscreen,
  and opens other links in your browser.
- The scraper code runs in an **isolated JS world** of the Instagram page
  (like a browser extension's content script): same origin and cookies, none
  of the page's JavaScript.
- The UI never names a file path: exports go to the folder picked in a native
  dialog; open / show / export act on run ids.
- One instance only (a persistent profile cannot be shared between two
  copies).
- Exported chats and the run cache contain other people's messages. In dev,
  `runs/`, `history.json` and `settings.json` sit next to the app and are
  gitignored -- keep them out of `pack.js` bundles (`-ignore "runs/, history.json"`).
  Packaged, they live in `%APPDATA%\InstagramChatScraper`.

Export only conversations you are part of. Instagram's terms restrict
automated collection; this tool is for personal backups of your own chats.

## Verify

```bash
npm test                                     # 115 checks: records, analysis, GraphQL paging
ELECTRON_RUN_AS_NODE=1 WSLENV=ELECTRON_RUN_AS_NODE \
  node_modules/electron/dist/electron.exe "$(wslpath -w tools/harness.js)" --tag x --port 9601
```

`tools/harness.js` launches a private copy of the app (temp profile, no
network) against a fake Instagram served through DevTools request
interception (`tools/fake-ig.js` GraphQL, `tools/fake-pages.js` pages) and
drives the real UI end to end: signed out, sign-in detection, inbox, scrape,
files, exports, find, both list toggles, group chat, encrypted-chat fallback,
API-only error, cancel, never-overwrite, small window, 150 % scale, sign out. It must print
ALL PASS; screenshots land in `shots/<tag>/`.

Diagnosing a live session (app started with `--remote-debugging-port=9555`):
`tools/probe.js` (state + screenshot), `tools/diag-api.js`,
`tools/diag-net.js`, `tools/diag-gql.js`, `tools/diag-scroll.js`,
`tools/diag-types.js` -- endpoints and response SHAPES only, never content.

## Files

| File | Role |
|------|------|
| `main.js` | Window, webview hardening, DevTools observer, scrape job, file writing, history |
| `preload.js` | The renderer's only bridge (validated again in main) |
| `index.html` / `renderer.js` | UI: picker, range, progress, dashboard (SVG charts + table twins), transcript |
| `theme.json` / `theme-bootstrap.js` | Every colour, font and cursor |
| `lib/gql.js` | Template book, GraphQL replay, inbox/thread readers, message normaliser, paging |
| `lib/agent.js` | Runs in the Instagram page's isolated world: page info, same-origin POST, page-text reader |
| `lib/records.js` | Record shape, date ranges, TXT / JSON / CSV / HTML writers |
| `lib/analyze.js` | The analysis + the `_analysis.txt` report |
| `generate-icon.js` | Icon, logos and cursors (regenerated on every dev launch) |
