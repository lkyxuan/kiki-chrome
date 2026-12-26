// Real-browser check: loads the extension into Playwright Chromium, plays Kiki over a local WebSocket
// and runs every action against a test page. Run: npm run smoke
const { chromium } = require("playwright");
const { WebSocketServer } = require("ws");
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");
const EXT = path.resolve(__dirname, "..");

const PAGE = `<!doctype html><title>Test page</title>
<input id=t placeholder="写点什么"><button onclick="document.getElementById('out').textContent='got:'+document.getElementById('t').value">发布</button>
<div contenteditable=true aria-label="正文"></div><textarea aria-label="多行"></textarea>
<input type=file id=f style="display:none" onchange="document.getElementById('out2').textContent='file:'+this.files[0].name">
<p id=out></p><p id=out2></p>
<a href="/?child" target=_blank>新页面</a><button onclick="window.open('/?popup','login','width=420,height=420')">登录弹窗</button>
<script>window.seen={keys:0,moves:0,trusted:true};
addEventListener("keydown",e=>{seen.keys++;seen.trusted&&=e.isTrusted},true);
addEventListener("mousemove",e=>{seen.moves++;seen.trusted&&=e.isTrusted},true);
addEventListener("click",e=>{seen.trusted&&=e.isTrusted},true);</script>`;

