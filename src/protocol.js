// Pure helpers shared by the service worker and the tests. No chrome.* here.

export const PROTOCOL_VERSION = 2;
export const DEFAULT_SERVER = "ws://127.0.0.1:4567/ext";
export const HEARTBEAT_MS = 20_000; // Chrome 116+: WebSocket traffic keeps the service worker alive
export const DEBUGGER_IDLE_MS = 30_000; // detach (and drop the "is debugging" bar) after this long without actions
export const GROUP_TITLE = "Kiki";
export const MAX_TABS = 8; // opening a page past this many Kiki tabs closes the ones unused longest (older pages stay until then)
export const KEEP_RECENT_MS = 5 * 60_000; // a tab used this recently is never closed for room: another task may be in the middle of it
export const SHOT_WAIT_MS = 5_000; // a screenshot of a tab Chrome isn't painting (hidden, minimized) gives up after this and shows the tab first
export const MAX_OPENER_DEPTH = 10;

/**
 * Where a tab came from, nearest first: the tab that opened it, the tab that opened that one, and so on.
 * `known` maps tabs Kiki already tracks to their own path, so the chain survives a middle page closing itself
 * (a login popup that opens the next page and closes). Kiki only hands a new tab to the task whose tab is on this path.
 */
export function openerPath(openerTabId, known = {}) {
  if (!Number.isInteger(openerTabId)) return [];
  return [openerTabId, ...(known[openerTabId] || [])].slice(0, MAX_OPENER_DEPTH);
}

/**
 * Actions Kiki may call. Every action except `tabs` and `open` works on one tab Kiki opened, or one a Kiki tab
 * popped up (target=_blank, window.open, a login popup). `tabs` reports each tab's `openerTabId` and `openerPath`
 * and `openers: true`, so Kiki can give a popup to the task whose page opened it and to nobody else.
 */
export const ACTIONS = {
  tabs: { tab: false },
  open: { tab: false, need: ["url"] },
  navigate: { tab: true, need: ["url"] },
  close: { tab: true },
  snapshot: { tab: true },
  describe: { tab: true, at: true },
  find: { tab: true, need: ["text"] },
  click: { tab: true, at: true },
  type: { tab: true, need: ["text"] },
  key: { tab: true, need: ["key"] },
  scroll: { tab: true },
  upload: { tab: true, need: ["ref", "files"] },
  screenshot: { tab: true },
  download: { tab: true },
  eval: { tab: true, need: ["expression"] },
  // Kiki's own (never a member's) and the only ones that still work while the user has Kiki stopped
  "admin.stop": { tab: false, need: ["stopped"] },
  "admin.tabs": { tab: false },
  "admin.screenshot": { tab: true },
};

/** What every other action answers while stopped. Newer Kiki says it in its own words; an older one passes this on as is. */
export const STOPPED =
  "STOPPED_BY_USER: the user stopped Kiki in this browser. This step was not finished. Do not retry it, do not open Chrome or another browser to go on, and do not hand it to someone else; tell the user, and wait until they press Continue (Kiki icon in Chrome, or Kiki itself).";

export const WORKING_MS = DEBUGGER_IDLE_MS; // a tab Kiki used this recently is one it is working in

/**
 * Did closing this tab mean "stop"? Yes when Kiki was working in it and did not close it itself. Not for a page another
 * page popped up (`path` not empty): login popups close themselves, and Chrome doesn't say who closed a tab.
 */
export function closeMeansStop({ byKiki, running, lastUsed, path }, now = Date.now()) {
  if (byKiki || path?.length) return false;
  return running > 0 || now - (lastUsed ?? 0) < WORKING_MS;
}

export const DOWNLOAD_MAX = 40 * 1048576; // one file, in bytes: it goes to Kiki as base64 in one message
export const DOWNLOAD_START_MS = 30_000; // after pressing a download button, wait this long for the page to hand over a file
export const DOWNLOAD_PAGE_MS = 5_000; // a page came up instead of a file: it may still hand one over by itself ("your download will start shortly")
export const DOWNLOAD_BODY_MS = 75_000; // and this much longer for all of it to come in; Kiki gives the call 120 s
export const TOO_BIG = `the file is larger than ${DOWNLOAD_MAX / 1048576} MB, too big to save this way`;

