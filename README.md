# kiki-chrome

Chrome extension that lets [Kiki](https://getkiki.ai) use your Chrome profiles as browsers it can drive.

Install it in every Chrome profile you want Kiki to use. Each copy connects to Kiki on the same Mac under a name you give it (for example `浏览器1`), so a team member can say "open this in `浏览器1`" and the action runs in that profile, with the logins that are already there. The extension is only a browser tool: which profile holds which account, and how to post on each site, is up to the team member using it.

## Install (developer mode, for now)

1. Download `kiki-chrome-<version>.zip` from [Releases](https://github.com/lkyxuan/kiki-chrome/releases/latest) and unzip it somewhere it can stay (Chrome loads it from there).
2. In each Chrome profile: open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, pick the unzipped folder.
3. That's it: the extension finds Kiki on its own. In Kiki → Settings → Browsers a row "新浏览器想连上" appears; give it a name and click 同意. Kiki hands this browser its own key, so it reconnects by itself from then on.
   - Kiki on another computer (over Tailscale): click the Kiki icon → 高级, paste the address shown in Kiki's Settings → Browsers ("别的电脑填"), then approve in Kiki.
   - Fallback on the same Mac: paste the pairing code from Kiki → Settings → Browsers into 高级 → 配对码.
4. The extension speaks English by default and Chinese when Chrome's language is Chinese (texts in `_locales/`).
5. The icon shows no badge when connected, `…` while connecting or waiting for approval and `!` when it cannot reach Kiki.

## How it works

- The service worker keeps one WebSocket to Kiki (`ws://127.0.0.1:4567/ext` by default), sends `hello` (its key, or the pairing code, or just a random install id when it is new and waits for approval), and pings every 20 s (Chrome 116+ keeps a worker alive while WebSocket traffic flows). If Kiki is not running it retries with backoff; an alarm every 30 s is the backstop.
- Kiki sends `{type:"call", id, action, params}`; the extension answers `{type:"result", id, ok, result|error}`.
- Actions: `tabs`, `open`, `navigate`, `close`, `snapshot`, `describe`, `find`, `click`, `type`, `key`, `scroll`, `upload`, `screenshot`, `download`, `eval`, and Kiki's own `admin.stop`, `admin.tabs`, `admin.screenshot`. See `src/protocol.js`.
- **Only tabs it opened.** The extension keeps a list of the tabs Kiki opened. Actions on any other tab are refused, so your own tabs in that profile are never touched. They are in no tab group: Chrome saves every group on the bookmarks bar and extensions can't delete it there, so up to 0.1.15 a "Kiki" piled up for every batch of pages (right-click one → delete the group to clear them).
- **Pages a Kiki tab pops up are Kiki's too** (a link with `target=_blank`, `window.open`, a login popup window). `tabs` reports each such tab's `openerTabId` and `openerPath` (the tab that opened it, then the tab that opened that one, nearest first; still known after a middle popup closes itself) and `openers: true`. Kiki uses that to give a popup only to the task whose page opened it. Tabs you open yourself from your own tabs stay yours; so does one you open in the Kiki window (Cmd+T, an address with Alt+Enter, a link from another app), even though Chrome names the Kiki tab as its opener: only tabs a page itself opened count (`chrome.webNavigation.onCreatedNavigationTarget`); a link you open from inside a Kiki tab (cmd-click) counts as Kiki's.
- **One Kiki window, never the foreground.** Every `open` is a new tab in one Kiki window, created behind yours, so pages don't pile up as a window each. Several Kiki tasks can work in it at once: before a click, typing, a key, a scroll, an upload or a screenshot, the task's tab is shown inside the Kiki window (switching that window's tab, never focusing the window), so Chrome paints it. Pressing the mouse in a page makes Chrome focus that window; when that pulls the Kiki window over the Chrome window you were in, the extension gives the focus straight back. Pages see themselves as focused (debugger focus emulation), so sites behave as if you were looking at them. A window with any tab of yours is never used. After a browser restart, the pages Chrome brings back are yours to keep or close, and Kiki opens a new window. When Chrome is running with no window at all (all closed, on a Mac), `open` makes the Kiki window itself.
- **Old pages stay until there are too many.** Pages a task left open stay (you can go back to them). Only when an `open` takes Kiki past 8 tabs do the tabs unused longest close, oldest first; a tab used in the last 5 minutes is never closed for room (another task may be mid-way in it).
- Clicks, typing and file uploads go through `chrome.debugger` (real input events, works on sites that ignore synthetic events). While it is attached Chrome shows "Kiki started debugging this browser"; it detaches 30 s after the last action or resting move (next point).
- **The mouse moves a little as a page opens and while Kiki rests.** Some sites load the rest of the page only once the mouse has moved, others (live prices, for one) load data only while it is on the page. So right after `open` and `navigate`, before anything else is done there, the mouse glides a short way, and between two actions it does so again every 5–10 s (random) in each tab Kiki used in the last minute. Only moves: never a click, a scroll or a key, and never your real pointer. It stays off links and buttons, or on the menu Kiki just opened. It breaks off the moment Kiki acts or you press Stop, and leaves a Kiki window alone while you are in it. Chrome's "started debugging" bar therefore stays up to about 1½ minutes after Kiki's last action. A page behind another tab in the Kiki window keeps loading too, but Chrome runs its timers only about once a second.
- **A bar at the top of the page says when Kiki is working in it**, what it is doing, and has **Stop** (then **Continue**). Drag it aside, double-click to center it, or make it small; the next pages keep that. It leaves 30 s after Kiki's last action there. It is one element on `<html>` with a closed shadow root (`src/bar.js`), only in Kiki's tabs. Kiki never sees or presses it: it is left out of `snapshot`, hidden for a `screenshot`, and steps aside when a click or scroll lands under it. Pages Chrome won't let an extension draw on (a PDF, `chrome://`) have no bar; the other ways to stop still work.
- **You can stop it.** Any of these stops Kiki in this browser: **Stop** on that bar, **Stop Kiki** in the extension's popup, 停 in Kiki, **Cancel** on Chrome's "Kiki started debugging this browser" bar, or closing a tab Kiki is working in (used in the last 30 s; a page another page popped up doesn't count, login popups close themselves). What is running breaks off at once, and Kiki does nothing here (no typing, no new tab) until you press **Continue**, even after Chrome restarts. The icon shows `■` meanwhile. The extension tells Kiki with `{type:"state", stopped}` and `stopped` in `hello`; Kiki's own `admin.stop`, `admin.tabs` and `admin.screenshot` still work.
- **`download` hands the file itself to Kiki** (up to 40 MB), never a screenshot and never through your Downloads folder in the usual cases. Point it at a picture or video (`ref`, or `x`/`y`): it returns the exact bytes the page loaded, or the largest version the page offers. Point it at a download button: it presses the button and catches the file, also one the page builds itself (`blob:`). Give it a `url`: it fetches that with your login. `snapshot` lists pictures and videos of 100×100 and up under `images`. For the moment a download button is pressed, the page's own `URL.createObjectURL` and link `click` are wrapped so the file isn't lost, then put back. No extra Chrome permission. Videos streamed in pieces have no single file to save.
- Input behaves like a person, never like a script: the mouse glides along a curved path to a slightly random spot inside the element, presses and releases with a short hold; text is typed key by key with uneven pauses (Chinese and other non-ASCII text is committed a few characters at a time, like an input method; a line break is Shift+Enter in a rich editor such as 即刻's and an inserted newline in a textarea, never a bare Enter that could post). Page-side JavaScript sees only trusted events (`isTrusted: true`). Before every key the extension looks whether the cursor is still in the box: once it left (the page moved it, opened something else), typing stops at once and the error says after how many characters and where the cursor is now, because keys that land outside a box are the page's shortcuts. A click that did not put the cursor into the box types nothing. Long text speeds up so one `type` finishes inside Kiki's 60 s call timeout.
- `snapshot` lists clickable / typeable elements with a number (`ref`) and the page text; later actions use the `ref`. An element something else lies on top of (a box behind a pop-up) has `covered: true`, and the box the cursor is in has `focused: true`, so of two boxes with the same name Kiki takes the one it can really click. Besides real buttons and links it lists things styled as buttons (custom elements, `<div>`s with a pointer cursor) and what sits inside open shadow roots. `find` looks an element up by the words on it ("发布") when the list missed it and gives it a `ref`, so a button you can see in a screenshot can still be clicked. When even that can't see it (a closed web component, a canvas), `click` and `describe` also take `x`/`y`: a spot on the latest `screenshot`, which is taken in CSS pixels (its `width`/`height` come back with it) so the picture and the click share one frame. The numbers live in the extension's isolated world, so they are not written into the page (an upload adds a random attribute only for the instant the debugger needs it).
- `upload` hands the local files to the page through the debugger when the extension's "Allow access to file URLs" switch is on. That switch is off by default (store installs too), so Kiki also sends the files' bytes (`blobs`, base64) and the extension puts them on the file input itself; nobody has to flip the switch.
- **Cloudflare checks ("verify you are human"), on by default.** Turn off "Get past Cloudflare checks" in the popup to leave them alone, per Chrome profile. When a page Kiki opened shows one (the whole-page check, or the box in a form), `open`, `navigate` and `snapshot` first leave it alone for 5 s, since it often passes by itself, then press its box with the same real mouse click as any other, twice at most and 25 s in all. The answer then has `challenge`: `passed`, `needs_user` (with a `note` telling Kiki to ask the user; it isn't tried again on that page), or `clicked` (pressed, but the page doesn't show the outcome). Pressing the box is no guarantee: Cloudflare also judges the address and the browser. Some sites' terms don't allow automation; that is for you to check.
- Kiki, not the extension, decides whether a click or an Enter needs your approval (posting, sending, replying). It calls `describe` first to see what the button says.

## Develop

```sh
npm test        # unit tests (protocol, keys, injected functions)
npm i && npx playwright install chromium   # once
npm run smoke   # loads the extension into Playwright Chromium and runs every action against a test page
LIVE=1 node scripts/smoke-challenge.cjs   # also Cloudflare's real widget with its official test key (needs the internet)
HEADFUL=1 xvfb-run -a npm run smoke   # same in a real window (Linux), also checks Kiki never takes the user's window's focus
```

## Release

Bump `version` in both `manifest.json` and `package.json`, merge, then push a tag with the same version:

```sh
git tag v0.1.3 && git push origin v0.1.3
```

Or open Actions → release → **Run workflow** on `main`: it tags main with the version in `manifest.json`.

The `release` workflow checks the versions match, runs the tests, packs `kiki-chrome-<version>.zip` (`scripts/pack.sh`) and publishes it on Releases. To upgrade, unzip over the old folder and click reload on `chrome://extensions` in each profile.

## License

MIT

## Chrome Web Store

Merging a version bump (manifest.json + package.json) to main runs `release`: it packs the zip, puts it on Releases, and
uploads it to the store item `ljmhepikeflncdaolonniphfcihpcgic` and submits it for review. The listing, screenshots and
privacy answers stay as they are; Google still reviews every version. The store step runs only when these repo secrets are set
(one-time setup by the publisher account):

1. Google Cloud console → enable "Chrome Web Store API" → OAuth consent screen (External; press "Publish app" so it is "In production", otherwise the refresh token dies after 7 days) →
   Credentials → OAuth client ID, type "Web application", with `https://developers.google.com/oauthplayground` as an authorized redirect URI. Save `CWS_CLIENT_ID` and `CWS_CLIENT_SECRET`.
2. Get a refresh token for scope `https://www.googleapis.com/auth/chromewebstore` with that client (signed in as the
   publisher), e.g. with the OAuth Playground (gear → "Use your own OAuth credentials"). Save it as `CWS_REFRESH_TOKEN`.
3. If a store submission failed, or the secrets were added after a version was already on Releases, press "Run workflow" on the `release` action: it skips Releases and submits that version to the store again.