(async () => {
  const web = http.createServer((q, r) => { r.setHeader("content-type", "text/html; charset=utf-8"); r.end(PAGE); }).listen(8711);
  const wss = new WebSocketServer({ port: 8712, path: "/ext" });
  let sock, nextId = 1; const pending = new Map(); let helloMsg; const states = [];
  const connected = new Promise((res) => wss.on("connection", (s) => {
    s.on("message", (d) => {
      const m = JSON.parse(d);
      if (m.type === "hello" && m.token === "bad") return s.close(4001, "pairing code refused");
      if (m.type === "hello") { helloMsg = m; sock = s; s.send(JSON.stringify({ type: "welcome", name: "test" })); res(); }
      if (m.type === "state") states.push(m.stopped);
      if (m.type === "result") { pending.get(m.id)(m); pending.delete(m.id); }
    });
  }));
  const call = (action, params = {}) => new Promise((res) => { const id = nextId++; pending.set(id, res); sock.send(JSON.stringify({ type: "call", id, action, params })); });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kc-"));
  const ctx = await chromium.launchPersistentContext(dir, { headless: !process.env.HEADFUL, channel: "chromium", args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, `--lang=zh-CN`] });
  let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent("serviceworker");
  await sw.evaluate(() => chrome.storage.local.set({ name: "浏览器1", token: "abc", server: "ws://127.0.0.1:8712/ext" }));
  await Promise.race([connected, new Promise((_, j) => setTimeout(() => j(new Error("no connect")), 10000))]);
  console.log("hello:", JSON.stringify(helloMsg));
  const status = await sw.evaluate(() => chrome.storage.session.get("status"));
  console.log("status:", JSON.stringify(status));

  // "Kiki" groups left by 0.1.15 (one whose id changed in a restart, one the user renamed): their pages stay Kiki's, the groups go; the user's own groups stay
  const left = await sw.evaluate(async () => {
    const make = async (title, color) => {
      const { id } = await chrome.tabs.create({ url: "http://127.0.0.1:8711/?left", active: false });
      await chrome.tabGroups.update(await chrome.tabs.group({ tabIds: [id] }), { title, color });
      return id;
    };
    const renamed = await make("发帖", "red");
    await chrome.storage.local.set({ groups: [123456, (await chrome.tabs.get(renamed)).groupId] });
    return { old: [renamed, await make("Kiki", "orange")], theirs: [await make("工作", "orange"), await make("Kiki", "blue")] };
  });
  const adopted = (await call("tabs")).result.tabs.map((t) => t.tabId);
  const grouped = (ids) => sw.evaluate(async (ids) => (await Promise.all(ids.map((id) => chrome.tabs.get(id)))).map((t) => t.groupId !== -1), ids);
  const leftOver = await sw.evaluate(() => chrome.storage.local.get(["groups", "group"]));
  const leftOk0 = JSON.stringify(adopted) === JSON.stringify(left.old) && !(await grouped(left.old)).includes(true) && (await grouped(left.theirs)).every(Boolean) && !Object.keys(leftOver).length;
  console.log("an old Kiki group is dissolved, the user's groups stay:", leftOk0 ? "OK" : "FAIL", JSON.stringify({ left, adopted, leftOver }));
  if (!leftOk0) process.exitCode = 1;
  await sw.evaluate((ids) => chrome.tabs.remove(ids), left.theirs);
  // an update of the extension restarts its worker and empties storage.session, with the pages still open: they are still Kiki's.
  // (played by hand: Playwright loses an extension that really reloads)
  const page0 = await ctx.newPage();
  await page0.goto(`chrome-extension://${sw.url().split("/")[2]}/popup.html`);
  const cdp0 = await ctx.newCDPSession(page0);
  await cdp0.send("ServiceWorker.enable");
  const sock0 = sock;
  await cdp0.send("ServiceWorker.stopAllWorkers");
  await page0.evaluate(() => chrome.storage.session.clear());
  await page0.evaluate(() => chrome.runtime.sendMessage({ type: "reconnect" }));
  // the worker connects as it starts and again for "reconnect", which may cut the first one off, even before its hello: wait for the one that stays
  for (let s, since = 0, t = Date.now(); !(s && s !== sock0 && s === sock && s.readyState === 1 && Date.now() - since > 300); await new Promise((r) => setTimeout(r, 50))) {
    if (s !== sock) [s, since] = [sock, Date.now()];
    if (Date.now() - t > 10000) throw new Error("no reconnect after the worker stopped");
  }
  [sw] = ctx.serviceWorkers();
  await page0.close();
  const stay = (await call("tabs")).result.tabs.map((t) => t.tabId);
  const updateOk = JSON.stringify(stay) === JSON.stringify(left.old);
  console.log("pages stay Kiki's across an extension update:", updateOk ? "OK" : "FAIL", JSON.stringify({ old: left.old, stay }));
  if (!updateOk) process.exitCode = 1;
  for (const id of left.old) await call("close", { tabId: id });

  // the user's own window and tab: open and screenshot must leave them in front
  const mine = await ctx.newPage(); await mine.goto("http://127.0.0.1:8711/?mine"); await mine.bringToFront();
  const front = () => sw.evaluate(async () => { const w = await chrome.windows.getLastFocused({ populate: true }); return { win: w.id, tab: w.tabs.find((t) => t.active).url }; });
  const front0 = await front();
  const opened = await call("open", { url: "http://127.0.0.1:8711/" }); console.log("open:", JSON.stringify(opened));
  const tabId = opened.result.tabId;
  const opened2 = await call("open", { url: "http://127.0.0.1:8711/?second" });
  const wins = await sw.evaluate(async (ids) => Promise.all(ids.map(async (id) => (await chrome.tabs.get(id)).windowId)), [tabId, opened2.result.tabId]);
  const oneWindow = wins[0] === wins[1] && !wins.includes(front0.win);
  console.log("opens share one Kiki window, not the user's:", oneWindow ? "OK" : "FAIL", JSON.stringify({ wins, user: front0.win }));
  if (!oneWindow) process.exitCode = 1;
  const snap = await call("snapshot", { tabId }); console.log("snapshot:", JSON.stringify(snap.result.elements));
  const box = snap.result.elements.find((e) => e.name === "写点什么").ref;
  const btn = snap.result.elements.find((e) => e.name === "发布").ref;
  const file = snap.result.elements.find((e) => e.role === "file").ref;
  const ce = snap.result.elements.find((e) => e.name === "正文").ref;
  console.log("describe:", JSON.stringify(await call("describe", { tabId, ref: btn })));
  console.log("type:", JSON.stringify(await call("type", { tabId, ref: box, text: "你好 Kiki" })));
  console.log("type ce:", JSON.stringify(await call("type", { tabId, ref: ce, text: "正文内容" })));
  // line breaks: an editor gets Shift+Enter (no bare Enter that could post), a textarea gets "\n"; nothing lost around them
  const ta = snap.result.elements.find((e) => e.name === "多行").ref;
  await call("type", { tabId, ref: ce, text: "\n\n第二段，接着想。\nok" });
  await call("type", { tabId, ref: ta, text: "第一行\n\n第三行 b" });
  const lines = (await call("eval", { tabId, expression: "JSON.stringify([document.querySelector('[contenteditable]').innerText, document.querySelector('textarea').value])" })).result.value;
  const [ceText, taText] = JSON.parse(lines);
  const linesOk = ceText.replace(/\n+$/, "") === "正文内容\n\n第二段，接着想。\nok" && taText === "第一行\n\n第三行 b";
  console.log("line breaks:", lines, linesOk ? "OK" : "FAIL");
  if (!linesOk) process.exitCode = 1;
  // the page takes the cursor away half-way: typing stops at once, no later key becomes a page shortcut
  await call("eval", { tabId, expression: "(()=>{const t=document.querySelector('textarea');t.addEventListener('input',()=>{if(t.value.length===5){t.blur();window.keysAtBlur=seen.keys}})})()" });
  const cut = await call("type", { tabId, ref: ta, text: "abcdefghijklmnopqrstuvwxyz", clear: true });
  const after = (await call("eval", { tabId, expression: "JSON.stringify([document.querySelector('textarea').value, seen.keys-window.keysAtBlur])" })).result.value;
  const cutOk = !cut.ok && /after 5 of 26/.test(cut.error) && after === '["abcde",0]';
  console.log("cursor taken away while typing:", cutOk ? "OK" : "FAIL", JSON.stringify({ cut, after }));
  if (!cutOk) process.exitCode = 1;
  console.log("click:", JSON.stringify(await call("click", { tabId, ref: btn })));
  const img = path.join(dir, "pic.png"); fs.writeFileSync(img, "x");
  console.log("upload:", JSON.stringify(await call("upload", { tabId, ref: file, files: [img] })));
  console.log("key:", JSON.stringify(await call("key", { tabId, key: "cmd+a" })));
  console.log("eval:", JSON.stringify(await call("eval", { tabId, expression: "document.getElementById('out').textContent + ' | ' + document.getElementById('out2').textContent + ' | ' + document.querySelector('[contenteditable]').innerText" })));
  // human-like input: real key presses and a gliding mouse, all trusted, and nothing written into the page
  const human = await call("eval", { tabId, expression: "JSON.stringify({...seen, marked: [...document.querySelectorAll('*')].filter(e => [...e.attributes].some(a => a.name.startsWith('data-k'))).length})" });
  const h = JSON.parse(human.result.value);
  const humanOk = h.trusted && h.keys >= 4 && h.moves >= 6 && h.marked === 0;
  console.log("human input:", JSON.stringify(h), humanOk ? "OK" : "FAIL");
  if (!humanOk) process.exitCode = 1;
  const shot = await call("screenshot", { tabId }); console.log("screenshot bytes:", shot.ok && shot.result.data.length);
  const shot2 = await call("screenshot", { tabId: opened2.result.tabId });
  const front1 = await front();
  // headless Chromium has no real window focus: this check needs HEADFUL=1 (on Linux: xvfb-run -a)
  const stayed = shot.ok && shot2.ok && (!process.env.HEADFUL || JSON.stringify(front1) === JSON.stringify(front0));
  console.log("user's window stays in front:", stayed ? (process.env.HEADFUL ? "OK" : "OK (screenshots; focus checked only with HEADFUL=1)") : "FAIL", JSON.stringify({ before: front0, after: front1 }));
  if (!stayed) process.exitCode = 1;
  // a Kiki page pops up a new tab and a login popup: both are Kiki's, and tabs says which tab opened them
  const els = (await call("snapshot", { tabId })).result.elements;
  await call("click", { tabId, ref: els.find((e) => e.name === "新页面").ref });
  await call("click", { tabId, ref: els.find((e) => e.name === "登录弹窗").ref });
  await new Promise((r) => setTimeout(r, 1500));
  const front2 = await front();
  const popFront = !process.env.HEADFUL || JSON.stringify(front2) === JSON.stringify(front0);
  console.log("popups opened by a click stay behind:", popFront ? "OK" : "FAIL", JSON.stringify(front2));
  if (!popFront) process.exitCode = 1;
  const listed = (await call("tabs")).result;
  console.log("tabs:", JSON.stringify(listed));
  const child = listed.tabs.find((t) => t.url.endsWith("?child"));
  const popup = listed.tabs.find((t) => t.url.endsWith("?popup"));
  const openersOk = listed.openers === true && child?.openerTabId === tabId && popup?.openerTabId === tabId && JSON.stringify(popup?.openerPath) === JSON.stringify([tabId]) && !listed.tabs.some((t) => t.url.endsWith("?mine"));
  console.log("popups reported with their opener:", openersOk ? "OK" : "FAIL");
  if (!openersOk) process.exitCode = 1;
  // a popup that opens the next page and closes itself at once (a login hand-over): the page it leaves behind is still Kiki's
  // (looking a tab up is made slow, so the popup is always gone by then)
  await sw.evaluate(() => { globalThis.realGet = chrome.tabs.get; chrome.tabs.get = async (id) => { await new Promise((r) => setTimeout(r, 200)); return realGet.call(chrome.tabs, id); }; });
  await call("eval", { tabId, expression: "(()=>{const w=open('about:blank');w.open('/?handed-over');w.close()})()" });
  let handed;
  for (let i = 0; i < 40 && !handed; i++) { await new Promise((r) => setTimeout(r, 50)); handed = (await call("tabs")).result.tabs.find((t) => t.url.endsWith("?handed-over")); }
  await sw.evaluate(() => { chrome.tabs.get = realGet; });
  const handedOk = handed?.openerPath.length === 2 && handed.openerPath[1] === tabId;
  console.log("a page opened by a popup that closed itself is Kiki's:", handedOk ? "OK" : "FAIL", JSON.stringify(handed));
  if (!handedOk) process.exitCode = 1;
  if (handed) await call("close", { tabId: handed.tabId });
  // Chrome saves every tab group on the bookmarks bar for good, and no extension can delete it there: Kiki makes none
  const inGroups = await grouped(listed.tabs.map((t) => t.tabId));
  const noGroups = inGroups.length >= 4 && !inGroups.includes(true);
  console.log("Kiki's tabs are in no tab group:", noGroups ? "OK" : "FAIL", JSON.stringify(inGroups));
  if (!noGroups) process.exitCode = 1;
  // two tasks opening at the same moment: both tabs stay Kiki's, in the one Kiki window
  const both = await Promise.all([call("open", { url: "http://127.0.0.1:8711/?t1" }), call("open", { url: "http://127.0.0.1:8711/?t2" })]);
  const listed2 = (await call("tabs")).result.tabs.map((t) => t.tabId);
  const bothOk = both.every((r) => r.ok && listed2.includes(r.result.tabId));
  console.log("opens at the same time both kept:", bothOk ? "OK" : "FAIL", JSON.stringify({ opened: both.map((r) => r.result?.tabId), listed: listed2 }));
  if (!bothOk) process.exitCode = 1;
  const sameWin = await sw.evaluate(async (ids) => new Set(await Promise.all(ids.map(async (id) => (await chrome.tabs.get(id)).windowId))).size, both.map((r) => r.result?.tabId).concat(tabId));
  console.log("same-moment opens land in the same window:", sameWin === 1 ? "OK" : "FAIL");
  if (sameWin !== 1) process.exitCode = 1;
  // a task whose tab another task covered: clicking still works (the tab is shown again inside the Kiki window)
  const covered = await call("screenshot", { tabId });
  const shownBack = await sw.evaluate(async (id) => (await chrome.tabs.get(id)).active, tabId);
  console.log("covered tab shown again in the Kiki window:", covered.ok && shownBack ? "OK" : "FAIL");
  if (!(covered.ok && shownBack)) process.exitCode = 1;
  // the user opens a tab of their own in the Kiki window: Kiki stops using that window (its next page goes elsewhere)
  const kikiWin = wins[0];
  const userTab = await sw.evaluate(async (w) => (await chrome.tabs.create({ windowId: w, url: "about:blank#mine", active: false })).id, kikiWin);
  const moved = await call("open", { url: "http://127.0.0.1:8711/?elsewhere" });
  const movedWin = await sw.evaluate(async (id) => (await chrome.tabs.get(id)).windowId, moved.result.tabId);
  const userStillShown = await sw.evaluate(async (w) => (await chrome.tabs.query({ windowId: w, active: true }))[0]?.id, kikiWin);
  const leftOk = moved.ok && movedWin !== kikiWin && movedWin !== front0.win;
  console.log("a window with a user tab is not used again:", leftOk ? "OK" : "FAIL", JSON.stringify({ kikiWin, movedWin, userTab, userStillShown }));
  if (!leftOk) process.exitCode = 1;
  await sw.evaluate(async (id) => chrome.tabs.remove(id), userTab);
  const popSnap = popup && (await call("snapshot", { tabId: popup.tabId }));
  console.log("popup is usable:", popSnap?.ok ? "OK" : "FAIL", popSnap?.ok ? "" : JSON.stringify(popSnap));
  if (!popSnap?.ok) process.exitCode = 1;
  // a tab we did not open must be refused, also one the user opens beside a Kiki tab (Cmd+T, an address with Alt+Enter, a
  // link from another app while the Kiki window is in front): Chrome names the Kiki tab as its opener all the same
  const cdp = await ctx.browser()?.newBrowserCDPSession() ?? await ctx.newCDPSession(mine);
  const kikis = (await call("tabs")).result.tabs.map((t) => t.tabId);
  for (const [url, beside] of [["http://127.0.0.1:8711/?other", false], ["http://127.0.0.1:8711/?beside", true], ["chrome://newtab/", true], ["about:blank", true]]) {
    const before = await sw.evaluate(async ([w]) => { await chrome.windows.update(w, { focused: true }); return (await chrome.tabs.query({})).map((t) => t.id); }, [beside ? movedWin : front0.win]);
    await new Promise((r) => setTimeout(r, 300));
    await cdp.send("Target.createTarget", { url });
    await new Promise((r) => setTimeout(r, 700));
    const own = await sw.evaluate(async (before) => (await chrome.tabs.query({})).find((t) => !before.includes(t.id)), before);
    const setUp = !beside || kikis.includes(own.openerTabId); // else this no longer tests what it says
    const tries = [await call("snapshot", { tabId: own.id }), await call("click", { tabId: own.id, ref: 1 })];
    const listedToo = (await call("tabs")).result.tabs.some((t) => t.tabId === own.id);
    const foreignOk = setUp && !listedToo && tries.every((r) => !r.ok && /is not a Kiki tab/.test(r.error)); // any other error means it was let in
    console.log(`foreign tab refused (${url}${beside ? ", beside a Kiki tab" : ""}):`, foreignOk ? "OK" : "FAIL", foreignOk ? "" : JSON.stringify({ opener: own.openerTabId, kikis, listedToo, tries }).slice(0, 600));
    if (!foreignOk) process.exitCode = 1;
    await sw.evaluate((id) => chrome.tabs.remove(id), own.id);
  }
  console.log("bad action:", JSON.stringify(await call("rm", {})));
  console.log("close:", JSON.stringify(await call("close", { tabId })));
  // the user stops Kiki: what is running breaks off at once, nothing starts again until Continue
  const until0 = async (f, ms = 8000) => { const t = Date.now(); while (!(await f())) { if (Date.now() - t > ms) return false; await new Promise((r) => setTimeout(r, 50)); } return true; };
  const check = (name, good, more = "") => { console.log(`${name}:`, good ? "OK" : "FAIL", good ? "" : more); if (!good) process.exitCode = 1; };
  const tabCount = () => sw.evaluate(async () => (await chrome.tabs.query({})).length);
  const debugged = (id) => sw.evaluate((tabId) => chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", { expression: "1" }).then(() => true, () => false), id); // only while attached
  const isStopped = (r) => !r.ok && /^STOPPED_BY_USER/.test(r.error);
  const LONG = "the quick brown fox jumps over the lazy dog ".repeat(6);
  const waysToStop = {
    // the running step fails first and Chrome says a moment later that it was the user: still a stop, not an error
    "Cancel on Chrome's bar": () => sw.evaluate(async (tabId) => {
      const real = chrome.debugger.sendCommand;
      const failed = new Promise((res) => { chrome.debugger.sendCommand = (...a) => real.apply(chrome.debugger, a).catch((e) => { res(); throw e; }); });
      await chrome.debugger.detach({ tabId });
      await Promise.race([failed, new Promise((r) => setTimeout(r, 1000))]);
      await new Promise((r) => setTimeout(r, 30));
      chrome.debugger.sendCommand = real;
      chrome.debugger.onDetach.dispatch({ tabId }, "canceled_by_user");
    }, opened2.result.tabId),
    "stop in Kiki": () => call("admin.stop", { stopped: true }),
  };
  for (const [name, stop] of Object.entries(waysToStop)) {
    states.length = 0;
    const id = opened2.result.tabId;
    const input = (await call("snapshot", { tabId: id })).result.elements.find((e) => e.name === "写点什么").ref;
    const typing = call("type", { tabId: id, ref: input, text: LONG, clear: true });
    await until0(async () => (await sw.evaluate(async (id) => (await chrome.scripting.executeScript({ target: { tabId: id }, func: () => document.getElementById("t").value }))[0].result, id)).length > 8);
    const t0 = Date.now();
    await stop();
    const cut = await typing;
    const took = Date.now() - t0;
    const value = () => sw.evaluate(async (id) => (await chrome.scripting.executeScript({ target: { tabId: id }, func: () => document.getElementById("t").value }))[0].result, id);
    const at = await value(), tabs0 = await tabCount();
    const after = [await call("type", { tabId: id, text: "more" }), await call("open", { url: "http://127.0.0.1:8711/?again" }), await call("navigate", { tabId: id, url: "http://127.0.0.1:8711/?again" })];
    await new Promise((r) => setTimeout(r, 1200));
    const still = await value();
    check(`${name} breaks off typing and nothing starts again`, isStopped(cut) && took < 1500 && at.length > 0 && at.length < LONG.length && still === at && after.every(isStopped) && (await tabCount()) === tabs0 && !(await debugged(id)) && JSON.stringify(states) === "[true]", JSON.stringify({ cut, took, at: at.length, still: still.length, after, states, debugged: await debugged(id) }));
    const look = await call("admin.screenshot", { tabId: (await call("admin.tabs")).result.tabs.find((t) => t.active)?.tabId });
    check("a look while stopped, without the debugger", look.ok && look.result.data.length > 1000 && !(await debugged(id)), JSON.stringify(look).slice(0, 200));
    // the user switches to a tab of their own (and back) just as the picture is taken: no picture of it
    // (in a normal window: Chrome puts no second tab into a popup window)
    const shown = await sw.evaluate(async (ids) => (await chrome.tabs.query({ active: true, windowType: "normal" })).find((t) => ids.includes(t.id)).id, (await call("admin.tabs")).result.tabs.map((t) => t.tabId));
    await sw.evaluate(async (id) => {
      const { windowId } = await chrome.tabs.get(id);
      const real = chrome.tabs.captureVisibleTab;
      chrome.tabs.captureVisibleTab = async (...a) => {
        const own = await chrome.tabs.create({ windowId, url: "http://127.0.0.1:8711/?my-own", active: true });
        while ((await chrome.tabs.get(own.id)).status !== "complete") await new Promise((r) => setTimeout(r, 50));
        const pic = await real.apply(chrome.tabs, a);
        await chrome.tabs.update(id, { active: true });
        await chrome.tabs.remove(own.id);
        chrome.tabs.captureVisibleTab = real;
        return pic;
      };
    }, shown);
    const peeked = await call("admin.screenshot", { tabId: shown });
    check("a look never returns the user's own tab", !peeked.ok && /behind another/.test(peeked.error), JSON.stringify(peeked).slice(0, 200));
    // a new connection (Kiki or Chrome restarted) says it is still stopped
    await sw.evaluate(() => chrome.storage.local.set({ server: `ws://127.0.0.1:8712/ext?${Date.now()}` }));
    const told = await until0(() => helloMsg.stopped === true);
    await until0(async () => (await sw.evaluate(() => chrome.storage.session.get("status"))).status?.state === "connected");
    check("still stopped after reconnecting", told && isStopped(await call("open", { url: "http://127.0.0.1:8711/?again" })) && (await sw.evaluate(() => chrome.storage.local.get("stopped"))).stopped === true);
    const pop0 = await ctx.newPage();
    await pop0.goto(`chrome-extension://${sw.url().split("/")[2]}/popup.html`);
    await until0(async () => (await pop0.textContent("#stop")) === "继续");
    await pop0.click("#stop");
    const flipped = await until0(async () => (await pop0.textContent("#stop")) === "停止");
    await pop0.close();
    check("Continue in the popup", flipped && states.at(-1) === false && (await call("type", { tabId: id, text: "more" })).ok, JSON.stringify(states));
    await sw.evaluate(() => chrome.storage.local.set({ server: "ws://127.0.0.1:8712/ext" }));
    await until0(() => helloMsg.stopped === undefined);
    await until0(async () => (await sw.evaluate(() => chrome.storage.session.get("status"))).status?.state === "connected");
  }
  // Continue lets new calls in, never one that already answered "stopped"; a call that only just started doesn't slip through
  {
    const id = opened2.result.tabId;
    const value = () => sw.evaluate(async (id) => (await chrome.scripting.executeScript({ target: { tabId: id }, func: () => document.getElementById("t").value }))[0].result, id);
    const input = (await call("snapshot", { tabId: id })).result.elements.find((e) => e.name === "写点什么").ref;
    const typing = call("type", { tabId: id, ref: input, text: LONG, clear: true });
    await until0(async () => { const v = await value(); return v.length > 8 && v.length < LONG.length && LONG.startsWith(v); });
    call("admin.stop", { stopped: true });
    await call("admin.stop", { stopped: false });
    const cut = await typing;
    const at = await value();
    await new Promise((r) => setTimeout(r, 1500));
    check("Continue doesn't bring a stopped typing back", isStopped(cut) && (await value()) === at && at.length < LONG.length, JSON.stringify({ at: at.length, now: (await value()).length }));
    const url = () => sw.evaluate(async (id) => (await chrome.tabs.get(id)).url, id);
    const url0 = await url(), tabs0 = await tabCount();
    const late = [call("navigate", { tabId: id, url: "http://127.0.0.1:8711/?late" }), call("close", { tabId: id }), call("open", { url: "http://127.0.0.1:8711/?late" })];
    call("admin.stop", { stopped: true });
    await call("admin.stop", { stopped: false });
    const got = await Promise.all(late);
    await new Promise((r) => setTimeout(r, 1500));
    check("calls stopped just as they start change nothing", got.every(isStopped) && (await tabCount()) === tabs0 && (await url()) === url0, JSON.stringify({ got, url: await url().catch(String), tabs: [tabs0, await tabCount()] }));
  }
  // closing: a login popup that goes away and a tab Kiki closes itself don't stop it; the user closing the tab Kiki works in does
  states.length = 0;
  const opener = (await call("open", { url: "http://127.0.0.1:8711/?opener" })).result.tabId;
  await call("click", { tabId: opener, ref: (await call("snapshot", { tabId: opener })).result.elements.find((e) => e.name === "登录弹窗").ref });
  let login;
  await until0(async () => (login = (await call("tabs")).result.tabs.find((t) => t.openerTabId === opener)));
  await call("snapshot", { tabId: login.tabId });
  await sw.evaluate((id) => chrome.tabs.remove(id), login.tabId);
  const own = (await call("open", { url: "http://127.0.0.1:8711/?own" })).result.tabId;
  await call("close", { tabId: own });
  await new Promise((r) => setTimeout(r, 500));
  // a tab of the user's own that a call was refused on is still just theirs
  const theirs = await sw.evaluate(async () => (await chrome.tabs.create({ url: "http://127.0.0.1:8711/?theirs", active: false })).id);
  const refusedOn = await call("snapshot", { tabId: theirs });
  await sw.evaluate((id) => chrome.tabs.remove(id), theirs);
  await new Promise((r) => setTimeout(r, 500));
  check("closing the user's own tab doesn't stop it", !refusedOn.ok && states.length === 0, JSON.stringify({ refusedOn, states }));
  check("a popup closing and Kiki's own close don't stop it", states.length === 0, JSON.stringify(states));
  await sw.evaluate((id) => chrome.tabs.remove(id), opener);
  await until0(() => states.length > 0);
  check("closing the tab Kiki works in stops it", JSON.stringify(states) === "[true]" && isStopped(await call("open", { url: "http://127.0.0.1:8711/?again" })), JSON.stringify(states));
  await call("admin.stop", { stopped: false });
  // the same in the middle of typing that has gone on for longer than "recently used" (the clock is moved, not waited for)
  states.length = 0;
  const busy = (await call("open", { url: "http://127.0.0.1:8711/?busy" })).result.tabId;
  const read = await call("snapshot", { tabId: busy });
  // once in CI this page had not loaded after 30 s: say what Chrome shows when it happens again
  if (!read.ok) throw new Error(`could not read the page: ${JSON.stringify({ read, tab: await sw.evaluate((id) => chrome.tabs.get(id).catch(String), busy) })}`);
  const long = call("type", { tabId: busy, ref: read.result.elements.find((e) => e.name === "写点什么").ref, text: LONG });
  await until0(async () => (await sw.evaluate(async (id) => (await chrome.scripting.executeScript({ target: { tabId: id }, func: () => document.getElementById("t").value }))[0].result, busy)).length > 3);
  await sw.evaluate((id) => { const real = Date.now; Date.now = () => real() + 60_000; setTimeout(() => (Date.now = real), 1500); return chrome.tabs.remove(id); }, busy);
  const lost = await long;
  await until0(() => states.length > 0, 1200);
  check("closing the tab in the middle of a long typing stops it", JSON.stringify(states) === "[true]" && !lost.ok, JSON.stringify({ states, lost }));
  await new Promise((r) => setTimeout(r, 1000));
  await call("admin.stop", { stopped: false });
  // too many: old pages stay until opening one more takes Kiki past 8 tabs, then the ones unused longest close;
  // one used in the last few minutes stays even then
  const kikiTabs = async () => (await call("tabs")).result.tabs.map((t) => t.tabId);
  while ((await kikiTabs()).length < 8) await call("open", { url: "http://127.0.0.1:8711/?fill" });
  const eight = await kikiTabs();
  const [oldest, older, ...rest] = eight;
  await sw.evaluate(async ([a, b]) => { const { used } = await chrome.storage.session.get("used"); used[a] = 1; used[b] = 2; await chrome.storage.session.set({ used }); }, [oldest, older]);
  const ninth = await call("open", { url: "http://127.0.0.1:8711/?ninth" });
  const after9 = await kikiTabs();
  const roomOk = ninth.ok && after9.length === 8 && !after9.includes(oldest) && after9.includes(older) && rest.every((id) => after9.includes(id));
  console.log("past 8 tabs, the one unused longest closes:", roomOk ? "OK" : "FAIL", JSON.stringify({ before: eight, after: after9 }));
  if (!roomOk) process.exitCode = 1;
  const tenth = await call("open", { url: "http://127.0.0.1:8711/?tenth" });
  const after10 = await kikiTabs();
  const recentOk = tenth.ok && !after10.includes(older) && rest.every((id) => after10.includes(id)) && after10.length === 8;
  const all9 = await call("open", { url: "http://127.0.0.1:8711/?all-recent" });
  const keptRecent = all9.ok && (await kikiTabs()).length === 9;
  console.log("recently used tabs are never closed for room:", recentOk && keptRecent ? "OK" : "FAIL");
  if (!(recentOk && keptRecent)) process.exitCode = 1;
  // saving in the popup fires the storage listener and a reconnect message together: must end with one live socket
  await sw.evaluate(async () => { await chrome.storage.local.set({ name: "浏览器2" }); chrome.runtime.sendMessage({ type: "reconnect" }).catch(() => {}); });
  await new Promise((r) => setTimeout(r, 2500));
  const live = [...wss.clients].filter((c) => c.readyState === 1).length;
  console.log("live sockets after save:", live, live === 1 ? "OK" : "FAIL");
  if (live !== 1) process.exitCode = 1;
  // popup: clicking 连接 shows progress, then 连上了 and closes; a wrong code says so and offers 重新连接
  const extId = sw.url().split("/")[2];
  const pop = await ctx.newPage();
  await pop.goto(`chrome-extension://${extId}/popup.html`);
  await pop.fill("#name", "浏览器3"); await pop.fill("#token", "abc");
  const closed = pop.waitForEvent("close", { timeout: 5000 }).then(() => true, () => false);
  await pop.click("#save");
  const sawOk = await pop.waitForFunction(() => document.getElementById("save").textContent.includes("连上了"), null, { timeout: 5000 }).then(() => true, () => false);
  console.log("popup connected:", sawOk ? "OK" : "FAIL", "| closed itself:", (await closed) ? "OK" : "no (tab not opened by script)");
  if (!sawOk) process.exitCode = 1;
  const pop2 = await ctx.newPage();
  await pop2.goto(`chrome-extension://${extId}/popup.html`);
  await pop2.fill("#token", "bad"); await pop2.click("#save");
  const sawErr = await pop2.waitForFunction(() => document.getElementById("status").textContent.includes("配对码不对") && document.getElementById("save").textContent === "重新连接", null, { timeout: 5000 }).then(() => true, () => false);
  console.log("popup bad code:", sawErr ? "OK" : "FAIL", "|", await pop2.textContent("#status"));
  if (!sawErr) process.exitCode = 1;
  await ctx.close();

  // approve in Kiki: a fresh install with no name and no code asks, waits, then keeps the key Kiki gives it
  const wss2 = new WebSocketServer({ port: 8713, path: "/ext" });
  const hellos = [];
  let last;
  wss2.on("connection", (s) => s.on("message", (d) => {
    const m = JSON.parse(d);
    if (m.type !== "hello") return;
    hellos.push(m); last = s;
    if (m.key === "K1") s.send(JSON.stringify({ type: "welcome", name: m.name }));
    else s.send(JSON.stringify({ type: "pending", name: "浏览器7" }));
  }));
  const until = async (f, ms = 8000) => { const t = Date.now(); while (!(await f())) { if (Date.now() - t > ms) return false; await new Promise((r) => setTimeout(r, 100)); } return true; };
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "kc-"));
  const ctx2 = await chromium.launchPersistentContext(dir2, { headless: !process.env.HEADFUL, channel: "chromium", args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, `--lang=zh-CN`] });
  let [sw2] = ctx2.serviceWorkers(); if (!sw2) sw2 = await ctx2.waitForEvent("serviceworker");
  await sw2.evaluate(() => chrome.storage.local.set({ server: "ws://127.0.0.1:8713/ext" }));
  const asked = await until(() => hellos.length >= 1);
  const h1 = hellos[0] || {};
  const askOk = asked && !h1.token && !h1.key && /^[A-Za-z0-9_-]{8,64}$/.test(h1.install || "");
  console.log("asks without code:", JSON.stringify(h1), askOk ? "OK" : "FAIL");
  const waiting = await until(async () => (await sw2.evaluate(() => chrome.storage.session.get("status"))).status?.state === "waiting");
  const pop3 = await ctx2.newPage();
  await pop3.goto(`chrome-extension://${sw2.url().split("/")[2]}/popup.html`);
  const popWait = await until(async () => (await pop3.textContent("#status")).includes("同意「浏览器7」"));
  console.log("waiting for approval:", waiting && popWait ? "OK" : "FAIL", "|", await pop3.textContent("#status"));
  last.send(JSON.stringify({ type: "welcome", name: "浏览器7", key: "K1" }));
  const kept = await until(async () => (await sw2.evaluate(() => chrome.storage.local.get(["key", "name"]))).key === "K1");
  const popOk = await until(async () => (await pop3.textContent("#status")).includes("这个浏览器叫「浏览器7」"));
  last.close(1001, "Kiki restarting"); // Kiki restarts: the extension comes back on its own, with the key
  const rekeyed = await until(() => hellos.some((m) => m.key === "K1" && m.name === "浏览器7" && m.install === h1.install));
  const popName = await pop3.inputValue("#name"); // popup open while approved: shows Kiki's name, so saving keeps it
  const approveOk = kept && popOk && rekeyed && popName === "浏览器7";
  console.log("approved, key kept, reconnects with key:", approveOk ? "OK" : "FAIL", JSON.stringify({ kept, popOk, rekeyed, popName, hellos: hellos.length }));
  // refused in Kiki: stops asking until 连接 is clicked
  await sw2.evaluate(() => chrome.storage.local.remove("key"));
  last.close(1001, "Kiki restarting");
  await until(() => hellos.length >= 3 && !hellos.at(-1).key);
  last.close(4005, "refused in Kiki");
  const refused = await until(async () => (await sw2.evaluate(() => chrome.storage.local.get("refused"))).refused === 4005);
  const n = hellos.length;
  await sw2.evaluate(() => chrome.storage.local.set({ server: "ws://127.0.0.1:8713/ext?again" })); // forces a reconnect attempt
  await new Promise((r) => setTimeout(r, 1500));
  const quiet = hellos.length === n;
  console.log("refused stays quiet:", refused && quiet ? "OK" : "FAIL");
  // removed in Kiki (4003): drops the key and stays quiet too, until 连接 is clicked
  await sw2.evaluate(() => chrome.storage.local.set({ refused: 0, key: "K1", name: "浏览器7" }));
  await sw2.evaluate(() => chrome.storage.local.set({ server: "ws://127.0.0.1:8713/ext" }));
  await until(() => hellos.at(-1)?.key === "K1");
  last.close(4003, "removed in Kiki");
  const removed = await until(async () => { const v = await sw2.evaluate(() => chrome.storage.local.get(["refused", "key"])); return v.refused === 4003 && !v.key; });
  const n2 = hellos.length;
  await new Promise((r) => setTimeout(r, 1500));
  await sw2.evaluate(() => chrome.storage.local.set({ server: "ws://127.0.0.1:8713/ext?again2" }));
  await new Promise((r) => setTimeout(r, 1500));
  const quiet2 = hellos.length === n2;
  console.log("removed stays quiet:", removed && quiet2 ? "OK" : "FAIL");
  if (!askOk || !waiting || !popWait || !approveOk || !refused || !quiet || !removed || !quiet2) process.exitCode = 1;
  await ctx2.close(); wss2.close();

  // Chrome running with no window at all (every window closed on a Mac): open makes its own window instead of failing
  // with "No current window", and tabs is simply empty. Needs a real (non-headless) Chromium.
  if (process.env.HEADFUL) {
    const port = 9378;
    const proc = spawn(chromium.executablePath(), ["--no-sandbox", "--no-first-run", `--remote-debugging-port=${port}`, `--user-data-dir=${fs.mkdtempSync(path.join(os.tmpdir(), "kc-"))}`, `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, "--no-startup-window"], { stdio: "ignore" });
    try {
      const up = await until(() => fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.ok, () => false), 15000);
      if (!up) throw new Error("Chromium without a window did not start");
      const b = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      const ours = () => b.contexts()[0].serviceWorkers().find((w) => w.url().endsWith("/src/background.js"));
      await until(() => !!ours());
      const before = await ours().evaluate(async () => (await chrome.windows.getAll()).length);
      sock = undefined;
      await ours().evaluate(() => chrome.storage.local.set({ name: "浏览器1", token: "abc", server: "ws://127.0.0.1:8712/ext" }));
      await until(() => !!sock);
      const none = await call("tabs");
      const made = await call("open", { url: "http://127.0.0.1:8711/?nowindow" });
      const listed3 = await call("tabs");
      const noWinOk = before === 0 && none.ok && none.result.tabs.length === 0 && made.ok && listed3.result?.tabs.some((t) => t.tabId === made.result.tabId);
      console.log("no window open: Kiki makes its own:", noWinOk ? "OK" : "FAIL", JSON.stringify({ before, none, made }));
      if (!noWinOk) process.exitCode = 1;
    } finally {
      proc.kill();
    }
  }
  wss.close(); web.close(); process.exit(process.exitCode || 0);
})().catch((e) => { console.error("FAIL", e); process.exit(1); });
