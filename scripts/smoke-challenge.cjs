// Real-browser check of getting past a Cloudflare check (passChallenge in src/background.js), against a stand-in served
// here: a frame from "challenges.cloudflare.com" in a closed shadow root, with its checkbox in another one. Part of npm run smoke.
// LIVE=1 also loads Cloudflare's real widget with its official always-interactive test key, on this local page only
// (https://developers.cloudflare.com/turnstile/troubleshooting/testing/).
const { chromium } = require("playwright");
const { WebSocketServer } = require("ws");
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const EXT = path.resolve(__dirname, "..");
const SHOTS = process.env.SHOTS;
const { spawn } = require("child_process");
// the waits are real seconds, so the groups run side by side, each in its own browser and on its own ports
const GROUPS = ["basic", "press", "limit", "form", ...(process.env.LIVE ? ["live"] : [])];
const GROUP = process.argv[2];
if (!GROUP) {
  Promise.all(GROUPS.map((g) => new Promise((res) => spawn(process.execPath, [__filename, g], { stdio: "inherit" }).on("exit", (code) => res(code === 0)))))
    .then((good) => process.exit(good.every(Boolean) ? 0 : 1));
  return;
}
const PORT = 8721 + GROUPS.indexOf(GROUP) * 2;

// ?auto=ms: passes by itself; ?need=n: passes at the n-th real press; ?late=ms: the box shows up only then
const FRAME = `<!doctype html><body style="margin:0"><script>
const q=new URLSearchParams(location.search),root=document.body.attachShadow({mode:"closed"});let n=0;
root.innerHTML='<label style="position:absolute;left:16px;top:20px"><input type=checkbox style="width:24px;height:24px;margin:0">Verify you are human</label>';
const box=root.querySelector("input"),label=root.querySelector("label"),say=(m)=>parent.postMessage(m,"*");
if(q.has("late")){label.style.display="none";setTimeout(()=>label.style.display="",+q.get("late"))}
if(q.has("auto"))setTimeout(()=>{label.style.display="none";say("pass")},+q.get("auto"));
box.addEventListener("click",(e)=>{say(e.isTrusted?"press":"fake");label.style.display="none";
 if(++n>=+(q.get("need")||1))setTimeout(()=>say("pass"),700);else setTimeout(()=>{box.checked=false;label.style.display=""},700)});
</script>`;
const widget = (q) => `<div id=w style="width:300px"><div id=host></div><input type=hidden name=cf-turnstile-response></div><script>
document.getElementById("host").attachShadow({mode:"closed"}).innerHTML='<iframe src="https://challenges.cloudflare.com/cdn-cgi/x?${q}" style="width:300px;height:65px;border:0"></iframe>';
addEventListener("message",(e)=>{if(e.data==="pass"){window.onpass()}else fetch("/hit?"+e.data)});</script>`;