/** Header value by name, from the debugger's [{ name, value }] list. */
export const headerOf = (headers, name) => (headers || []).find((h) => h.name.toLowerCase() === name)?.value || "";

/** Is this answer a file to keep, not a page to show? Error and redirect answers never are. */
export function isFile(status, type, disposition) {
  if (!(status >= 200 && status < 300)) return false;
  return /^\s*attachment/i.test(disposition || "") || !/^\s*(text\/html|application\/xhtml\+xml|$)/i.test(type || "");
}

/** File name: what the site calls it (Content-Disposition), else the end of the address when it looks like a file name, else "". */
export function fileName(url, disposition = "") {
  const plain = (s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const star = /filename\*\s*=\s*(?:utf-8|iso-8859-1)?'[^']*'([^;]+)/i.exec(disposition)?.[1];
  if (star) return plain(star.trim());
  const named = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i.exec(disposition);
  if (named) return plain((named[1]?.replace(/\\(.)/g, "$1") ?? named[2]).trim());
  if (!/^https?:/i.test(url)) return "";
  const last = plain(new URL(url).pathname.split("/").pop());
  return /\.[a-z0-9]{1,8}$/i.test(last) ? last : "";
}

/** Browser names look like "mac-mini-1" or "工作浏览器": letters (any script), digits, - and _. */
export const validName = (s) => typeof s === "string" && /^[\p{L}\p{N}_-]{1,40}$/u.test(s) && !(s in Object.prototype); // same as Kiki: no "constructor", "__proto__"…

