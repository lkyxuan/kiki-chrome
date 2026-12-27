// Service worker: keeps one WebSocket to Kiki on this Mac and runs the actions Kiki sends,
// only inside tabs this extension opened and the tabs those popped up.
import { ACTIONS, CALL_BUDGET_MS, CHALLENGE_MS, CHALLENGE_NOTE, DEBUGGER_IDLE_MS, DEFAULT_SERVER, DOWNLOAD_BODY_MS, DOWNLOAD_MAX, DOWNLOAD_PAGE_MS, DOWNLOAD_START_MS, DRIFT_FOR_MS, FIRST_MOVE_AFTER_MS, FIRST_MOVE_MS, GROUP_TITLE, HEARTBEAT_MS, KEEP_RECENT_MS, MAX_TABS, SHOT_WAIT_MS, STOPPED, TOO_BIG, WORKING_MS, backoff, challengeStep, charKeyEvent, clickPoint, closeMeansStop, driftWait, fail, fileName, headerOf, hello, isFile, keyEvent, mousePath, ok, newInstallId, openerPath, parseCall, typingPlan, validName } from "./protocol.js";
import { barAway, drawBar } from "./bar.js";
import { challengeBox, cursorCheck, deepQuery, downloadTarget, driftSpot, fetchInPage, findChallenge, findText, heldBlob, holdBlobs, keepBlobs, locate, markRef, pointInfo, putFiles, releaseBlobs, snapshotPage, unmarkRef } from "./page.js";

const VERSION = chrome.runtime.getManifest().version;
let ws = null;
let attempt = 0;
let retryTimer = null;
let beat = null;

// ---------- settings & status ----------

async function settings() {
  const s = await chrome.storage.local.get(["name", "token", "server", "key", "install", "refused"]);
  if (!s.install) {
    s.install = newInstallId();
    await chrome.storage.local.set({ install: s.install });
  }
  return { name: s.name || "", token: s.token || "", server: s.server || DEFAULT_SERVER, key: s.key || "", install: s.install, refused: s.refused || 0 };
}

async function setStatus(state, detail = "") {
  await chrome.storage.session.set({ status: { state, detail, at: Date.now() } });
  showBadge(state);
}

function showBadge(state) {
  const badge = stopped ? "■" : { connected: "", connecting: "…", waiting: "…", error: "!", off: "" }[state] ?? "";
  chrome.action.setBadgeText({ text: badge });
  chrome.action.setBadgeBackgroundColor({ color: state === "error" || stopped ? "#d93025" : "#fd890c" });
}

// ---------- stop / continue ----------

// The user stopped Kiki in this browser: whatever is running breaks off, and nothing starts again (no debugger, no new
// tab) until they press Continue. Kept in storage.local, so closing and reopening Chrome doesn't quietly undo it.
// Five ways to stop: 停止 on the bar in the page, 停止 in the popup, 停 in Kiki, "Cancel" on Chrome's "Kiki started debugging this browser" bar,
// and closing a tab Kiki is working in.
let stopped = false;
const onStop = new Set(); // calls running now: each is told straight away instead of waiting for its next step
const stopLoaded = chrome.storage.local.get("stopped").then((s) => {
  stopped ||= s.stopped === true;
});

async function setStopped(on) {
  await stopLoaded;
  if (stopped === on) return;
  stopped = on;
  if (on) {
    for (const tell of onStop) tell();
    for (const id of [...attached.keys()]) detach(id);
  } else {
    for (const b of bars.values()) Object.assign(b, { step: "waiting", target: "", busy: false });
  }
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "state", stopped: on }));
  await chrome.storage.local.set({ stopped: on });
  showBadge((await chrome.storage.session.get("status")).status?.state);
}

/**
 * Runs one call; the moment the user stops Kiki it answers "stopped", without waiting for a page load or a pause.
 * What it was doing gets `goOn` and asks it before every step that touches the browser: once stopped, that call is
 * over for good, so pressing Continue lets new calls in but never brings back one that already answered "stopped".
 */
async function runCall(action, params) {
  await stopLoaded;
  if (action.startsWith("admin.")) return run(action, params, () => {});
  if (stopped) throw new Error(STOPPED);
  let over = false, tell;
  const goOn = () => {
    if (over) throw new Error(STOPPED);
  };
  const told = new Promise((_, no) => onStop.add((tell = () => ((over = true), no(new Error(STOPPED))))));
  try {
    return await Promise.race([run(action, params, goOn), told]);
  } catch (e) {
    // "Cancel" on Chrome's bar fails the running step, sometimes a moment before Chrome says it was the user (onDetach)
    if (!over && /detached|not attached/i.test(e?.message)) await sleep(200);
    throw over ? new Error(STOPPED) : e; // "Debugger is not attached" and the like: the stop is the reason
  } finally {
    onStop.delete(tell);
  }
}

// ---------- the bar in the page ----------

// Shown at the top of a page while Kiki works in it, gone WORKING_MS after its last action there (see bar.js).
const bars = new Map(); // tabId -> { step, target, busy }
const STEPS = { open: "open", navigate: "open", click: "click", type: "type", key: "key", scroll: "scroll", upload: "upload", download: "download" }; // the rest only look

/** Never awaited by an action: a page that can't take the bar (still blank, a PDF) must not hold Kiki up. */
function showBar(tabId, change) {
  bars.set(tabId, { ...bars.get(tabId), ...change });
  paintBar(tabId).catch(() => {});
}

async function paintBar(tabId) {
  const { bar } = await chrome.storage.local.get("bar"); // how the user left it: small or not, moved aside
  const b = bars.get(tabId);
  if (!b) return;
  const words = Object.fromEntries(["running", "stopped", "stoppedStep", "stoppedNote", "stop", "go", "less", "more", "drag", "open", "click", "type", "key", "scroll", "upload", "download", "check", "look", "waiting"].map((k) => [k, t(`bar_${k}`)]));
  await chrome.scripting.executeScript({ target: { tabId }, func: drawBar, args: [{ ...b, stopped, mini: !!bar?.mini, dx: bar?.dx || 0, words, idleMs: WORKING_MS }], injectImmediately: true });
}

// a new page took the bar with it: put it back while Kiki is still at it
chrome.tabs.onUpdated.addListener((tabId) => {
  if (bars.has(tabId) && (stopped || bars.get(tabId).busy || Date.now() - (lastUsed.get(tabId) || 0) < WORKING_MS)) paintBar(tabId).catch(() => {});
});

/** Runs fn with the bar out of the way: always for a screenshot, else when the spot is where the bar may be. */
async function pastBar(tabId, at, fn) {
  const move = (on) => chrome.scripting.executeScript({ target: { tabId }, func: barAway, args: [on, at?.y ?? null], injectImmediately: true }).then(([r]) => r?.result === true, () => false);
  const moved = await move(true);
  try {
    return await fn();
  } finally {
    if (moved) await move(false);
  }
}

const running = new Map(); // tabId -> calls running in it
const lastUsed = new Map(); // tabId -> when Kiki last did something in it
const closing = new Set(); // tabs Kiki is closing itself

/** Close a tab because Kiki wants to, not the user. */
async function closeTab(tabId) {
  mouseAt.delete(tabId);
  detach(tabId);
  closing.add(tabId);
  try {
    await chrome.tabs.remove(tabId);
  } catch (e) {
    closing.delete(tabId);
    throw e;
  }
}

// ---------- connection ----------

