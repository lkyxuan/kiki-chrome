// Real-browser check of the resting mouse: between Kiki's actions it moves a little every 5-10 s, so a page that only
// loads data while the mouse is on it goes on doing so. Run: npm run smoke (HEADFUL=1 under xvfb-run also checks focus)
const { chromium } = require("playwright");
const { WebSocketServer } = require("ws");
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const EXT = path.resolve(__dirname, "..");

// "prices": asks for new data every 0.2 s, but only while the mouse is on the page, moved in the last 12 s, and the page is shown
const PAGE = `<!doctype html><title>Prices</title><style>body{height:3000px;margin:0;padding:80px 20px} #menu{display:none;position:absolute;padding:40px;background:#eee} .wrap{display:inline-block} .wrap:hover #menu.open{display:block}</style>
<div class=wrap><button id=b onclick="menu.classList.add('open')" style="width:120px;height:40px">菜单</button><div id=menu><a href="/?item">菜单项</a></div></div><p id=n>0</p>
<script>
window.seen={moves:0,other:[],trusted:true,data:0};let on=false,at=0;
document.documentElement.addEventListener("mouseenter",()=>on=true);
document.documentElement.addEventListener("mouseleave",()=>on=false);
addEventListener("mousemove",()=>{setTimeout(()=>{const b=document.createElement("button");b.textContent="鼠标动过才有";document.body.append(b)},100)},{once:true});
addEventListener("mousemove",e=>{seen.moves++;seen.trusted&&=e.isTrusted;on=true;at=Date.now();seen.last=[e.clientX,e.clientY]},true);
for(const t of ["mousedown","mouseup","click","contextmenu","wheel","scroll","keydown","keyup"])addEventListener(t,()=>seen.other.push(t),true);
setInterval(async()=>{if(on&&Date.now()-at<12000&&document.visibilityState==="visible"&&document.hasFocus()){await fetch("/data");n.textContent=++seen.data}},200);
</script>`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const web = http.createServer((q, r) => { r.setHeader("content-type", "text/html; charset=utf-8"); r.end(q.url === "/data" ? "1" : PAGE); }).listen(0);
  const wss = new WebSocketServer({ port: 0, path: "/ext" });
  const at = `127.0.0.1:${web.address().port}`, kiki = `ws://127.0.0.1:${wss.address().port}/ext`;
  let sock, nextId = 1; const pending = new Map();
  const connected = new Promise((res) => wss.on("connection", (s) => s.on("message", (d) => {
    const m = JSON.parse(d);
    if (m.type === "hello") { sock = s; s.send(JSON.stringify({ type: "welcome", name: "test" })); res(); }
    if (m.type === "result") { pending.get(m.id)(m); pending.delete(m.id); }
  })));
  const call = (action, params = {}) => new Promise((res) => { const id = nextId++; pending.set(id, res); sock.send(JSON.stringify({ type: "call", id, action, params })); });
  const check = (what, good, more) => { console.log(`${what}:`, good ? "OK" : "FAIL", more === undefined ? "" : JSON.stringify(more)); if (!good) process.exitCode = 1; };

  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), "kc-")), { headless: !process.env.HEADFUL, channel: "chromium", args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, "--lang=zh-CN"] });
  let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent("serviceworker");
  await sw.evaluate((server) => chrome.storage.local.set({ name: "浏览器1", token: "abc", server }), kiki);
  await Promise.race([connected, new Promise((_, j) => setTimeout(() => j(new Error("no connect")), 10000))]);
  // read straight from the page: a call through Kiki would count as an action
  const see = async (q) => { const p = ctx.pages().find((p) => p.url().endsWith(q)); return p.evaluate(() => ({ ...seen, menu: getComputedStyle(menu).display, y: scrollY })); };
  const until = async (fn, ms = 14_000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await fn()) return true; return false; };

  // the user's own page, in their own window
  const mine = await ctx.newPage(); await mine.goto(`http://${at}/?mine`); await mine.bringToFront();
  const frontWin = () => sw.evaluate(async () => (await chrome.windows.getLastFocused()).id);
  const before = await frontWin();
  await sleep(1_000);
  const mine0 = (await see("?mine")).moves; // under xvfb the screen's own pointer lies on it

  // only opened and read; the second page lies over the first one in the Kiki window
  const a = (await call("open", { url: `http://${at}/?a` })).result.tabId;
  const lazy = (await call("snapshot", { tabId: a })).result.elements.some((e) => e.name === "鼠标动过才有");
  check("moved as soon as the page is open, so what waits for the mouse is there at the first look", lazy && !(await see("?a")).other.length, await see("?a"));
  await call("navigate", { tabId: a, url: `http://${at}/?a` });
  const lazy2 = (await call("snapshot", { tabId: a })).result.elements.some((e) => e.name === "鼠标动过才有");
  check("the same after going to another address", lazy2 && !(await see("?a")).other.length);
  const b = (await call("open", { url: `http://${at}/?b` })).result.tabId;
  await call("snapshot", { tabId: a });
  await until(async () => (await see("?a")).data > 0 && (await see("?b")).data > 0);
  const [a1, b1] = [await see("?a"), await see("?b")];
  check("the resting mouse keeps a page's data coming", b1.data > 0 && b1.trusted, b1);
  check("also in a page behind another one", a1.data > 0 && a1.trusted, a1);
  await sleep(11_000);
  const [a2, b2] = [await see("?a"), await see("?b")];
  // (Chrome runs the timers of the page behind only about once a second)
  check("it goes on", a2.data > a1.data + 3 && b2.data > b1.data + 20 && a2.moves > a1.moves && b2.moves > b1.moves, { a: a2, b: b2 });
  check("nothing but moves", ![...a2.other, ...b2.other].length && !a2.y && !b2.y, [a2.other, b2.other]);
  check("the user's own page gets none", (await see("?mine")).moves === mine0);
  if (process.env.HEADFUL) check("the user's window stays in front", (await frontWin()) === before);

  // a menu Kiki just opened stays open under the resting mouse
  const els = (await call("snapshot", { tabId: b })).result.elements;
  await call("click", { tabId: b, ref: els.find((e) => e.name === "菜单").ref });
  // headless Chromium calls every pressed window focused, as if the user were in it; the real thing is checked with HEADFUL=1
  if (!process.env.HEADFUL) await sw.evaluate(() => { const get = chrome.windows.get; chrome.windows.get = async (...a) => ({ ...(await get.apply(chrome.windows, a)), focused: false }); });
  const m1 = await see("?b");
  await until(async () => (await see("?b")).moves > m1.moves);
  await sleep(1_000);
  const m2 = await see("?b");
  // under xvfb the screen's own pointer lies on the page too and may take the hover for a moment before the first move
  check("a menu Kiki opened stays open", (process.env.HEADFUL || m1.menu === "block") && m2.menu === "block" && m2.moves > m1.moves, { m1, m2 });

  // the user is in the Kiki window: hands off
  if (process.env.HEADFUL) {
    const win = await sw.evaluate(async (id) => (await chrome.tabs.get(id)).windowId, b);
    await sw.evaluate(async (id) => chrome.windows.update(id, { focused: true }), win);
    await sleep(1_000);
    const u1 = await see("?b");
    await sleep(11_000);
    check("no moves while the user is in the Kiki window", (await see("?b")).moves === u1.moves);
    await sw.evaluate(async (id) => chrome.windows.update(id, { focused: true }), before);
    check("and on again once they left it", await until(async () => (await see("?b")).moves > u1.moves));
    // they come in just as a move begins (looking up the window is made to do it): it is called off
    await sleep(1_000); // the move just seen has ended
    const both = async () => (await see("?a")).moves + (await see("?b")).moves; // whichever of the two is next
    const moves = await both();
    await sw.evaluate((id) => { const get = chrome.windows.get; chrome.windows.get = async (w, ...a) => { const r = await get.call(chrome.windows, w, ...a); if (w !== id) return r; chrome.windows.get = get; await chrome.windows.update(id, { focused: true }); await new Promise((r) => setTimeout(r, 300)); globalThis.cameIn = true; return r; }; }, win);
    const met = await until(() => sw.evaluate(() => globalThis.cameIn === true));
    await sleep(1_000);
    check("called off when the user comes in half-way", met && (await both()) <= moves + 1, { moves, now: await both() });
    await sw.evaluate(async (id) => chrome.windows.update(id, { focused: true }), before);
  }

  // stopped: no more moves
  await call("admin.stop", { stopped: true });
  await sleep(300);
  const s1 = await see("?b");
  await sleep(11_000);
  check("stopped: the mouse rests too", (await see("?b")).moves === s1.moves);
  await call("admin.stop", { stopped: false });

  // a minute after Kiki's last action it leaves the page alone (the worker's clock is moved on)
  await call("snapshot", { tabId: b });
  const c1 = await see("?b");
  await until(async () => (await see("?b")).moves > c1.moves);
  await sleep(1_000);
  await sw.evaluate(() => { const now = Date.now; Date.now = () => now() + 60_000; });
  const c2 = await see("?b");
  await sleep(11_000);
  check("left alone a minute after the last action", c2.moves > c1.moves && (await see("?b")).moves === c2.moves);

  await ctx.close(); wss.close(); web.close(); process.exit(process.exitCode || 0);
})().catch((e) => { console.error("FAIL", e); process.exit(1); });