/** Parse one message from Kiki. Returns { id, action, params } or throws with a reason Kiki can show. */
export function parseCall(raw) {
  let m;
  try {
    m = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    throw new Error("bad JSON");
  }
  if (!m || m.type !== "call") throw new Error("not a call");
  if (typeof m.id !== "string" && typeof m.id !== "number") throw new Error("missing id");
  const spec = ACTIONS[m.action];
  if (!spec) throw new Error(`unknown action: ${m.action}`);
  const params = m.params && typeof m.params === "object" ? m.params : {};
  if (spec.tab && !Number.isInteger(params.tabId)) throw new Error(`${m.action} needs tabId`);
  // at: a ref from the element list, or x/y = a spot on the latest screenshot (for buttons the list can't see)
  if (spec.at) {
    const hasXY = Number.isFinite(params.x) && Number.isFinite(params.y);
    if (params.ref === undefined && !hasXY) throw new Error(`${m.action} needs ref, or x and y`);
    if (hasXY && (params.x < 0 || params.y < 0)) throw new Error("x and y must be on the screenshot");
  }
  if (m.action === "download" && params.url === undefined && params.ref === undefined && !(Number.isFinite(params.x) && Number.isFinite(params.y))) throw new Error("download needs ref, or x and y, or url");
  for (const k of spec.need || []) {
    if (params[k] === undefined || params[k] === "") throw new Error(`${m.action} needs ${k}`);
  }
  if (params.url !== undefined && !/^https?:\/\//i.test(String(params.url))) throw new Error("url must start with http:// or https://");
  if (params.files !== undefined && (!Array.isArray(params.files) || !params.files.every((f) => typeof f === "string" && f.startsWith("/")))) {
    throw new Error("files must be a list of absolute paths");
  }
  if (params.blobs !== undefined && (!Array.isArray(params.blobs) || !params.blobs.every((b) => b && typeof b.name === "string" && typeof b.data === "string"))) {
    throw new Error("blobs must be a list of { name, type, data (base64) }");
  }
  return { id: m.id, action: m.action, params };
}

/**
 * First message on every connection. Kiki accepts one of:
 * - `key` + `name`: the per-browser key Kiki gave when you approved it; connects straight away.
 * - `token` + `name`: the pairing code from Kiki → Settings → Browsers (same Mac only).
 * - neither: Kiki answers `pending` and lists this browser under "新浏览器想连上" until you approve it,
 *   then sends `welcome` with a `key`. `install` tells repeat requests from the same install apart.
 * `stopped`: the user has Kiki stopped in this browser (see setStopped in background.js).
 */
export const hello = ({ token, name, version, key, install, stopped }) => ({ type: "hello", protocol: PROTOCOL_VERSION, token: token || undefined, name: name || undefined, version, key: key || undefined, install, stopped: stopped || undefined });

/** Random id for this install, sent while waiting for approval. */
export const newInstallId = () => {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
export const ok = (id, result) => ({ type: "result", id, ok: true, result });
export const fail = (id, err) => ({ type: "result", id, ok: false, error: String(err?.message || err) });

/** Reconnect delay: 1s, 2s, 4s … capped at 30s. */
export const backoff = (attempt) => Math.min(30_000, 1000 * 2 ** Math.max(0, attempt));

const KEYS = {
  enter: ["Enter", "Enter", 13, "\r"],
  tab: ["Tab", "Tab", 9],
  escape: ["Escape", "Escape", 27],
  esc: ["Escape", "Escape", 27],
  backspace: ["Backspace", "Backspace", 8],
  delete: ["Delete", "Delete", 46],
  space: [" ", "Space", 32, " "],
  arrowup: ["ArrowUp", "ArrowUp", 38],
  arrowdown: ["ArrowDown", "ArrowDown", 40],
  arrowleft: ["ArrowLeft", "ArrowLeft", 37],
  arrowright: ["ArrowRight", "ArrowRight", 39],
  up: ["ArrowUp", "ArrowUp", 38],
  down: ["ArrowDown", "ArrowDown", 40],
  left: ["ArrowLeft", "ArrowLeft", 37],
  right: ["ArrowRight", "ArrowRight", 39],
  home: ["Home", "Home", 36],
  end: ["End", "End", 35],
  pageup: ["PageUp", "PageUp", 33],
  pagedown: ["PageDown", "PageDown", 34],
};
const MODS = { alt: 1, ctrl: 2, control: 2, cmd: 4, meta: 4, command: 4, shift: 8 };

/**
 * Turn "Enter", "cmd+a", "shift+Tab" into CDP Input.dispatchKeyEvent params (without `type`).
 * Throws on keys we do not know so the model gets a clear error instead of a silent no-op.
 */
export function keyEvent(combo) {
  const parts = String(combo).split("+").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) throw new Error("empty key");
  const keyName = parts.pop();
  let modifiers = 0;
  for (const p of parts) {
    const bit = MODS[p.toLowerCase()];
    if (!bit) throw new Error(`unknown modifier: ${p}`);
    modifiers |= bit;
  }
  const named = KEYS[keyName.toLowerCase()];
  if (named) {
    const [key, code, vk, text] = named;
    return { key, code, windowsVirtualKeyCode: vk, modifiers, ...(text && !(modifiers & ~8) ? { text } : {}) };
  }
  if ([...keyName].length === 1) {
    const ch = keyName;
    const up = ch.toUpperCase();
    const isLetter = /[a-z]/i.test(ch);
    const isDigit = /[0-9]/.test(ch);
    return {
      key: ch,
      code: isLetter ? `Key${up}` : isDigit ? `Digit${ch}` : "",
      windowsVirtualKeyCode: isLetter || isDigit ? up.charCodeAt(0) : 0,
      modifiers,
      // with cmd/ctrl/alt held the key is a shortcut, not text
      ...(modifiers & ~8 ? { commands: shortcutCommands(ch, modifiers) } : { text: ch }),
    };
  }
  throw new Error(`unknown key: ${keyName}`);
}

/** macOS needs editing commands for cmd shortcuts to do anything in CDP (cmd+a alone does not select all). */
function shortcutCommands(ch, modifiers) {
  if (!(modifiers & 4)) return [];
  const c = ch.toLowerCase();
  return { a: ["selectAll"], c: ["copy"], x: ["cut"], v: ["paste"], z: modifiers & 8 ? ["redo"] : ["undo"] }[c] || [];
}

/** Words on buttons that publish something. Kiki checks these before a click; kept here so both sides agree. */
export const PUBLISH_WORDS = ["发布", "发送", "发表", "发帖", "评论", "回复", "转发", "提交", "post", "tweet", "reply", "send", "publish", "share", "submit", "repost"];
export const looksLikePublish = (name) => {
  const s = String(name || "").trim().toLowerCase();
  if (!s || s.length > 20) return false;
  return PUBLISH_WORDS.some((w) => s === w || s.startsWith(w) || s.endsWith(w));
};

// ---------- human-like input ----------
// Pure planners; background.js turns their output into CDP Input events. `rand` is injectable for tests.

/**
 * Pick a point inside the middle 40% of the element's visible part instead of its exact centre.
 * Elements taller or wider than the window are clipped to the viewport (`vw`/`vh`) first, so the point is on screen.
 */
export function clickPoint({ x, y, w = 0, h = 0, vw = Infinity, vh = Infinity }, rand = Math.random) {
  const left = Math.max(x - w / 2, 0);
  const right = Math.min(x + w / 2, vw);
  const top = Math.max(y - h / 2, 0);
  const bottom = Math.min(y + h / 2, vh);
  const cx = right > left ? (left + right) / 2 : x;
  const cy = bottom > top ? (top + bottom) / 2 : y;
  const vw2 = Math.max(0, right - left);
  const vh2 = Math.max(0, bottom - top);
  return { x: cx + (rand() - 0.5) * vw2 * 0.4, y: cy + (rand() - 0.5) * vh2 * 0.4 };
}

/**
 * Points a mouse passes through from `from` to `to`: a gently curved path (quadratic Bézier with a random
 * bend), eased so it speeds up and slows down, ending exactly on `to`. Each point carries the pause before it.
 */
export function mousePath(from, to, rand = Math.random) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 2) return [{ x: to.x, y: to.y, wait: 0 }];
  const steps = Math.max(6, Math.min(25, Math.round(dist / 40)));
  const bend = (rand() - 0.5) * 0.5 * dist; // sideways offset of the control point
  const cx = (from.x + to.x) / 2 - (dy / dist) * bend;
  const cy = (from.y + to.y) / 2 + (dx / dist) * bend;
  const pts = [];
  for (let i = 1; i <= steps; i++) {
    const s = i / steps;
    const t = s < 0.5 ? 2 * s * s : 1 - (-2 * s + 2) ** 2 / 2; // ease in-out
    const u = 1 - t;
    let x = u * u * from.x + 2 * u * t * cx + t * t * to.x;
    let y = u * u * from.y + 2 * u * t * cy + t * t * to.y;
    if (i < steps) {
      x += (rand() - 0.5) * 2;
      y += (rand() - 0.5) * 2;
    } else {
      x = to.x;
      y = to.y;
    }
    pts.push({ x, y, wait: 8 + Math.round(rand() * 10) });
  }
  return pts;
}