(async () => {
  let hits = [];
  const web = http.createServer((req, r) => {
    const u = new URL(req.url, "http://x");
    if (u.pathname === "/hit") { hits.push(u.search.slice(1)); return r.end(); }
    r.setHeader("content-type", "text/html; charset=utf-8");
    const q = u.search.slice(1);
    if (u.pathname === "/page" && !/ok=1/.test(req.headers.cookie || "")) {
      return r.end(`<!doctype html><title>Just a moment...</title><script>window._cf_chl_opt={cType:'managed'};window.onpass=()=>{document.cookie="ok=1;path=/;max-age=2";location.reload()}</script><h1>127.0.0.1</h1>${widget(q)}`);
    }
    if (u.pathname === "/page") return r.end("<!doctype html><title>The real page</title><p>welcome</p>");
    if (u.pathname === "/live") return r.end(`<!doctype html><title>Live</title><p style="height:1500px">down there</p><form><div class="cf-turnstile" data-sitekey="3x00000000000000000000FF" data-size="${q || "normal"}"></div></form><script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`);
    r.end(`<!doctype html><title>Form</title><p style="height:1500px">down there</p><form><input aria-label="email">${widget(q)}<script>window.onpass=()=>document.querySelector("[name=cf-turnstile-response]").value="token"</script></form>${/cover/.test(q) ? '<div style="position:fixed;inset:0;background:#fff">Cookies?</div>' : ""}`);
  }).listen(PORT);
  const wss = new WebSocketServer({ port: PORT + 1, path: "/ext" });
  let sock, nextId = 1;
  const pending = new Map();
  const connected = new Promise((res) => wss.on("connection", (s) => s.on("message", (d) => {
    const m = JSON.parse(d);
    if (m.type === "hello") { sock = s; s.send(JSON.stringify({ type: "welcome", name: "check" })); res(); }
    if (m.type === "result") { pending.get(m.id)(m); pending.delete(m.id); }
  })));
  const call = (action, params = {}) => new Promise((res) => { const id = nextId++; pending.set(id, res); sock.send(JSON.stringify({ type: "call", id, action, params })); });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const check = (name, good, more) => { console.log(`challenge: ${name}:`, good ? "OK" : "FAIL", good ? "" : JSON.stringify(more)); if (!good) process.exitCode = 1; };

  // viewport null: with an emulated size, presses don't reach a frame from another site (Playwright's doing, not seen in a real window)
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), "kc-")), { headless: !process.env.HEADFUL, channel: "chromium", viewport: null, args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, "--lang=zh-CN"] });
  await ctx.route("https://challenges.cloudflare.com/cdn-cgi/x?*", (r) => r.fulfill({ contentType: "text/html", body: FRAME }));
  let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent("serviceworker");
  await sw.evaluate((o) => chrome.storage.local.set({ name: "check", token: "abc", ...o }), { server: `ws://127.0.0.1:${PORT + 1}/ext`, });
  await connected;
  const base = `http://127.0.0.1:${PORT}`;
  /** Runs one action and says what came of it: its answer, how long it took, the presses the frame saw. */
  const run = async (action, params) => { hits = []; const t = Date.now(); const a = await call(action, params); await sleep(100); return { ...a.result, error: a.error, ms: Date.now() - t, hits }; };
  const close = (r) => call("close", { tabId: r.tabId });

  let r, s;
  if (GROUP === "basic") {
  // the user turns it off in the popup, and on again
  const pop = await ctx.newPage();
  await pop.goto(`chrome-extension://${sw.url().split("/")[2]}/popup.html`);
  await sleep(200);
  const before = await pop.isChecked("#pass");
  const stored = () => sw.evaluate(async () => (await chrome.storage.local.get("passChallenge")).passChallenge);
  const untouched = await stored();
  if (SHOTS) await pop.screenshot({ path: path.join(SHOTS, "popup.png") });
  await pop.uncheck("#pass");
  await sleep(200);
  check("on by default, with a switch in the popup", before && untouched === undefined && (await stored()) === false, { before, untouched });
  r = await run("open", { url: `${base}/page?need=1` });
  check("switched off: nothing is reported or pressed", r.title === "Just a moment..." && !("challenge" in r) && !hits.length && r.ms < 4000, r);
  await close(r);
  await pop.reload();
  await sleep(200);
  const stays = !(await pop.isChecked("#pass"));
  await pop.check("#pass");
  await sleep(200);
  check("stays off until switched on again", stays && (await stored()) === true);
  await pop.close();

  r = await run("open", { url: `${base}/page?auto=1500` });
  check("passes by itself: waited, not pressed", r.challenge === "passed" && r.title === "The real page" && !r.hits.length, r);
  await close(r);
  await sleep(2100); // the last pass runs out
  const going = run("open", { url: `${base}/page?need=1` });
  await sleep(2500);
  await call("admin.stop", { stopped: true });
  r = await going;
  await sleep(5000);
  check("Stop ends it, no press afterwards", /STOPPED_BY_USER/.test(r.error) && r.ms < 4000 && !hits.length, { r, hits });
  }

  if (GROUP === "press") {
  r = await run("open", { url: `${base}/page?need=1&late=2000` });
  check("pressed once, for real, and through", r.challenge === "passed" && r.title === "The real page" && r.hits.join() === "press" && r.ms > 5000, r);
  await sleep(2100);
  r = { ...(await run("navigate", { tabId: r.tabId, url: `${base}/page?need=2` })), tabId: r.tabId };
  check("the first press is not enough: once more", r.challenge === "passed" && r.title === "The real page" && r.hits.join() === "press,press", r);
  }

  if (GROUP === "limit") {
  r = await run("open", { url: `${base}/page?need=99` });
  check("two presses at most, then it is the user's turn", r.challenge === "needs_user" && /Ask the user/.test(r.note) && r.hits.join() === "press,press" && r.ms < 50000, r);
  s = await run("snapshot", { tabId: r.tabId });
  check("does not start over at the next look", s.challenge === "needs_user" && !s.hits.length && s.ms < 2000, s);
  }

  if (GROUP === "form") {
  r = await run("open", { url: `${base}/form?need=1` });
  const token = (await call("eval", { tabId: r.tabId, expression: "document.querySelector('[name=cf-turnstile-response]').value" })).result.value;
  check("a check in a form, below the fold", r.challenge === "passed" && r.hits.join() === "press" && token === "token", { r, token });
  s = await run("snapshot", { tabId: r.tabId });
  check("nothing said once it has passed", !("challenge" in s) && s.ms < 2000 && s.elements.some((e) => e.name === "email"), s);
  // the page puts up a new one later on: the next look takes care of it
  await call("eval", { tabId: r.tabId, expression: "document.querySelector('[name=cf-turnstile-response]').value='';document.getElementById('host').replaceWith(Object.assign(document.createElement('div'),{id:'host'}));document.getElementById('host').attachShadow({mode:'closed'}).innerHTML='<iframe src=\"https://challenges.cloudflare.com/cdn-cgi/x?need=1&again\" style=\"width:300px;height:65px;border:0\"></iframe>';0" });
  s = await run("snapshot", { tabId: r.tabId });
  check("one that shows up later, at the next look", s.challenge === "passed" && s.hits.join() === "press", s);
  await close(r);
  r = await run("open", { url: `${base}/form?cover` });
  s = await run("snapshot", { tabId: r.tabId });
  check("never presses what lies over the box", s.challenge === "needs_user" && !s.hits.length && !r.hits.length, { r, s });
  }

  if (GROUP === "live") for (const size of ["normal", "compact"]) {
    r = await run("open", { url: `${base}/live?${size}` });
    const shot = async (n) => SHOTS && fs.writeFileSync(path.join(SHOTS, `live-${size}-${n}.jpg`), Buffer.from((await call("screenshot", { tabId: r.tabId })).result.data, "base64"));
    await shot("after");
    const live = (await call("eval", { tabId: r.tabId, expression: "document.querySelector('[name=cf-turnstile-response]')?.value" })).result?.value;
    check(`Cloudflare's own widget, test key, ${size}`, r.challenge === "passed" && !!live, { r, live });
    await close(r);
  }
  await ctx.close(); wss.close(); web.close(); process.exit(process.exitCode || 0);
})().catch((e) => { console.error("FAIL", e); process.exit(1); });