// Texts follow Chrome's language (English by default, Chinese when Chrome is in Chinese): _locales/*/messages.json
const t = (key) => chrome.i18n.getMessage(key);
const CLOSE_REASONS = Object.fromEntries([4001, 4002, 4003, 4004, 4005, 4006, 4007].map((c) => [c, t(`close${c}`)]));
// No pairing code and Kiki still said 4001: that Kiki predates approve-in-Kiki
const OLD_KIKI = t("oldKiki");

// Only one connection attempt at a time: settings are read asynchronously, so two callers
// (popup save fires both the storage listener and the reconnect message) could otherwise both open a socket.
let connecting = null;
function connect() {
  connecting ??= doConnect().finally(() => (connecting = null));
  return connecting;
}

async function doConnect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  clearTimeout(retryTimer);
  const s = await settings();
  if (s.name && !validName(s.name)) {
    await setStatus("off", t("close4002"));
    return;
  }
  // Refused (4005) or removed (4003) in Kiki: don't ask again on every Chrome start or keepalive alarm;
  // clicking 连接 in the popup clears this
  if (s.refused && !s.token && !s.key) {
    await setStatus("off", CLOSE_REASONS[s.refused] || CLOSE_REASONS[4005]);
    return;
  }
  await stopLoaded;
  await setStatus("connecting");
  let sock;
  try {
    sock = new WebSocket(s.server);
  } catch {
    await setStatus("error", t("badServer"));
    return scheduleRetry();
  }
  ws = sock;
  sock.onopen = () => {
    sock.send(JSON.stringify(hello({ token: s.token, name: s.name, version: VERSION, key: s.key, install: s.install, stopped })));
    clearInterval(beat);
    beat = setInterval(() => sock.readyState === WebSocket.OPEN && sock.send('{"type":"ping"}'), HEARTBEAT_MS);
  };
  sock.onmessage = (ev) => onMessage(sock, ev.data);
  sock.onclose = (ev) => {
    clearInterval(beat);
    if (ws === sock) ws = null;
    // Codes Kiki sends when retrying will not help until the user changes something.
    // 4004 must not retry either: two Profiles with the same name would keep kicking each other off.
    if (ev.code === 4005) chrome.storage.local.set({ refused: 4005 });
    if (ev.code === 4003) chrome.storage.local.set({ refused: 4003, key: "" });
    if (ev.code === 4001 && !s.token) return setStatus("error", OLD_KIKI);
    const fatal = CLOSE_REASONS[ev.code];
    if (fatal) return setStatus("error", fatal);
    setStatus("error", t("cantReach"));
    scheduleRetry();
  };
}

function scheduleRetry() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => connect(), backoff(attempt++));
}

// Reconnects run one after another, each waiting for any attempt in flight, so the newest settings win
// and no superseded socket is left alive.
let chain = Promise.resolve();
function reconnect() {
  chain = chain.then(async () => {
    await connecting;
    attempt = 0;
    clearTimeout(retryTimer);
    clearInterval(beat);
    if (ws) {
      const old = ws;
      ws = null;
      old.onclose = null;
      old.onmessage = null;
      old.close();
    }
    await connect();
  });
  return chain;
}

async function onMessage(sock, data) {
  let msg;
  try {
    msg = JSON.parse(data);
  } catch {
    return;
  }
  if (msg.type === "welcome") {
    attempt = 0;
    // Approved in Kiki: keep the key and the name Kiki settled on, so the next start connects straight away
    // (the storage listener ignores name/key, so this does not trigger a reconnect)
    if (msg.key) await chrome.storage.local.set({ key: msg.key, name: msg.name || "", refused: 0 });
    return setStatus("connected", msg.name || "");
  }
  if (msg.type === "pending") {
    attempt = 0;
    return setStatus("waiting", msg.name || "");
  }
  if (msg.type === "pong") return;
  if (msg.type !== "call") return;
  let call;
  try {
    call = parseCall(msg);
  } catch (e) {
    return sock.send(JSON.stringify(fail(msg.id ?? null, e)));
  }
  try {
    const result = await runCall(call.action, call.params);
    sock.send(JSON.stringify(ok(call.id, result)));
  } catch (e) {
    sock.send(JSON.stringify(fail(call.id, e)));
  }
}

// ---------- our tabs: we only touch tabs we opened, and what they popped up ----------

/** Runs the jobs given to it one after another, in the order they were given. */
function queue() {
  let chain = Promise.resolve();
  return (job) => {
    const run = chain.then(job);
    chain = run.catch(() => {});
    return run;
  };
}
// Two tasks opening at once must not overwrite each other's entry in the list below, and a popup that opens the next
// popup at once must see its parent recorded first. So these go one at a time.
const spawnQueue = queue();
const poppedAt = new Map(); // windowId -> when a Kiki tab last popped a tab up into it (see onFocusChanged)

// Kiki tabs by id: tabId -> where it came from (openerPath; [] for a tab open made). Kept for this browser session
// only: tab ids change after a restart, so pages Chrome brings back then are the user's to keep or close.
// No tab group around them: Chrome saves every group by itself and keeps it on the bookmarks bar once its tabs are
// closed (whoever closes them), and no extension can delete it there, so each batch of pages would leave one more
// "Kiki" behind. A popup whose opener closed itself straight away is still recognised (the opener's entry outlives its tab
// until the events before its removal are handled).
async function spawned() {
  await (restoring ??= restoreSpawned());
  return (await chrome.storage.session.get("spawned")).spawned || {};
}

async function saveSpawned(all) {
  await chrome.storage.session.set({ spawned: all });
  await chrome.storage.local.set({ spawned: all });
}

/**
 * Updating or reloading the extension empties storage.session while Kiki's pages stay open: take those still there from
 * the copy on disk. After a browser restart none of the old ids exist (Chrome starts counting at a random number).
 */
let restoring;
async function restoreSpawned() {
  if ((await chrome.storage.session.get("spawned")).spawned) return;
  const { spawned: before = {} } = await chrome.storage.local.get("spawned");
  const open = new Set((await chrome.tabs.query({})).map((t) => String(t.id)));
  await saveSpawned(Object.fromEntries(Object.entries(before).filter(([id]) => open.has(id))));
}

function isOurs(tab, known) {
  return !!tab && String(tab.id) in known;
}

async function ownTab(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!isOurs(tab, await spawned())) throw new Error(`tab ${tabId} is not a Kiki tab; open one with open`);
  return tab;
}

/**
 * Up to 0.1.15 Kiki's tabs sat in an orange "Kiki" group. Take the tabs of such a group over and dissolve it: that also
 * removes its saved copy from the bookmarks bar. Once, and not before Kiki's first call: right after Chrome starts, the
 * groups of the last session may not be back yet.
 */
let leaving;
const leaveOldGroups = () => (leaving ??= dissolveOldGroups().catch(() => (leaving = undefined)));
async function dissolveOldGroups() {
  const { groups, group } = await chrome.storage.local.get(["groups", "group"]);
  if (groups === undefined && group === undefined) return;
  const ids = new Set([...(groups || []), group]);
  // by id whatever it is called now; a restart gives groups new ids, so also by title and color.
  // With no window open at all query throws: no groups then
  const old = (await chrome.tabGroups.query({}).catch(() => [])).filter((g) => ids.has(g.id) || (g.title === GROUP_TITLE && g.color === "orange"));
  for (const g of old) {
    const tabs = await chrome.tabs.query({ groupId: g.id });
    await spawnQueue(async () => {
      const all = await spawned();
      for (const t of tabs) all[t.id] ??= [];
      await saveSpawned(all);
    });
    if (tabs.length) await chrome.tabs.ungroup(tabs.map((t) => t.id));
  }
  await chrome.storage.local.remove(["groups", "group"]);
}