// Between Kiki's actions the mouse keeps moving a little in the page, or sites that only load data while the mouse is on
// them (live prices, for one) go quiet while Kiki is thinking.
export const DRIFT_FOR_MS = 60_000; // this long after Kiki's last action in a tab; then it is left alone
// The same move once as a page opens (some load the rest only then), and a moment for the page to react to it
export const FIRST_MOVE_MS = 2_500; // a page that doesn't take it by then: go on without
export const FIRST_MOVE_AFTER_MS = 400;
export const driftWait = (rand = Math.random) => 5_000 + Math.round(rand() * 5_000);

/** Typing has to finish inside Kiki's 60 s per-call timeout; keep well under it. */
export const TYPING_BUDGET_MS = 40_000;

const ASCII_TYPABLE = /^[\x20-\x7e]$/;
/** What one step costs on top of its pauses: the CDP calls for it (two for a key press). */
export const STEP_ROUND_TRIP_MS = 15;

/**
 * Split text into keystrokes with pauses. Printable ASCII is typed key by key; other text (Chinese, emoji…)
 * is committed a few characters at a time like an input method does. A newline is always a step of its own
 * ({ kind: "newline" }), never part of an insert: rich editors (Lexical on 即刻, …) drop an inserted "\n" and
 * lose the caret with it, so background.js decides per box how to break the line (see typeText).
 * Long text gets bigger chunks and shorter pauses so the whole thing fits the budget.
 * Returns [{ kind: "key", ch, wait, hold } | { kind: "insert", text, wait } | { kind: "newline", wait, hold }],
 * `wait` = pause before that step, `hold` = how long the key stays down.
 */
