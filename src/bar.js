// The bar at the top of a page Kiki is working in: what it is doing, and one click to stop it.
// Injected with chrome.scripting.executeScript, so each function must be self-contained (see page.js).
// Design: kiki-pro design/pages/stop-bar.html, version 1 (Gemini).

/**
 * Draw the bar, or bring the one already here up to date.
 * o: { step, target, busy, stopped, mini, dx, words, idleMs }. `step` is a key of words. Not busy for idleMs: it goes away.
 *
 * It sits in a closed shadow root on <html>, so the page's styles don't reach it and `snapshot` never lists it. Texts
 * go in as text and styles through a constructed sheet, so a page's CSP or Trusted Types don't matter.
 */
export function drawBar(o) {
  if (!(document instanceof HTMLDocument) || !document.documentElement) return;
  if (globalThis.__kikiBar) return globalThis.__kikiBar.set(o);

  const css = `
    .bar { --text:#F5F5F7; --muted:#B6B8C2; --faint:#9295A1; --hover:rgba(255,255,255,.10); --wait:#FD890C;
      position:fixed; top:8px; left:50%; transform:translate3d(calc(-50% + var(--dx,0px)),0,0); pointer-events:auto;
      display:inline-flex; align-items:center; gap:12px; box-sizing:border-box; height:40px; max-width:calc(100vw - 24px); padding:0 4px 0 12px;
      border:1px solid rgba(255,255,255,.38); border-radius:999px; background:#20222B; color:var(--text);
      box-shadow:inset 0 1px 0 rgba(255,255,255,.18),0 0 0 1px rgba(0,0,0,.78),0 16px 40px rgba(0,0,0,.78),0 4px 12px rgba(0,0,0,.56);
      font:400 13px/18px -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Helvetica Neue",sans-serif; letter-spacing:normal; text-align:left;
      cursor:grab; user-select:none; -webkit-user-select:none; touch-action:none;
      transition:opacity 320ms cubic-bezier(.2,0,0,1),transform 320ms cubic-bezier(.2,0,0,1); }
    .bar.dragging { transition:none; cursor:grabbing; }
    .bar.gone { opacity:0; pointer-events:none; transform:translate3d(calc(-50% + var(--dx,0px)),-24px,0) scale(.96); transition-duration:160ms; }
    .logo { width:18px; height:18px; display:block; flex:none; }
    .chip { display:inline-flex; align-items:center; gap:8px; font-weight:600; white-space:nowrap; flex:none; }
    .dot { width:6px; height:6px; border-radius:999px; background:var(--wait); flex:none; animation:breathe 2s ease-in-out infinite; }
    @keyframes breathe { 0%,100% { opacity:1 } 50% { opacity:.48 } }
    .sep { width:1px; height:16px; background:rgba(255,255,255,.18); flex:none; }
    .doing { display:inline-flex; align-items:center; gap:8px; min-width:0; max-width:280px; }
    .step { white-space:nowrap; flex:none; }
    .target { font-size:12px; line-height:16px; color:var(--muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; min-width:0; }
    .target:empty { display:none; }
    .controls { display:inline-flex; align-items:center; gap:4px; flex:none; }
    button { appearance:none; box-sizing:border-box; display:inline-flex; align-items:center; justify-content:center; gap:4px; flex:none; margin:0;
      height:32px; border:1px solid transparent; border-radius:999px; font:inherit; cursor:pointer; transition:background 80ms,color 80ms,transform 80ms; }
    button svg { width:15px; height:15px; display:block; flex:none; }
    .toggle { padding:0 12px; background:#FAFAFA; border-color:#FAFAFA; color:#131419; font-weight:600; white-space:nowrap; }
    .toggle:hover { background:#E4E4E8; border-color:#E4E4E8; }
    .toggle:active { transform:scale(.97); }
    .size { width:32px; padding:0; background:transparent; color:var(--muted); }
    .size:hover { background:var(--hover); color:var(--text); }
    .stopped .chip,.stopped .step { color:var(--muted); }
    .stopped .dot { background:var(--faint); animation:none; }
    .stopped .toggle { background:var(--wait); border-color:var(--wait); }
    .stopped .toggle:hover { background:#FF9C30; border-color:#FF9C30; }
    @media (max-width:1440px) {
      .bar { top:4px; height:32px; gap:8px; padding:0 4px 0 8px; font-size:12px; line-height:16px; }
      .logo { width:16px; height:16px; }
      .chip { gap:4px; }
      .target { display:none; }
      button { height:24px; }
      .toggle { padding:0 8px; }
      .size { width:24px; }
    }
    .mini { height:32px; gap:8px; padding:0 4px 0 12px; }
    .mini .sep,.mini .doing { display:none; }
    .mini button { height:24px; font-size:12px; line-height:16px; }
    .mini .toggle { padding:0 8px; }
    .mini .size { width:24px; }
    @media (prefers-reduced-motion:reduce) { .bar,button { transition:none } .dot { animation:none } }
    @media print { .bar { display:none } }`;

  const make = (tag, cls, ...kids) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    el.append(...kids);
    return el;
  };
  const icon = (shapes, viewBox = "0 0 24 24") => {
    const node = (tag, attrs) => {
      const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      return el;
    };
    const svg = node("svg", { viewBox, "aria-hidden": "true" });
    for (const [tag, attrs] of shapes) svg.append(node(tag, attrs));
    return svg;
  };
  const line = (d) => ["path", { d, fill: "none", stroke: "currentColor", "stroke-width": "1.75", "stroke-linecap": "round", "stroke-linejoin": "round" }];
  const tilt = { transform: "rotate(-9 32 32)" };
  const logo = icon([
    ["rect", { ...tilt, x: 7, y: 7, width: 50, height: 50, rx: 13, fill: "#fd890c" }],
    ["rect", { ...tilt, x: 21, y: 21, width: 8, height: 22, rx: 4, fill: "#131419" }],
    ["rect", { ...tilt, x: 35, y: 21, width: 8, height: 22, rx: 4, fill: "#131419" }],
  ], "0 0 64 64");
  logo.setAttribute("class", "logo");
  const ICONS = {
    stop: () => icon([["rect", { x: 6, y: 6, width: 12, height: 12, rx: 2, fill: "currentColor" }]]),
    go: () => icon([["path", { d: "M8 5.5v13l11-6.5-11-6.5z", fill: "currentColor" }]]),
    less: () => icon([line("M5 12h14")]),
    more: () => icon([line("M15 9l4-4m0 0h-4m4 0v4"), line("M9 15l-4 4m0 0h4m-4 0v-4")]),
  };

  const status = make("span"), step = make("span", "step"), target = make("span", "target");
  const toggle = make("button", "toggle"), size = make("button", "size");
  // not reachable with Tab: Kiki presses Tab and Enter too, and must never press its own Stop or Continue
  for (const b of [toggle, size]) (b.type = "button"), (b.tabIndex = -1);
  const bar = make("div", "bar gone", logo, make("span", "chip", make("span", "dot"), status), make("span", "sep"), make("div", "doing", step, target), make("div", "controls", toggle, size));
  bar.setAttribute("role", "region");
  const host = document.createElement("div");
  for (const [k, v] of [["all", "initial"], ["position", "fixed"], ["inset", "0 0 auto 0"], ["z-index", "2147483647"], ["pointer-events", "none"]]) host.style.setProperty(k, v, "important");
  const root = host.attachShadow({ mode: "closed" });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  root.adoptedStyleSheets = [sheet];
  root.append(bar);

  let s = {}, timer, changedAt = 0;

  const alive = () => !!globalThis.chrome?.runtime?.id;
  const remove = () => {
    clearTimeout(timer);
    globalThis.__kikiBar = undefined;
    if (alive()) chrome.storage.onChanged.removeListener(onStored);
    bar.classList.add("gone");
    setTimeout(() => host.remove(), 200);
  };
  const place = () => {
    const room = Math.max(0, (innerWidth - bar.offsetWidth) / 2 - 16);
    bar.style.setProperty("--dx", `${Math.max(-room, Math.min(room, s.dx || 0))}px`);
  };
  const draw = () => {
    const w = s.words;
    bar.classList.toggle("stopped", s.stopped);
    bar.classList.toggle("mini", !!s.mini);
    bar.setAttribute("aria-label", "Kiki");
    bar.title = w.drag;
    status.textContent = s.stopped ? w.stopped : w.running;
    step.textContent = s.stopped ? w.stoppedStep : w[s.step] || "";
    target.textContent = s.stopped ? w.stoppedNote : s.target || "";
    toggle.replaceChildren(s.stopped ? ICONS.go() : ICONS.stop(), s.stopped ? w.go : w.stop);
    size.replaceChildren(s.mini ? ICONS.more() : ICONS.less());
    size.title = s.mini ? w.more : w.less;
    size.setAttribute("aria-label", size.title);
    place();
    // stopped: stays until the user presses Continue. Busy: long enough for any one action, in case nobody says it ended
    clearTimeout(timer);
    if (!s.stopped) timer = setTimeout(remove, s.busy ? 180_000 : s.idleMs);
  };
  const hide = () => (bar.style.visibility = globalThis.__kikiBarAway ? "hidden" : ""); // see barAway
  const set = (o) => {
    if (!!o.stopped !== !!s.stopped) changedAt = Date.now();
    s = { ...s, ...o };
    if (!host.isConnected) document.documentElement.append(host); // a page that rebuilt itself took it off
    draw();
    hide();
    void bar.offsetWidth; // so that coming in is animated
    bar.classList.remove("gone");
  };
  // stopped or continued anywhere (here, the popup, Kiki, another tab): every bar follows
  const onStored = (changes, area) => {
    if (area !== "local" || !changes.stopped) return;
    const stopped = changes.stopped.newValue === true;
    if (stopped !== !!s.stopped) set({ stopped, ...(stopped ? {} : { step: "waiting", target: "", busy: false }) });
  };
  chrome.storage.onChanged.addListener(onStored);
  const keep = () => alive() && chrome.storage.local.set({ bar: { mini: !!s.mini, dx: s.dx || 0 } });

  toggle.addEventListener("click", async (e) => {
    // Stop turns into Continue under the pointer: the second click of a double click must not undo the stop
    if (!e.isTrusted || Date.now() - changedAt < 600) return;
    try {
      // says "stopped" only once it is (onStored)
      await chrome.runtime.sendMessage({ type: "stop", stopped: !s.stopped });
    } catch {
      remove(); // the extension was reloaded or removed: this bar belongs to nobody
    }
  });
  size.addEventListener("click", (e) => {
    if (!e.isTrusted) return;
    s.mini = !s.mini;
    draw();
    keep();
  });

  let grab;
  bar.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest("button")) return;
    grab = { x: e.clientX, dx: parseFloat(bar.style.getPropertyValue("--dx")) || 0 };
    bar.classList.add("dragging");
    bar.setPointerCapture(e.pointerId);
  });
  bar.addEventListener("pointermove", (e) => {
    if (!grab) return;
    s.dx = grab.dx + e.clientX - grab.x;
    place();
  });
  const drop = () => {
    if (!grab) return;
    grab = undefined;
    bar.classList.remove("dragging");
    s.dx = parseFloat(bar.style.getPropertyValue("--dx")) || 0;
    keep();
  };
  bar.addEventListener("pointerup", drop);
  bar.addEventListener("pointercancel", drop);
  bar.addEventListener("dblclick", (e) => {
    if (e.target.closest("button")) return;
    s.dx = 0;
    place();
    keep();
  });
  addEventListener("resize", () => host.isConnected && place());
  // touching the bar must not take the caret out of the box Kiki is typing in, nor count as a click on the page
  bar.addEventListener("mousedown", (e) => e.preventDefault());
  for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick", "contextmenu", "touchstart", "touchend"]) bar.addEventListener(type, (e) => e.stopPropagation());

  globalThis.__kikiBar = {
    bar,
    set,
    hide,
    /** elementFromPoint and the like see what is under the bar. */
    through(on) {
      bar.style.pointerEvents = on ? "none" : "";
    },
  };
  set(o);
}

/**
 * Kiki's bar out of its own way for a moment (counted, so calls may overlap): for a screenshot, or, given a `y`, when
 * that is in the strip along the top where the bar lives. The whole strip, not just where the bar is now: before the
 * press lands it may still be sliding in, get wider, or be drawn for the first time. False when nothing needed doing.
 */
export function barAway(on, y) {
  if (on && y !== null && y > 56) return false;
  globalThis.__kikiBarAway = Math.max(0, (globalThis.__kikiBarAway || 0) + (on ? 1 : -1));
  globalThis.__kikiBar?.hide();
  return true;
}