// A Kiki tab popped up a new one (a link with target=_blank, window.open, a login popup): it is a Kiki tab too,
// and `tabs` tells Kiki which tab it came from. Tabs the user opens themselves stay theirs.
// Not from the new tab's openerTabId: Chrome also names the tab beside it there when the user opens one (Cmd+T, an address
// with Alt+Enter, a link from another app while the Kiki window is in front). This event comes only for tabs a page opened.
// Queued as the events arrive, so a parent is always recorded before the child it opened is checked.
chrome.webNavigation.onCreatedNavigationTarget.addListener(({ tabId, sourceTabId }) => {
  spawnQueue(async () => {
    const all = await spawned();
    if (!(String(sourceTabId) in all)) return false;
    // recorded even when it closed itself already: a page it opened first is next in the queue and goes by this entry
    all[tabId] = openerPath(sourceTabId, all);
    await saveSpawned(all);
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab) poppedAt.set(tab.windowId, Date.now());
    return !!tab;
  })
    .then((ours) => ours && touch(tabId))
    .catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  bars.delete(tabId);
  clearTimeout(drifting.get(tabId));
  drifting.delete(tabId);
  // taken now: by the time the queue gets here, the action that lost its tab has ended and is no longer running
  const was = { byKiki: closing.delete(tabId), running: running.get(tabId) || 0, lastUsed: lastUsed.get(tabId) };
  lastUsed.delete(tabId);
  // the tabs it opened keep their whole path, so dropping this one loses nothing
  spawnQueue(async () => {
    const all = await spawned();
    if (closeMeansStop({ ...was, path: all[tabId] })) await setStopped(true);
    if (!(String(tabId) in all)) return;
    delete all[tabId];
    await saveSpawned(all);
  }).catch(() => {});
});

function waitLoaded(tabId, ms = 30_000) {
  return new Promise((resolve) => {
    const done = () => {
      chrome.tabs.onUpdated.removeListener(onUpd);
      clearTimeout(t);
      resolve();
    };
    const onUpd = (id, info) => id === tabId && info.status === "complete" && done();
    const t = setTimeout(done, ms);
    chrome.tabs.onUpdated.addListener(onUpd);
    chrome.tabs.get(tabId).then((tab) => tab.status === "complete" && done(), done);
  });
}

// ---------- debugger (real clicks, typing, uploads, screenshots) ----------

const attached = new Map(); // tabId -> idle timer
const attaching = new Map(); // tabId -> being put on right now: an action may come in while the resting mouse does it

async function cdp(goOn, tabId, method, params = {}) {
  await ready(goOn, tabId);
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

/** The debugger is on this tab, and stays for another while. */
async function ready(goOn, tabId) {
  goOn();
  if (!attached.has(tabId) || attaching.has(tabId)) {
    if (!attaching.has(tabId)) attaching.set(tabId, attach(tabId).finally(() => attaching.delete(tabId)));
    await attaching.get(tabId);
    goOn();
  }
  clearTimeout(attached.get(tabId));
  attached.set(tabId, setTimeout(() => detach(tabId), DEBUGGER_IDLE_MS));
}

async function attach(tabId) {
  await chrome.debugger.attach({ tabId }, "1.3");
  attached.set(tabId, setTimeout(() => detach(tabId), DEBUGGER_IDLE_MS));
  if (stopped) return detach(tabId); // stopped while it was attaching
  // Kiki's windows sit behind the user's: let the page behave as if it had focus (focus events, :focus, hasFocus)
  await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
}

function detach(tabId) {
  clearTimeout(attached.get(tabId));
  attached.delete(tabId);
  chrome.debugger.detach({ tabId }).catch(() => {});
}

chrome.debugger.onDetach.addListener((src, reason) => {
  // "Cancel" on Chrome's bar: the user wants Kiki to stop, so don't attach again with the next key
  if (reason === "canceled_by_user") void setStopped(true);
  clearTimeout(attached.get(src.tabId));
  attached.delete(src.tabId);
});

async function inPage(goOn, tabId, func, ...args) {
  if (func !== unmarkRef) goOn(); // taking our mark off the page again is always fine
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  return res?.result;
}

async function point(goOn, tabId, ref) {
  const p = await inPage(goOn, tabId, locate, ref);
  if (!p || p.error) throw new Error(p?.error || `no element ${ref}`);
  return p;
}

/** A spot on the screenshot (viewport CSS pixels, see screenshot) and what is there. */
async function spot(goOn, tabId, x, y) {
  const p = await inPage(goOn, tabId, pointInfo, Number(x), Number(y));
  if (!p || p.error) throw new Error(p?.error || `nothing at ${x},${y}`);
  if (x > p.vw || y > p.vh) throw new Error(`${x},${y} is outside the window (${p.vw}×${p.vh}); take a new screenshot`);
  return p;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const between = (lo, hi) => lo + Math.round(Math.random() * (hi - lo));

// Where the mouse was left in each tab, so the next move starts from there instead of jumping.
const mouseAt = new Map(); // tabId -> { x, y }

/** Glide the mouse to `to` along a curved path, like a hand would. */
async function moveMouse(goOn, tabId, to, view, path) {
  const from = mouseAt.get(tabId) || { x: between(0, view?.vw || 800), y: between(0, view?.vh || 600) };
  await ready(goOn, tabId);
  for (const pt of path || mousePath(from, to)) {
    if (pt.wait) await sleep(pt.wait);
    goOn();
    // Not waiting for each: a page behind another tab answers only when Chrome next paints it, about once a second,
    // so a glide took ten. They stay in order, and the press that follows is waited for.
    chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y }).catch(() => {});
    mouseAt.set(tabId, { x: pt.x, y: pt.y }); // the resting mouse may be broken off half-way
  }
}

// The mouse moves a little (never a press, a scroll or a key) as soon as a page is open, before anything else is done
// there, and every 5-10 s while Kiki rests between two actions: some sites only load, or go on loading, while the mouse
// moves on the page. Not in a window the user is in; a stop ends it on the spot.
const gliding = new Map(); // tabId -> { windowId, off }, while such a move is under way

async function glide(goOn, tabId) {
  const move = { windowId: (await chrome.tabs.get(tabId)).windowId, off: false };
  const go = () => {
    goOn();
    if (move.off) throw new Error("the user came in");
  };
  gliding.set(tabId, move);
  try {
    // the user is in this window (logging in there, say): their mouse, not ours. Also when they come in from now on
    if ((await chrome.windows.get(move.windowId)).focused) return;
    const spot = await inPage(go, tabId, driftSpot, mouseAt.get(tabId) || null);
    if (!spot) return;
    const paths = spot.to.map((to) => mousePath(spot.from, to));
    const clear = await inPage(go, tabId, driftSpot, spot.from, paths);
    const path = paths[clear?.path];
    if (!path) return;
    go();
    mouseAt.set(tabId, spot.from);
    await pastBar(tabId, path.at(-1), () => moveMouse(go, tabId, path.at(-1), undefined, path));
  } finally {
    if (gliding.get(tabId) === move) gliding.delete(tabId);
  }
}

chrome.windows.onFocusChanged.addListener((windowId) => {
  for (const move of gliding.values()) if (move.windowId === windowId) move.off = true;
});