export function typingPlan(text, rand = Math.random) {
  const chars = [...String(text).replace(/\r\n?/g, "\n")];
  // ~90 ms average pause (incl. the odd longer one) + ~30 ms key hold + CDP round trips ≈ 120 ms a step;
  // if that would blow the budget, group characters so the step count fits
  const maxSteps = Math.floor(TYPING_BUDGET_MS / 120);
  // (every newline is its own step, so the rest of the text shares what is left)
  const breaks = chars.filter((c) => c === "\n").length;
  const group = Math.max(1, Math.ceil((chars.length - breaks) / Math.max(1, maxSteps - breaks)));
  const steps = [];
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i];
    const wait = 30 + Math.round(rand() * 90) + (rand() < 0.04 ? 200 + Math.round(rand() * 300) : 0);
    if (ch === "\n") {
      steps.push({ kind: "newline", wait: group > 1 ? Math.min(wait, 60) : wait });
      i += 1;
      continue;
    }
    if (group === 1 && ASCII_TYPABLE.test(ch)) {
      steps.push({ kind: "key", ch, wait });
      i += 1;
      continue;
    }
    // a run of non-key characters (or anything, once text is long): 1-3 characters, times the group size
    const n = group * (1 + Math.floor(rand() * 3));
    let j = i;
    let chunk = "";
    while (j < chars.length && j - i < n && chars[j] !== "\n" && (group > 1 || !ASCII_TYPABLE.test(chars[j]))) chunk += chars[j++];
    steps.push({ kind: "insert", text: chunk, wait: group > 1 ? Math.min(wait, 60) : wait });
    i = j;
  }
  // Lines can't be merged, so text with many short lines still has many steps: then shrink the pauses and key holds
  // (down to none) so pauses + holds + round trips stay inside the budget
  for (const s of steps) if (s.kind !== "insert") s.hold = 15 + Math.round(rand() * 30);
  const paced = steps.reduce((n, s) => n + s.wait + (s.hold ?? 0), 0);
  const room = TYPING_BUDGET_MS - steps.length * STEP_ROUND_TRIP_MS;
  if (paced > room) {
    const f = Math.max(0, room) / paced;
    for (const s of steps) {
      s.wait = Math.floor(s.wait * f);
      if (s.hold !== undefined) s.hold = Math.floor(s.hold * f);
    }
  }
  return steps;
}

/** CDP key params for typing one printable ASCII character (no combo parsing: "+" is a character here). */
export function charKeyEvent(ch) {
  const up = ch.toUpperCase();
  const isLetter = /[a-z]/i.test(ch);
  const isDigit = /[0-9]/.test(ch);
  return {
    key: ch,
    code: ch === " " ? "Space" : isLetter ? `Key${up}` : isDigit ? `Digit${ch}` : "",
    windowsVirtualKeyCode: ch === " " ? 32 : isLetter || isDigit ? up.charCodeAt(0) : 0,
    modifiers: /[A-Z]/.test(ch) ? 8 : 0,
    text: ch,
    unmodifiedText: ch,
  };
}

// ---------- Cloudflare's "verify you are human" ----------

export const CHALLENGE_AUTO_MS = 5_000; // it often passes by itself: leave it alone this long before pressing the box
export const CHALLENGE_AGAIN_MS = 6_000; // after a press, wait this long for the answer
export const CHALLENGE_PRESSES = 2; // then it is the user's turn: pressing on and on only makes Cloudflare stricter
export const CHALLENGE_MS = 25_000; // all of it together
export const CALL_BUDGET_MS = 50_000; // Kiki gives a call 60 s, page load included
export const CHALLENGE_NOTE = "Cloudflare is asking to verify you are human and it did not pass by itself. Ask the user to do it in this tab, then go on. Do not reload the page or press the box again and again.";

/**
 * What to do about a Cloudflare check now: "wait", "press", or how it ended: "passed", "needs_user", or "clicked" (pressed,
 * but the page doesn't let us see whether it went through).
 * `seen`: what is on the page (lookAtChallenge), undefined when nothing is; `gone`: looks in a row that saw nothing (one may
 * just be the page between two loads); `since`: when it was found, or last pressed.
 */
export function challengeStep({ seen, gone = 0, presses, since, now, end }) {
  if (seen?.passed) return "passed";
  if (!seen && gone >= 2) return "passed";
  const waited = now - since >= (presses ? CHALLENGE_AGAIN_MS : CHALLENGE_AUTO_MS);
  const cantTell = presses > 0 && seen?.kind === "widget" && seen.passed === null && !seen.box;
  if (cantTell && waited) return "clicked";
  if (now >= end) return "needs_user";
  if (!seen || !waited) return "wait";
  if (seen.covered) return "needs_user"; // a press would land on what lies over it
  if (!seen.box) return "wait"; // still checking: there is no box to press yet
  return presses < CHALLENGE_PRESSES ? "press" : "needs_user";
}
