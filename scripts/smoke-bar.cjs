// Real-browser check of the bar at the top of the page (src/bar.js): shown while Kiki works, stops it in one click,
// never gets in Kiki's own way, goes away afterwards. Part of npm run smoke. SHOTS=<dir> also saves pictures.
const { chromium } = require("playwright");
const { WebSocketServer } = require("ws");
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const EXT = path.resolve(__dirname, "..");
const SHOTS = process.env.SHOTS;

// strict CSP and Trusted Types, like X; page styles that would wreck an unprotected bar; a button right under it
const CSP = "require-trusted-types-for 'script'; style-src 'nonce-x'; script-src 'nonce-x'";
const PAGE = `<!doctype html><title>Bar</title><style nonce=x>div{display:none!important}button{color:red}body{margin:0;height:3000px}p{margin:80px 20px}#under{position:fixed;top:0;left:0;width:100%;height:48px}</style>
<button id=under>顶栏</button><p><input id=t aria-label="框"></p><a href="/?next">下一页</a>
<script nonce=x>window.clicks=0;window.outside=0;document.getElementById('under').onclick=()=>clicks++;document.addEventListener('click',e=>{if(e.target.id!=='under')outside++})</script>`;

(async () => {
  const web = http.createServer((q, r) => { r.setHeader("content-type", "text/html; charset=utf-8"); r.setHeader("content-security-policy", CSP); r.end(PAGE); }).listen(8716);
  const wss = new WebSocketServer({ port: 8717, path: "/ext" });
  let sock, nextId = 1;
  const pending = new Map(), states = [];
  const connected = new Promise((res) => wss.on("connection", (s) => s.on("message", (d) => {
    const m = JSON.parse(d);
    if (m.type === "hello") { sock = s; s.send(JSON.stringify({ type: "welcome", name: "bar" })); res(); }
    if (m.type === "state") states.push(m.stopped);
    if (m.type === "result") { pending.get(m.id)(m); pending.delete(m.id); }
  })));
  const call = (action, params = {}) => new Promise((res) => { const id = nextId++; pending.set(id, res); sock.send(JSON.stringify({ type: "call", id, action, params })); });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (f, ms = 5000) => { const t = Date.now(); while (!(await f())) { if (Date.now() - t > ms) return false; await sleep(50); } return true; };
  const check = (name, good, more) => { console.log(`bar: ${name}:`, good ? "OK" : "FAIL", good ? "" : JSON.stringify(more)); if (!good) process.exitCode = 1; };

  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), "kc-")), { headless: !process.env.HEADFUL, channel: "chromium", viewport: { width: 2560, height: 1440 }, args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, "--lang=zh-CN"] });
  let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent("serviceworker");
  await sw.evaluate(() => chrome.storage.local.set({ name: "bar", token: "abc", server: "ws://127.0.0.1:8717/ext" }));
  await connected;

  const tabId = (await call("open", { url: "http://127.0.0.1:8716/" })).result.tabId;
  const page = ctx.pages().find((p) => p.url().startsWith("http://127.0.0.1:8716"));
  // the bar's root is closed, so look from the extension's own world
  const look = () => sw.evaluate(async (id) => (await chrome.scripting.executeScript({ target: { tabId: id }, func: () => {
    const b = globalThis.__kikiBar?.bar;
    if (!b) return null;
    const box = (e) => { const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; };
    return { text: b.innerText.replace(/\s+/g, " ").trim(), cls: b.className, ...box(b), stop: box(b.querySelector(".toggle")), size: box(b.querySelector(".size")), logo: box(b.querySelector(".logo")), wide: document.documentElement.scrollWidth > innerWidth };
  } }))[0].result, tabId);
  const press = (p) => page.mouse.click(p.x, p.y);
  const shot = async (name) => SHOTS && (await sleep(400), await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }));
  const typed = () => page.evaluate(() => document.getElementById("t").value.length);

  check("there once the page is open", await until(async () => /运行中.*正在打开网页.*停止/.test((await look())?.text)), await look());
  await sleep(500); // slid in
  let v = await look();
  check("top center, 40 high, nothing scrolls sideways", Math.abs(v.x - 1280) < 10 && v.h === 40 && v.y < 40 && !v.wide, v);
  const snap = (await call("snapshot", { tabId })).result;
  check("not in what Kiki reads", snap.elements.length === 3 && !/停止|运行中/.test(snap.text), snap);
  const ref = (n) => snap.elements.find((e) => e.name === n).ref;

  // Kiki's own click lands on the page's button under the bar, not on the bar
  const under = await call("click", { tabId, ref: ref("顶栏") });
  const at = await call("describe", { tabId, x: 1280, y: 24 });
  check("Kiki clicks what is under it", under.ok && at.result?.name === "顶栏" && (await page.evaluate(() => window.clicks)) === 1 && !states.length, { under, at, states });

  // not in Kiki's screenshot, back right after
  const pic = (await call("screenshot", { tabId })).result;
  const dark = await sw.evaluate(async (data) => {
    const bmp = await createImageBitmap(await (await fetch(`data:image/jpeg;base64,${data}`)).blob());
    const c = new OffscreenCanvas(bmp.width, bmp.height).getContext("2d");
    c.drawImage(bmp, 0, 0);
    const d = c.getImageData(1180, 10, 200, 25).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] < 60 && d[i + 1] < 60 && d[i + 2] < 70) n++;
    return n / (d.length / 4);
  }, pic.data);
  check("not in Kiki's screenshot", dark < 0.1 && (await until(async () => (await sw.evaluate(async (id) => (await chrome.scripting.executeScript({ target: { tabId: id }, func: () => globalThis.__kikiBar.bar.style.visibility }))[0].result, tabId)) === "")), { dark });

  // small and back, moved aside and back: while Kiki types, without taking the caret from it
  const typing = call("type", { tabId, ref: ref("框"), text: "abcdefghij ".repeat(40) });
  await until(async () => (await typed()) > 5);
  await shot("running");
  check("says what it types into", (await look()).text.includes("正在输入文字 框"), await look());
  await press((await look()).size);
  v = await look();
  check("small: still one click to stop", /mini/.test(v.cls) && v.text === "运行中 停止" && v.h === 32, v);
  await shot("mini");
  await press(v.size);
  v = await look();
  await page.mouse.move(v.logo.x, v.logo.y); await page.mouse.down(); await page.mouse.move(v.logo.x - 500, v.logo.y + 5, { steps: 5 }); await page.mouse.up();
  const moved = await look();
  check("can be dragged aside", Math.abs(moved.x - (v.x - 500)) < 2, { from: v.x, to: moved.x });
  const n0 = await typed();
  await sleep(500);
  const n1 = await typed();
  check("typing goes on meanwhile", n1 > n0 && (await page.evaluate(() => window.outside + "," + window.clicks)) === "1,1", { n0, n1, outside: await page.evaluate(() => [window.outside, window.clicks]) });

  // a double click on Stop: stopped, and stays stopped
  const s = (await look()).stop;
  await page.mouse.dblclick(s.x, s.y);
  const r = await typing;
  const n2 = await typed();
  await sleep(800);
  v = await look();
  check("one click stops it, a second right after doesn't undo that", !r.ok && /^STOPPED_BY_USER/.test(r.error) && (await typed()) === n2 && /已停止.*继续/.test(v.text) && JSON.stringify(states) === "[true]", { r, v, states, n2, now: await typed() });
  await shot("stopped");
  check("nothing starts while stopped", !(await call("navigate", { tabId, url: "http://127.0.0.1:8716/?no" })).ok);
  await press((await look()).stop);
  await until(() => states.length === 2);
  v = await look();
  check("Continue", states[1] === false && /运行中 等待下一步 停止/.test(v.text), { states, v });

  // the next page has it too, where the user put it
  await call("navigate", { tabId, url: "http://127.0.0.1:8716/?next" });
  await until(async () => !!(await look()));
  v = await look();
  check("on the next page, still where it was put", v && Math.abs(v.x - 780) < 40, v);
  // the page wipes itself: back with the next action
  await page.evaluate(() => [...document.documentElement.children].slice(2).forEach((e) => e.remove()));
  await call("snapshot", { tabId });
  check("back after the page took it off", await until(async () => (await look())?.w > 0), await look());
  // 1280 wide
  await page.setViewportSize({ width: 1280, height: 800 });
  await sleep(500);
  v = await look();
  check("1280 wide: 32 high, inside the window", v.h === 32 && v.x - v.w / 2 >= 0 && v.x + v.w / 2 <= 1280 && !v.wide, v);
  await shot("1280");
  // not there yet, it slides in again just as Kiki presses something low in the strip where it ends up
  for (const x of [1280, 1357]) {
    await page.setViewportSize({ width: 2560, height: 1440 });
    await sw.evaluate(async (id) => (await chrome.storage.local.remove("bar"), chrome.scripting.executeScript({ target: { tabId: id }, func: () => globalThis.__kikiBar.set({ busy: false, idleMs: 1 }) })), tabId);
    await sleep(500);
    const before = await page.evaluate(() => window.clicks), n = states.length;
    const hit = await call("click", { tabId, x, y: 43 });
    check(`coming back while Kiki clicks at ${x},43`, hit.ok && (await page.evaluate(() => window.clicks)) === before + 1 && states.length === n, { hit, states });
  }
  const mine = await ctx.newPage(); await mine.goto("http://127.0.0.1:8716/?mine");
  check("never on the user's own page", (await mine.evaluate(() => document.documentElement.children.length)) === 2);
  check("gone when Kiki is done", await until(async () => !(await look()), 35_000), await look());
  await sleep(300);
  check("nothing left in the page", (await page.evaluate(() => document.documentElement.children.length)) === 2);

  await ctx.close(); wss.close(); web.close(); process.exit(process.exitCode || 0);
})().catch((e) => { console.error("FAIL", e); process.exit(1); });