/** The move on a page that just opened. A page that won't take it (a PDF, an error page, one that hangs) is no reason to fail or wait. */
async function firstMove(goOn, tabId) {
  let late = false;
  const go = () => {
    goOn();
    if (late) throw new Error("took too long");
  };
  const moved = glide(go, tabId).then(() => sleep(FIRST_MOVE_AFTER_MS)).catch(() => {});
  await Promise.race([moved, sleep(FIRST_MOVE_MS)]);
  late = true;
  goOn();
}

// Only in tabs Kiki used in the last DRIFT_FOR_MS, and any action ends it at once.
const drifting = new Map(); // tabId -> timer of the next move
function rest(tabId) {
  clearTimeout(drifting.get(tabId));
  drifting.set(tabId, setTimeout(() => drift(tabId).catch(() => {}), driftWait()));
}

async function drift(tabId) {
  const mine = drifting.get(tabId);
  const over = () => stopped || running.has(tabId) || drifting.get(tabId) !== mine || !(Date.now() - (lastUsed.get(tabId) ?? 0) < DRIFT_FOR_MS);
  const goOn = () => {
    if (over()) throw new Error("no longer resting");
  };
  let here = false;
  try {
    goOn();
    await ownTab(tabId);
    here = true;
    await glide(goOn, tabId);
  } finally {
    // stopped: goes on after the next action, not by itself
    if (here && !over()) rest(tabId);
    else if (drifting.get(tabId) === mine) drifting.delete(tabId);
  }
}

/** Move to a slightly random spot inside the element, pause, press, hold briefly, release. */
async function mouseClick(goOn, tabId, box) {
  const { x, y } = clickPoint(box);
  await pastBar(tabId, { x, y }, async () => {
    await moveMouse(goOn, tabId, { x, y }, box);
    await sleep(between(40, 120));
    await keepFront(tabId, async () => {
      await cdp(goOn, tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
      await sleep(between(50, 130));
      await cdp(goOn, tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
    });
  });
}

/**
 * A pressed mouse button makes Chrome focus the window it lands in, even through the debugger. Kiki's pages sit in
 * their own windows behind the user's, so when that pulled a Kiki window over the Chrome window the user was in,
 * hand the focus straight back. Only when it was this tab's window that took it (never undo the user's own switch).
 */
function keepFront(tabId, fn) {
  // one press at a time across all tasks (a press lasts ~0.1 s): with two overlapping, the second would take
  // the first one's Kiki window as "where the user was" and hand focus back to that instead of the user's window
  return pressQueue(async () => {
    const before = await chrome.windows.getLastFocused().catch(() => null);
    try {
      return await fn();
    } finally {
      if (before?.focused) {
        const [now, tab] = await Promise.all([chrome.windows.getLastFocused().catch(() => null), chrome.tabs.get(tabId).catch(() => null)]);
        if (now?.focused && now.id !== before.id && now.id === tab?.windowId) await chrome.windows.update(before.id, { focused: true }).catch(() => {});
        // the press may also pop up a window (a login popup) that takes the focus a moment later: see onFocusChanged
        lastPress = { at: Date.now(), userWindow: before.id };
      }
    }
  });
}
const pressQueue = queue();
let lastPress = { at: 0, userWindow: undefined };
const POPUP_FOCUS_MS = 3_000;

// Right after a Kiki click, a window a Kiki tab popped up since that click (a login popup) took the focus: give it
// back to where the user was. Only those windows and only for a moment, so the user's own switches stand, even to
// a Kiki window. Queued behind spawn records, so the popup is counted before we look.
chrome.windows.onFocusChanged.addListener((windowId) => {
  const { at, userWindow } = lastPress;
  if (windowId === chrome.windows.WINDOW_ID_NONE || windowId === userWindow || Date.now() - at > POPUP_FOCUS_MS) return;
  spawnQueue(async () => {
    if (!((poppedAt.get(windowId) ?? 0) >= at)) return;
    if ((await chrome.windows.getLastFocused().catch(() => null))?.id !== windowId) return;
    await chrome.windows.update(userWindow, { focused: true });
  }).catch(() => {});
});

/**
 * What the focused box does with a line break: "rich" for an editor (contenteditable: Lexical, Draft, ProseMirror…),
 * "text" for anything else. Looks through open shadow roots; a box in a frame we can't see counts as "text".
 */
function focusedBoxKind() {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el?.isContentEditable ? "rich" : "text";
}

/**
 * Type key by key with human pauses (see typingPlan); non-ASCII is committed in small runs like an IME.
 * Line breaks: an editor gets Shift+Enter, its "new line in this box" key (an inserted "\n" is dropped by Lexical and
 * the caret stays behind, so later text lands mid-post); a textarea gets "\n" inserted. Never a bare Enter, which can
 * submit or post (posting goes through Kiki's approval).
 * Before every key it looks whether the cursor is still in the box (cursorCheck); once it left, not one more key.
 */
async function typeText(goOn, tabId, text) {
  const plan = typingPlan(text);
  const kind = plan.some((s) => s.kind === "newline") ? await inPage(goOn, tabId, focusedBoxKind).catch(() => "text") : "text";
  let typed = 0;
  for (const step of plan) {
    if (step.wait) await sleep(step.wait);
    const at = await inPage(goOn, tabId, cursorCheck, false, null).catch(() => undefined); // a page scripts can't run in: type as before
    if (at && !at.ok) throw new Error(`stopped typing: the cursor left the box after ${typed} of ${text.length} characters${at.now ? ` (now on "${at.now}")` : ""}; nothing was typed after that. Take a new snapshot, then clear the box and type again`);
    typed += step.kind === "insert" ? step.text.length : 1;
    if (step.kind === "newline") {
      if (kind !== "rich") {
        await cdp(goOn, tabId, "Input.insertText", { text: "\n" });
        continue;
      }
      const ev = keyEvent("shift+Enter");
      await cdp(goOn, tabId, "Input.dispatchKeyEvent", { type: "keyDown", ...ev });
      await sleep(step.hold);
      await cdp(goOn, tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...ev, text: undefined });
      continue;
    }
    if (step.kind === "insert") {
      await cdp(goOn, tabId, "Input.insertText", { text: step.text });
      continue;
    }
    const ev = charKeyEvent(step.ch);
    await cdp(goOn, tabId, "Input.dispatchKeyEvent", { type: "keyDown", ...ev });
    await sleep(step.hold); // key held down briefly (counted in typingPlan's budget)
    await cdp(goOn, tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...ev, text: undefined, unmodifiedText: undefined });
  }
}

// ---------- Cloudflare's "verify you are human" ----------

// On unless the user turns it off in the popup. Kiki leaves the check alone first (it often passes by itself), then presses
// its box like any other click, twice at most; after that the user does it.
const gaveUp = new Map(); // tabId -> address where it is the user's turn: don't wait and press there again at every look
chrome.tabs.onRemoved.addListener((tabId) => gaveUp.delete(tabId));

/** What the page shows now: undefined for no check, "busy" when the page can't be looked at (it is loading another one). */
async function lookAtChallenge(goOn, tabId, bringIn = false) {
  goOn();
  const target = { tabId };
  const look = async () => {
    const [main] = await chrome.scripting.executeScript({ target, func: findChallenge, args: [bringIn], injectImmediately: true });
    const seen = main?.result;
    if (!seen?.src || seen.passed) return seen || undefined;
    const boxes = (await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: challengeBox, injectImmediately: true })).map((r) => r.result).filter(Boolean);
    const box = boxes.find((b) => b.src === seen.src) || (boxes.length === 1 ? boxes[0] : undefined);
    if (box) seen.box = { x: seen.x + box.x, y: seen.y + box.y, w: box.w, h: box.h, vw: seen.vw, vh: seen.vh };
    return seen;
  };
  const seen = await Promise.race([look().catch(() => "busy"), sleep(3_000).then(() => "busy")]);
  goOn();
  return seen;
}

/** Gets past a Cloudflare check on this page, if there is one: { challenge } to add to the answer, {} without one. */
async function passChallenge(goOn, tabId, started = Date.now()) {
  if ((await chrome.storage.local.get("passChallenge")).passChallenge === false) return {};
  let seen = await lookAtChallenge(goOn, tabId);
  if (!seen || seen === "busy" || seen.passed) {
    if (seen !== "busy") gaveUp.delete(tabId);
    return {};
  }
  const tab = await chrome.tabs.get(tabId);
  const asked = { challenge: "needs_user", note: CHALLENGE_NOTE };
  if (gaveUp.get(tabId) === tab.url) return asked;
  showBar(tabId, { step: "check", target: "" });
  await show(goOn, tab); // a page that isn't painted doesn't get through
  let since = Date.now(), presses = 0, gone = 0;
  const end = Math.min(since + CHALLENGE_MS, started + CALL_BUDGET_MS);
  for (;;) {
    const loading = seen === "busy" || (!seen && (await chrome.tabs.get(tabId)).status !== "complete");
    gone = seen || loading ? 0 : gone + 1;
    const step = challengeStep({ seen: seen === "busy" ? undefined : seen, gone, presses, since, now: Date.now(), end });
    if (step === "needs_user") {
      gaveUp.set(tabId, (await chrome.tabs.get(tabId)).url);
      return asked;
    }
    if (step !== "wait" && step !== "press") {
      gaveUp.delete(tabId);
      return { challenge: step };
    }
    if (step === "press") {
      // scrolled into the window and looked at once more: it may have passed, moved or been covered meanwhile
      seen = await lookAtChallenge(goOn, tabId, true);
      if (!seen?.box || seen.covered) continue;
      await mouseClick(goOn, tabId, seen.box);
      presses++;
      since = Date.now();
    }
    await sleep(500);
    seen = await lookAtChallenge(goOn, tabId);
  }
}

// ---------- the Kiki window ----------

const winQueue = queue(); // two opens at once must not each find no window and make one

/** The window Kiki's pages go into: the one we made, else another normal window holding only Kiki tabs. */
async function kikiWindow() {
  const known = await spawned();
  // never a window with the user's own tabs in it (one they opened there or dragged in): a new tab shown there
  // would cover what they were looking at. Then pages go to another Kiki window, or a new one.
  const onlyOurs = async (id) => {
    const w = id !== undefined && (await chrome.windows.get(id, { populate: true }).catch(() => null));
    return w?.type === "normal" && w.tabs.every((t) => isOurs(t, known));
  };
  const { kikiWindow: id } = await chrome.storage.session.get("kikiWindow");
  if (await onlyOurs(id)) return id;
  const others = new Set((await chrome.tabs.query({})).filter((t) => isOurs(t, known)).map((t) => t.windowId));
  for (const other of others) {
    if (other !== id && (await onlyOurs(other))) {
      await chrome.storage.session.set({ kikiWindow: other });
      return other;
    }
  }
  return undefined;
}

// actions that need the page painted: in the shared window the tab may sit behind another task's
const SHOWN_FOR = new Set(["click", "type", "key", "scroll", "upload", "screenshot", "download"]);

/** Show a Kiki tab inside the Kiki window (switching that window's tab, never focusing the window). */
async function show(goOn, tab) {
  if (tab.active) return;
  const { kikiWindow: id } = await chrome.storage.session.get("kikiWindow");
  if (tab.windowId !== id) return;
  // a tab of the user's in there (opened there or dragged in) may be the one they are looking at: leave it shown
  const known = await spawned();
  const win = await chrome.windows.get(id, { populate: true }).catch(() => null);
  goOn();
  if (win?.tabs.every((t) => isOurs(t, known))) await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
}

const usedQueue = queue();
/** When each Kiki tab was last used (open or any action on it): the least used go first when there are too many. */
function touch(tabId) {
  lastUsed.set(tabId, Date.now());
  return usedQueue(async () => {
    const { used = {} } = await chrome.storage.session.get("used");
    used[tabId] = Date.now();
    await chrome.storage.session.set({ used });
  });
}

/**
 * Old pages stay open (the user goes back to them); only when opening one takes Kiki past MAX_TABS do the tabs unused
 * longest close, oldest first. One used in the last KEEP_RECENT_MS stays even then: another task may be mid-way in it.
 */
async function makeRoom(goOn, keep) {
  const known = await spawned();
  const ours = (await chrome.tabs.query({})).filter((t) => isOurs(t, known));
  let over = ours.length - MAX_TABS;
  if (over <= 0) return;
  // in the same queue as touch: a task that takes up an old tab again meanwhile is seen before that tab is closed
  await usedQueue(async () => {
    const stale = (used, t) => t.id !== keep && Date.now() - (used[t.id] ?? 0) > KEEP_RECENT_MS;
    let { used = {} } = await chrome.storage.session.get("used");
    const old = ours.filter((t) => stale(used, t)).sort((a, b) => (used[a.id] ?? 0) - (used[b.id] ?? 0));
    for (const t of old) {
      if (over <= 0) break;
      ({ used = {} } = await chrome.storage.session.get("used"));
      if (!stale(used, t)) continue;
      goOn();
      await closeTab(t.id).catch(() => {});
      over--;
    }
  });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  usedQueue(async () => {
    const { used = {} } = await chrome.storage.session.get("used");
    if (!(tabId in used)) return;
    delete used[tabId];
    await chrome.storage.session.set({ used });
  }).catch(() => {});
});

// ---------- actions ----------

async function run(action, p, goOn) {
  await leaveOldGroups();
  if (ACTIONS[action].tab) {
    const tab = await ownTab(p.tabId);
    if (action.startsWith("admin.")) return act(action, p, goOn);
    // only now that the tab is known to be Kiki's: a refused call must not make the user's own tab count as in use
    const id = tab.id;
    running.set(id, (running.get(id) || 0) + 1);
    if (action === "close") bars.delete(id);
    else showBar(id, { step: STEPS[action] || "look", target: "", busy: true });
    try {
      await touch(id);
      if (SHOWN_FOR.has(action)) await show(goOn, tab);
      return await act(action, p, goOn);
    } finally {
      lastUsed.set(id, Date.now()); // a long one was still using it until now
      if (running.get(id) > 1) running.set(id, running.get(id) - 1);
      else running.delete(id);
      if (bars.has(id)) showBar(id, { busy: running.has(id) });
      if (!running.has(id) && action !== "close") rest(id);
    }
  }
  return act(action, p, goOn);
}

async function act(action, p, goOn) {
  switch (action) {
    case "admin.stop":
      await setStopped(p.stopped === true);
      return { stopped };
    case "admin.screenshot": {
      // a look while stopped: no debugger (that would put its bar back), so only the tab its window is showing
      const tab = await chrome.tabs.get(p.tabId);
      const behind = "this tab is behind another one; only the tab shown in its window can be looked at while stopped";
      // the picture is of whatever its window shows: if another tab was shown meanwhile, it may be the user's, so drop it
      let switched = false;
      const onSwitch = (i) => (switched ||= i.windowId === tab.windowId);
      chrome.tabs.onActivated.addListener(onSwitch);
      let url;
      try {
        if (!(await chrome.tabs.get(p.tabId)).active) throw new Error(behind);
        url = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 70 });
        const now = await chrome.tabs.get(p.tabId);
        if (switched || !now.active || now.windowId !== tab.windowId) throw new Error(behind);
      } finally {
        chrome.tabs.onActivated.removeListener(onSwitch);
      }
      return { mime: "image/jpeg", data: url.slice(url.indexOf(",") + 1) };
    }
    case "admin.tabs":
    case "tabs": {
      const known = await spawned();
      const tabs = (await chrome.tabs.query({})).filter((t) => isOurs(t, known));
      // openerTabId / openerPath: which tab popped this one up, nearest first (none for tabs open made)
      const row = (t) => {
        const path = known[t.id]?.length ? known[t.id] : openerPath(t.openerTabId);
        return { tabId: t.id, url: t.url, title: t.title, active: t.active, ...(path.length ? { openerTabId: path[0], openerPath: path } : {}) };
      };
      return { tabs: tabs.map(row), openers: true };
    }
    case "open": {
      // A new tab in the one Kiki window, behind the user's: tasks running side by side share that window instead of
      // piling up a window each, and never take the foreground from the user. The tab is shown in its window, so Chrome
      // paints it for screenshots; a task whose tab another one has covered gets it shown again before acting (show).
      // Starts blank and is recorded before the page loads, so a popup the page opens straight away
      // already finds its opener on our list.
      // the new tab is recorded as ours before the next open looks at the window (else it would count as the user's)
      const tab = await winQueue(async () => {
        const id = await kikiWindow();
        goOn(); // stopped while waiting for another open: no new tab
        let tab;
        if (id !== undefined) {
          // created in the background, then shown: tabs.create with active: true also brings its window to the front
          tab = await chrome.tabs.create({ windowId: id, url: "about:blank", active: false });
          await chrome.tabs.update(tab.id, { active: true });
        } else {
          const win = await chrome.windows.create({ url: "about:blank", focused: false });
          await chrome.storage.session.set({ kikiWindow: win.id });
          tab = win.tabs[0];
        }
        await spawnQueue(async () => {
          const all = await spawned();
          all[tab.id] = [];
          await saveSpawned(all);
        });
        return tab;
      });
      await touch(tab.id);
      await makeRoom(goOn, tab.id);
      goOn();
      const started = Date.now();
      bars.set(tab.id, { step: "open", target: "", busy: true }); // drawn as soon as there is a page (onUpdated)
      try {
        await chrome.tabs.update(tab.id, { url: p.url });
        await sleep(300);
        await waitLoaded(tab.id);
        await firstMove(goOn, tab.id);
        const check = await passChallenge(goOn, tab.id, started);
        const t = await chrome.tabs.get(tab.id);
        return { tabId: t.id, url: t.url, title: t.title, ...check };
      } finally {
        lastUsed.set(tab.id, Date.now());
        if (bars.has(tab.id)) showBar(tab.id, { busy: running.has(tab.id) });
        rest(tab.id);
      }
    }
    case "navigate": {
      goOn();
      const started = Date.now();
      gaveUp.delete(p.tabId);
      await chrome.tabs.update(p.tabId, { url: p.url });
      await sleep(300);
      await waitLoaded(p.tabId);
      await firstMove(goOn, p.tabId);
      const check = await passChallenge(goOn, p.tabId, started);
      const t = await chrome.tabs.get(p.tabId);
      return { url: t.url, title: t.title, ...check };
    }
    case "close":
      goOn();
      await closeTab(p.tabId);
      return { closed: p.tabId };
    case "snapshot": {
      // here too: a form's own check shows up after the page has loaded, and a click can lead to a page with one
      const check = await passChallenge(goOn, p.tabId);
      return { ...(await inPage(goOn, p.tabId, snapshotPage, Number(p.maxText) || 6000)), ...check };
    }
    case "find": {
      // a button the list missed (drawn with a plain <div>, deep in a web component): find it by the words on it
      const r = await inPage(goOn, p.tabId, findText, String(p.text));
      if (!r || r.error) throw new Error(r?.error || `nothing on the page says "${p.text}"`);
      return r;
    }
    case "describe": {
      if (p.ref === undefined) {
        const { name, tag, type } = await spot(goOn, p.tabId, p.x, p.y);
        return { x: p.x, y: p.y, name, tag, type };
      }
      const { name, tag, type } = await point(goOn, p.tabId, p.ref);
      return { ref: p.ref, name, tag, type };
    }
    case "click": {
      if (p.ref === undefined) {
        // a button seen on the screenshot but missing from the list (canvas, closed web component): press right there
        const at = await spot(goOn, p.tabId, p.x, p.y);
        await mouseClick(goOn, p.tabId, { x: Number(p.x), y: Number(p.y), w: 4, h: 4, vw: at.vw, vh: at.vh });
        return { clicked: [p.x, p.y], name: at.name };
      }
      const box = await point(goOn, p.tabId, p.ref);
      showBar(p.tabId, { target: box.name });
      await mouseClick(goOn, p.tabId, box);
      return { clicked: p.ref, name: box.name };
    }
    case "type": {
      if (p.ref !== undefined) {
        const box = await point(goOn, p.tabId, p.ref);
        showBar(p.tabId, { target: box.name });
        await inPage(goOn, p.tabId, cursorCheck, "before", null).catch(() => undefined);
        await mouseClick(goOn, p.tabId, box);
        await sleep(between(150, 400));
      }
      const at = await inPage(goOn, p.tabId, cursorCheck, true, p.ref ?? null).catch(() => undefined);
      if (at && !at.ok) throw new Error(`typed nothing: clicked box ${p.ref} but the cursor did not go in${at.now ? ` (it is on "${at.now}")` : ""}; something may cover it, take a new snapshot`);
      if (p.clear) {
        await cdp(goOn, p.tabId, "Input.dispatchKeyEvent", { type: "keyDown", ...keyEvent("cmd+a") });
        await cdp(goOn, p.tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...keyEvent("cmd+a") });
        await cdp(goOn, p.tabId, "Input.dispatchKeyEvent", { type: "keyDown", ...keyEvent("Backspace") });
        await cdp(goOn, p.tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...keyEvent("Backspace") });
      }
      await typeText(goOn, p.tabId, String(p.text));
      return { typed: String(p.text).length };
    }
    case "key": {
      const ev = keyEvent(p.key);
      await cdp(goOn, p.tabId, "Input.dispatchKeyEvent", { type: ev.text ? "keyDown" : "rawKeyDown", ...ev });
      await cdp(goOn, p.tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...ev, text: undefined, commands: undefined });
      return { pressed: p.key };
    }
    case "scroll": {
      let to = mouseAt.get(p.tabId) || { x: between(300, 500), y: between(250, 350) };
      if (p.ref !== undefined) to = clickPoint(await point(goOn, p.tabId, p.ref));
      const { x, y } = to;
      const dy = Number(p.deltaY ?? (p.direction === "up" ? -600 : 600));
      await pastBar(p.tabId, to, async () => {
        await moveMouse(goOn, p.tabId, to);
        await cdp(goOn, p.tabId, "Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY: dy });
      });
      return { scrolled: dy };
    }
    case "upload": {
      // Chrome only lets the debugger hand over local files when "Allow access to file URLs" is on for this
      // extension (off by default for store installs). Without it, use the bytes Kiki sent along.
      const fileAccess = await chrome.extension.isAllowedFileSchemeAccess();
      if (!fileAccess) {
        if (!Array.isArray(p.blobs) || p.blobs.length !== p.files.length) throw new Error("NO_FILE_ACCESS: this Kiki is too old to send files without the extension's \"Allow access to file URLs\" switch; update Kiki, or turn that switch on in chrome://extensions → Kiki → Details");
        const r = await inPage(goOn, p.tabId, putFiles, p.ref, p.blobs);
        if (!r || r.error) throw new Error(r?.error || "upload failed");
        return { uploaded: r.count };
      }
      // the element gets a random one-off attribute only for the moment the debugger needs to find it
      const attr = `data-k${crypto.randomUUID().slice(0, 8)}`;
      const marked = await inPage(goOn, p.tabId, markRef, p.ref, attr);
      if (!marked || marked.error) throw new Error(marked?.error || `no element ${p.ref}; take a new snapshot`);
      try {
        const { result } = await cdp(goOn, p.tabId, "Runtime.evaluate", { expression: deepQuery(attr) });
        if (!result?.objectId) throw new Error(`no element ${p.ref}; take a new snapshot`);
        await cdp(goOn, p.tabId, "DOM.setFileInputFiles", { objectId: result.objectId, files: p.files });
      } finally {
        await inPage(goOn, p.tabId, unmarkRef, attr).catch(() => {});
      }
      return { uploaded: p.files.length };
    }
    case "screenshot":
      return pastBar(p.tabId, undefined, () => screenshot(goOn, p));
    case "download":
      return download(goOn, p);
    case "eval": {
      const r = await cdp(goOn, p.tabId, "Runtime.evaluate", { expression: String(p.expression), returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return { value: r.result?.value };
    }
  }
  throw new Error(`unknown action: ${action}`);
}

async function screenshot(goOn, p) {
  // in CSS pixels (not the screen's 2x), so a spot on this picture is the x/y click and describe take
  const { cssVisualViewport: v } = await cdp(goOn, p.tabId, "Page.getLayoutMetrics");
  const dpr = (await inPage(goOn, p.tabId, () => window.devicePixelRatio)) || 1;
  const width = Math.round(v.clientWidth), height = Math.round(v.clientHeight);
  const shoot = () => cdp(goOn, p.tabId, "Page.captureScreenshot", { format: "jpeg", quality: 70, clip: { x: v.pageX, y: v.pageY, width, height, scale: 1 / dpr } });
  // taken where it is, without bringing it forward; only a tab Chrome isn't painting (a popup's opener left
  // behind it, a minimized window) gets shown in its own window first, never by focusing that window
  let data = await Promise.race([shoot().then((r) => r.data), sleep(SHOT_WAIT_MS).then(() => undefined)]);
  if (data === undefined) {
    goOn();
    await chrome.tabs.update(p.tabId, { active: true });
    const win = await chrome.windows.get((await chrome.tabs.get(p.tabId)).windowId);
    if (win.state === "minimized") await chrome.windows.update(win.id, { state: "normal", focused: false });
    ({ data } = await shoot());
  }
  return { mime: "image/jpeg", data, width, height };
}

// ---------- download: the file itself, handed to Kiki (never through Chrome's Downloads folder) ----------

const base64 = (bytes) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

const TOO_SLOW = "the file is coming in too slowly, gave up";

async function download(goOn, p) {
  const until = Date.now() + DOWNLOAD_START_MS + DOWNLOAD_BODY_MS; // Kiki stops waiting soon after
  const done = async (f, name = "") => {
    if (f.tooBig) throw new Error(TOO_BIG);
    const tab = await chrome.tabs.get(p.tabId);
    return { url: tab.url, from: f.from, name: name || f.name || fileName(f.from, f.disposition), mime: (f.type || "").split(";")[0].trim().toLowerCase(), size: f.size, data: f.data };
  };
  if (p.url !== undefined) return done(await fetchFile(goOn, p.tabId, p.url, until));
  const at = await inPage(goOn, p.tabId, downloadTarget, p.ref ?? null, p.x ?? null, p.y ?? null);
  if (!at || at.error) throw new Error(at?.error || "nothing to download there");
  if (at.press) return done(await pressForFile(goOn, p, until));
  let why;
  for (const url of at.urls) {
    try {
      return await done(await fetchFile(goOn, p.tabId, url, until, true), at.name);
    } catch (e) {
      goOn();
      why = e;
    }
  }
  if (at.video && /^blob:/.test(at.urls[0])) throw new Error("this video is streamed in pieces, there is no single file to save");
  throw why;
}

/** The bytes at an address, with the user's login. `shown`: the page already loaded it, so take exactly what it got. */
async function fetchFile(goOn, tabId, url, until, shown = false) {
  if (shown && !/^data:/i.test(url)) {
    try {
      await cdp(goOn, tabId, "Page.enable");
      const { frameTree } = await cdp(goOn, tabId, "Page.getResourceTree");
      const got = await cdp(goOn, tabId, "Page.getResourceContent", { frameId: frameTree.frame.id, url });
      const type = frameTree.resources.find((r) => r.url === url)?.mimeType || "";
      // Chrome hands an SVG over as text
      const content = got.base64Encoded || !got.content ? got.content : base64(new TextEncoder().encode(got.content));
      const size = Math.floor((content.length * 3) / 4) - (content.endsWith("==") ? 2 : content.endsWith("=") ? 1 : 0);
      if (content && size > DOWNLOAD_MAX) return { tooBig: true };
      if (content) return { type, from: url, size, data: content };
    } catch {
      goOn(); // not kept in memory (a video, a larger version the page didn't load): fetch it
    }
  }
  let why = "";
  const left = () => Math.max(1, until - Date.now()); // a server that goes quiet midway must not hold this tab's queue
  if (/^https?:/i.test(url)) {
    // from the extension: works across sites, with the user's cookies
    const stop = new AbortController();
    const late = setTimeout(() => stop.abort(new Error(TOO_SLOW)), left());
    try {
      const r = await fetch(url, { credentials: "include", signal: stop.signal });
      const type = r.headers.get("content-type") || "", disposition = r.headers.get("content-disposition") || "";
      if (isFile(r.status, type, disposition)) {
        const parts = [];
        let size = 0;
        for (const reader = r.body.getReader(); ; ) {
          const { done, value } = await reader.read();
          goOn();
          if (done) break;
          size += value.length;
          if (size > DOWNLOAD_MAX) return { tooBig: true };
          parts.push(value);
        }
        return { type, disposition, from: r.url, size, data: base64(new Uint8Array(await new Blob(parts).arrayBuffer())) };
      }
      why = r.ok ? "the address answers with a web page, not a file (it may need a login or a button pressed)" : `the site answered ${r.status}`;
    } catch (e) {
      goOn();
      why = String(e?.message || e);
    } finally {
      clearTimeout(late);
      stop.abort();
    }
    if (Date.now() >= until) throw new Error(TOO_SLOW);
  }
  // as the page would ask for it (sites that check where the request comes from), and blob: addresses only the page can read
  const tab = await chrome.tabs.get(tabId);
  if (!/^https?:/i.test(url) || new URL(url).origin === new URL(tab.url).origin) {
    const f = await inPage(goOn, tabId, fetchInPage, url, DOWNLOAD_MAX, left());
    if (f?.tooBig || (f?.data !== undefined && (!/^https?:/i.test(url) || isFile(f.status, f.type || "application/octet-stream", f.disposition)))) return f;
    why ||= f?.error || "the page could not read it";
  }
  throw new Error(`could not download it: ${why}`);
}

// One at a time per tab, cleaning up included: two would take each other's file and leave the page's functions wrapped.
const pressing = new Map(); // tabId -> queue
chrome.tabs.onRemoved.addListener((tabId) => pressing.delete(tabId));
function pressForFile(goOn, p, until) {
  if (!pressing.has(p.tabId)) pressing.set(p.tabId, queue());
  return pressing.get(p.tabId)(() => pressAndCatch(goOn, p, until));
}

/** Give a page that was kept in the hidden frame the tab it was meant to have, next to the one it came from. */
async function showPage(goOn, from, url) {
  goOn();
  const { windowId } = await chrome.tabs.get(from);
  const tab = await chrome.tabs.create({ windowId, url: "about:blank", active: false });
  await spawnQueue(async () => {
    const all = await spawned();
    all[tab.id] = openerPath(from, all);
    await saveSpawned(all);
  });
  await touch(tab.id);
  await chrome.tabs.update(tab.id, { url, active: true });
  await waitLoaded(tab.id);
  return tab.id;
}

/** Press a download button like a person would and catch the file the page hands over, before Chrome saves it anywhere. */
async function pressAndCatch(goOn, p, until) {
  const { tabId } = p;
  const key = `k${crypto.randomUUID().slice(0, 8)}`;
  const target = { tabId };
  const raw = (method, params) => chrome.debugger.sendCommand(target, method, params); // also to clean up after a stop
  const inMain = (func, ...args) => chrome.scripting.executeScript({ target, world: "MAIN", func, args }).then(([r]) => r?.result);
  let got, failed, taking = false, started, popped, page;
  const catchFile = async (e) => {
    const go = () => raw("Fetch.continueRequest", { requestId: e.requestId }).catch(() => {});
    const type = headerOf(e.responseHeaders, "content-type"), disposition = headerOf(e.responseHeaders, "content-disposition");
    if (taking || e.responseErrorReason || !isFile(e.responseStatusCode, type, disposition)) {
      // a page where the new tab would have been (holdBlobs' frame): options to pick, something to confirm
      const { frameTree } = await raw("Page.getFrameTree").catch(() => ({}));
      const framed = (t) => t?.childFrames?.some((c) => (c.frame.id === e.frameId && c.frame.name === key) || framed(c));
      if (!taking && !e.responseErrorReason && !(e.responseStatusCode >= 300 && e.responseStatusCode < 400) && framed(frameTree)) page = { url: e.request.url, get: e.request.method === "GET", at: Date.now() };
      return go();
    }
    taking = true;
    try {
      if (Number(headerOf(e.responseHeaders, "content-length")) > DOWNLOAD_MAX) return (got = { tooBig: true });
      const { stream } = await raw("Fetch.takeResponseBodyAsStream", { requestId: e.requestId });
      const parts = [];
      let size = 0;
      for (;;) {
        const { data, base64Encoded, eof } = await raw("IO.read", { handle: stream, size: 1048576 });
        const part = base64Encoded ? Uint8Array.from(atob(data), (c) => c.charCodeAt(0)) : new TextEncoder().encode(data);
        size += part.length;
        if (size > DOWNLOAD_MAX) return (got = { tooBig: true });
        parts.push(part);
        if (eof) break;
      }
      await raw("IO.close", { handle: stream }).catch(() => {});
      got = { type, disposition, from: e.request.url, size, data: base64(new Uint8Array(await new Blob(parts).arrayBuffer())) };
    } catch (err) {
      failed = err;
    } finally {
      // "Aborted" leaves the page as it is
      await raw("Fetch.failRequest", { requestId: e.requestId, errorReason: "Aborted" }).catch(() => {});
    }
  };
  const onEvent = (src, method, e) => {
    if (src.tabId !== tabId) return;
    if (method === "Fetch.requestPaused") void catchFile(e);
    else if (method === "Page.downloadWillBegin") started ??= e.url;
  };
  const onPopped = (e) => {
    if (e.sourceTabId === tabId) popped ??= { tabId: e.tabId, url: e.url };
  };
  // often opened blank first, and sent to the file a moment later
  const onGoing = (e) => {
    if (popped && e.tabId === popped.tabId && e.frameId === 0) popped.url = e.url;
  };
  chrome.debugger.onEvent.addListener(onEvent);
  chrome.webNavigation.onCreatedNavigationTarget.addListener(onPopped);
  chrome.webNavigation.onBeforeNavigate.addListener(onGoing);
  try {
    await cdp(goOn, tabId, "Page.enable");
    await cdp(goOn, tabId, "Fetch.enable", { patterns: [{ requestStage: "Response", resourceType: "Document" }] });
    await inPage(goOn, tabId, keepBlobs, key);
    await inMain(holdBlobs, key);
    await act("click", p, goOn);
    for (const end = Date.now() + DOWNLOAD_START_MS; !got; await sleep(200)) {
      await ready(goOn, tabId);
      if (failed) throw failed;
      if (taking) {
        if (Date.now() > until) throw new Error(TOO_SLOW);
        continue;
      }
      let held = await inMain(heldBlob, key, /^blob:/.test(started || "") ? started : null, DOWNLOAD_MAX).catch(() => undefined);
      // not one the page made while we listened, or its CSP forbids reading it: ours to read
      if (held?.error) held = { ...(await inPage(goOn, tabId, heldBlob, key, held.url, DOWNLOAD_MAX)), name: held.name };
      if (held?.error) throw new Error(held.error);
      if (held) return held;
      if (/^https?:/.test(popped?.url || "")) {
        // a new tab holdBlobs could not keep in the page (opened blank first, another site): out of reach of what we listen to, ask for the same address
        const f = await fetchFile(goOn, tabId, popped.url, until);
        await closeTab(popped.tabId).catch(() => {}); // the empty tab the file leaves behind; Chrome often closed it already
        return f;
      }
      if (started && /^https?:/.test(started)) return await fetchFile(goOn, tabId, started, until);
      if (page && Date.now() > page.at + DOWNLOAD_PAGE_MS) {
        if (!page.get) throw new Error("pressed it, but the site answered the form with a web page, not a file");
        const next = await showPage(goOn, tabId, page.url);
        throw new Error(`pressed it, and it opened another page first (tab ${next}): go on there`);
      }
      if (Date.now() > end) throw new Error("pressed it, but the page handed over no file; look at the page: it may have opened a menu or another page first");
    }
    return got;
  } finally {
    chrome.debugger.onEvent.removeListener(onEvent);
    chrome.webNavigation.onCreatedNavigationTarget.removeListener(onPopped);
    chrome.webNavigation.onBeforeNavigate.removeListener(onGoing);
    // a page that hangs must not hold up the next download for good
    await Promise.race([Promise.allSettled([raw("Fetch.disable"), inMain(releaseBlobs, key), chrome.scripting.executeScript({ target, func: releaseBlobs, args: [key] })]), sleep(3_000)]);
  }
}

// ---------- lifecycle ----------

chrome.runtime.onStartup.addListener(() => connect());
chrome.runtime.onInstalled.addListener(() => connect());
chrome.storage.onChanged.addListener((changes, area) => {
  // name changes come from the popup (which also sends "reconnect") or from Kiki's welcome: neither needs this
  if (area === "local" && (changes.token || changes.server)) reconnect();
});
// backstop: if the worker was stopped, the alarm wakes it and we reconnect
chrome.alarms.create("kiki-keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => a.name === "kiki-keepalive" && connect());
chrome.runtime.onMessage.addListener((m, _s, reply) => {
  if (m?.type === "reconnect") {
    reconnect();
    reply({ ok: true });
  }
  if (m?.type === "stop") {
    setStopped(m.stopped === true).then(() => reply({ ok: true }));
    return true;
  }
});
connect();
