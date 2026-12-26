// Real-browser check for `download`: every way a page hands over a file, byte for byte. Run: npm run smoke
const { chromium } = require("playwright");
const { WebSocketServer } = require("ws");
const http = require("http"), fs = require("fs"), path = require("path"), os = require("os"), crypto = require("crypto"), zlib = require("zlib");
const EXT = path.resolve(__dirname, "..");

const png = (w, h) => {
  const chunk = (t, d) => { const b = Buffer.concat([Buffer.from(t), d]), n = Buffer.alloc(4), c = Buffer.alloc(4); n.writeUInt32BE(d.length); c.writeUInt32BE(zlib.crc32(b)); return Buffer.concat([n, b, c]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.concat(Array.from({ length: h }, () => Buffer.concat([Buffer.from([0]), crypto.randomBytes(w * 3)])));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
};
const SMALL = png(200, 150), LARGE = png(1200, 900), ZIP = crypto.randomBytes(3_000_000), VIDEO = crypto.randomBytes(500_000), HUGE = 41 * 1048576, SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="150"><text y="20">山</text></svg>');

const PAGE = `<!doctype html><title>Files</title><style>img,video{width:200px;height:150px}</style>
<img alt="登录图" src="/pic.png?1"><img alt="别站图" src="http://localhost:8732/pic.png?2">
<img alt="有大图" src="/pic.png?3" srcset="/pic.png?3 200w, /large.png 1200w" sizes="200px"><img alt="网页造的图" id=b>
<img alt="小图标" src="/pic.png?4" style="width:20px;height:20px"><video aria-label="短片" src="/v.mp4"></video>
<div style="position:relative;width:200px;height:150px" id=over><img alt="盖住的" src="/pic.png?5"><div style="position:absolute;inset:0"></div><button style="position:absolute;right:4px;top:4px;width:30px;height:30px" aria-label="角上下载" onclick="location.href='/file.zip'"></button></div>
<button onclick="location.href='/file.zip'">附件下载</button><button onclick="save(true)">造好就扔</button><button onclick="save(false)">用事件点</button>
<button onclick="window.open('/file.zip')">新窗口下载</button><button onclick="const w=window.open('');setTimeout(()=>w.location.href='/file.zip',800)">先开空窗口</button><img alt="只写了大图" src="/pic.png?6" srcset="/large.png 2x"><button onclick="const i=document.createElement('iframe');i.src='/file.zip';document.body.append(i)">框里下载</button>
<button onclick="const a=document.createElement('a');a.href='/large.png';a.download='大图.png';setTimeout(()=>a.click(),1500)">等一会儿才给</button>
<button onclick="this.dataset.n=1">什么都不给</button><button onclick="location.href='/huge'">太大的</button><a href="/doc.pdf">看文档</a>
<div style="width:200px;position:relative">占住半行多的字<a href="/doc.pdf" id=wrap>断成两行的文档</a><button style="position:absolute;left:0;top:0;width:200px;height:100%;opacity:.1;z-index:-1" onclick="location.href='/file.zip'">底下的</button></div>
<button onclick="window.open('/options')">先选格式</button><button onclick="window.open('/soon')">稍后开始</button>
<picture><source media="(max-width: 10px)" srcset="/doc.pdf 3000w"><source media="(min-width: 11px)" srcset="/pic.png?7 200w, /large.png 1200w" sizes="200px"><img alt="分屏图" src="/pic.png?8"></picture><a href="data:text/html,<b>hi</b>" download="报告.html">网页报告</a>
<img alt="矢量图" src="/once.svg">
<a href="data:text/csv;base64," download="空.csv">空文件</a>
<a href="#" download="成品.png" onclick="this.href=made">点了才填</a><a href="#" download="成品.png" onclick="later(this)">点了过会儿填</a>
<form method=post action="/export" target=_blank><input type=hidden name=q value=1><button name=kind value=zip>导出</button></form>
<form method=post action="/export" target=_blank id=f2><input type=hidden name=kind value=zip></form><button onclick="f2.submit()">代码导出</button>
<a href="/once?a" target=_blank rel=noopener>一次性链接</a><button onclick="window.open('/once?b')">一次性窗口</button><button onclick="const a=document.createElement('a');a.href=early;a.download='早.png';a.click();URL.revokeObjectURL(early)">早就造好</button>
<script>fetch('/pic.png').then(r=>r.blob()).then(x=>b.src=URL.createObjectURL(x));
let made,early;fetch('/large.png').then(r=>r.blob()).then(x=>early=URL.createObjectURL(x));fetch('/large.png').then(r=>r.blob()).then(x=>made=URL.createObjectURL(x));
function later(a){if(a.href.startsWith('blob:'))return;setTimeout(()=>{a.href=made;a.click()},600)}
HTMLAnchorElement.prototype.dispatchEvent=function(e){return EventTarget.prototype.dispatchEvent.call(this,e)}; // a page with its own version
window.native=[window.open,HTMLFormElement.prototype.submit,URL.createObjectURL,HTMLAnchorElement.prototype.click,HTMLAnchorElement.prototype.dispatchEvent];
async function save(direct){const u=URL.createObjectURL(await (await fetch('/large.png')).blob());const a=document.createElement('a');a.href=u;a.download='成品.png';direct?a.click():a.dispatchEvent(new MouseEvent('click'));URL.revokeObjectURL(u)}</script>`;

(async () => {
  const used = new Set();
  const serve = (q, r) => {
    const p = q.url.split("?")[0];
    const send = (type, body, more = {}) => { r.writeHead(200, { "content-type": type, ...more }); r.end(body); };
    if (p === "/") return send("text/html; charset=utf-8", PAGE, { "set-cookie": "login=yes; SameSite=Lax" });
    // everything else needs the login, like ChatGPT's pictures (the other site only checks who asks)
    if (!/login=yes/.test(q.headers.cookie || "") && !q.headers.host.startsWith("localhost")) return send("text/html", "<title>Log in</title>");
    if (p === "/strict") return send("text/html; charset=utf-8", `<form method=post action="/export" target=_blank onsubmit="n=(window.n||0)+1"><button name=kind value=zip>导出</button></form><form method=post action="/export" target=_blank id=f2><input type=hidden name=kind value=zip></form><button onclick="f2.submit()">代码导出</button><a href="/once?c" target=_blank>一次性链接</a><button onclick="window.open('/once?d')">一次性窗口</button><button onclick="const a=document.createElement('a');a.href=early;a.download='早.zip';a.click();URL.revokeObjectURL(early)">早就造好</button><a download="连着的.zip" id=l>连着的链接</a><script>const early=URL.createObjectURL(new Blob(['made here']));l.href=URL.createObjectURL(new Blob(['made here']))</script>`, { "content-security-policy": "frame-src 'none'; connect-src 'none'" });
    if (p === "/options") return send("text/html; charset=utf-8", "<title>Pick</title><button onclick=\"location.href='/file.zip'\">选 zip</button>");
    if (p === "/soon") return send("text/html", "<script>setTimeout(()=>location.href='/file.zip',1500)</script>");
    if (p === "/pic.png") return send("image/png", SMALL);
    if (p === "/large.png") return send("image/png", LARGE);
    if (p === "/v.mp4") return send("video/mp4", VIDEO);
    if (p === "/doc.pdf") return send("application/pdf", "%PDF-1.4 test");
    if (p === "/file.zip") return send("application/zip", ZIP, { "content-disposition": "attachment; filename=\"x.zip\"; filename*=UTF-8''%E6%96%87%E4%BB%B6.zip" });
    if (p === "/export") {
      let body = "";
      return q.on("data", (d) => (body += d)).on("end", () => (q.method === "POST" && /kind=zip/.test(body) ? send("application/zip", ZIP, { "content-disposition": "attachment; filename=export.zip" }) : send("text/html", "empty form")));
    }
    if (p === "/once.svg") {
      if (used.has(p)) { r.writeHead(410, { "content-type": "text/html" }); return r.end("used"); }
      used.add(p);
      return send("image/svg+xml", SVG);
    }
    if (p === "/once") {
      if (used.has(q.url)) { r.writeHead(410, { "content-type": "text/html" }); return r.end("used"); }
      used.add(q.url);
      return send("application/zip", ZIP, { "content-disposition": "attachment; filename=once.zip" });
    }
    if (p === "/huge") { r.writeHead(200, { "content-type": "application/octet-stream", "content-length": HUGE, "content-disposition": "attachment" }); return r.write(Buffer.alloc(65536)); }
    r.writeHead(404, { "content-type": "text/html" }); r.end("no");
  };
  http.createServer(serve).listen(8731); http.createServer(serve).listen(8732);
  const wss = new WebSocketServer({ port: 8733, path: "/ext", maxPayload: 64 * 1048576 });
  let sock, nextId = 1; const pending = new Map();
  const connected = new Promise((res) => wss.on("connection", (s) => s.on("message", (d) => {
    const m = JSON.parse(d);
    if (m.type === "hello") { sock = s; s.send(JSON.stringify({ type: "welcome", name: "test" })); res(); }
    if (m.type === "result") { pending.get(m.id)?.(m); pending.delete(m.id); }
  })));
  const call = (action, params = {}) => new Promise((res) => { const id = nextId++; pending.set(id, res); sock.send(JSON.stringify({ type: "call", id, action, params })); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kc-dl-"));
  const ctx = await chromium.launchPersistentContext(dir, { headless: !process.env.HEADFUL, channel: "chromium", args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, "--lang=zh-CN"] });
  let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent("serviceworker");
  await sw.evaluate(() => chrome.storage.local.set({ name: "浏览器1", token: "abc", server: "ws://127.0.0.1:8733/ext" }));
  await connected;

  const check = (what, good, more = "") => { console.log(`${what}: ${good ? "OK" : "FAIL"} ${good ? "" : JSON.stringify(more)}`); if (!good) process.exitCode = 1; };
  const { tabId } = (await call("open", { url: "http://127.0.0.1:8731/" })).result;
  await new Promise((r) => setTimeout(r, 800));
  const snap = (await call("snapshot", { tabId })).result;
  check("snapshot lists content pictures and videos, not icons", JSON.stringify(snap.images?.map((i) => i.name)) === JSON.stringify(["登录图", "别站图", "有大图", "网页造的图", "短片", "盖住的", "只写了大图", "分屏图", "矢量图"]) && snap.images[0].width === 200, snap.images);
  const pic = (name) => snap.images.find((i) => i.name === name).ref;
  const btn = (name) => snap.elements.find((e) => e.name === name).ref;
  const brief = (r) => ({ ...r, result: r.result && { ...r.result, data: r.result.data?.length } });
  const same = async (what, params, want, name, at = "http://127.0.0.1:8731/") => {
    const r = await call("download", { tabId, ...params });
    const got = r.ok && Buffer.from(r.result.data, "base64");
    check(what, r.ok && got.equals(want) && r.result.size === want.length && (name === undefined || r.result.name === name) && r.result.url === at, brief(r));
  };
  await same("a picture behind a login", { ref: pic("登录图") }, SMALL, "pic.png");
  await same("a picture from another site", { ref: pic("别站图") }, SMALL);
  await same("the largest version on offer", { ref: pic("有大图") }, LARGE, "large.png");
  await same("a blob: picture", { ref: pic("网页造的图") }, SMALL, "");
  await same("a video file", { ref: pic("短片") }, VIDEO, "v.mp4");
  await same("an address with the login", { url: "http://127.0.0.1:8731/file.zip" }, ZIP, "文件.zip");
  await same("a link to a file", { ref: btn("看文档") }, Buffer.from("%PDF-1.4 test"), "doc.pdf");
  await same("a button that opens an attachment", { ref: btn("附件下载") }, ZIP, "文件.zip");
  await same("a button whose page builds the file and drops it", { ref: btn("造好就扔") }, LARGE, "成品.png");
  await same("the same with a made-up click event", { ref: btn("用事件点") }, LARGE, "成品.png");
  await same("a button that downloads in a frame", { ref: btn("框里下载") }, ZIP, "文件.zip");
  await same("a button that takes a while", { ref: btn("等一会儿才给") }, LARGE);
  await same("a button that downloads in a new tab", { ref: btn("新窗口下载") }, ZIP, "文件.zip");
  await same("a button that opens a blank tab first", { ref: btn("先开空窗口") }, ZIP, "文件.zip");
  await same("the only version in srcset, larger than the one shown", { ref: pic("只写了大图") }, LARGE, "large.png");
  await same("a download link filled in when pressed", { ref: btn("点了才填") }, LARGE, "成品.png");
  await same("a download link filled in a moment later", { ref: btn("点了过会儿填") }, LARGE, "成品.png");
  await same("a form posted to a new tab", { ref: btn("导出") }, ZIP, "export.zip");
  await same("a form posted to a new tab by code", { ref: btn("代码导出") }, ZIP, "export.zip");
  await same("a link that works once, in a new tab", { ref: btn("一次性链接") }, ZIP, "once.zip");
  await same("a window opened on an address that works once", { ref: btn("一次性窗口") }, ZIP, "once.zip");
  await same("a file built before the press and dropped right after", { ref: btn("早就造好") }, LARGE, "早.png");
  await same("the largest version of the picture in use, not one for other screens", { ref: pic("分屏图") }, LARGE, "large.png");
  await same("a web page handed over as a file", { ref: btn("网页报告") }, Buffer.from("<b>hi</b>"), "报告.html");
  await same("an SVG whose address worked once", { ref: pic("矢量图") }, SVG, "once.svg");
  await same("an empty file", { ref: btn("空文件") }, Buffer.alloc(0), "空.csv");
  await same("a page that starts the download by itself", { ref: btn("稍后开始") }, ZIP, "文件.zip");
  const pick = await call("download", { tabId, ref: btn("先选格式") });
  const popped = (await call("tabs")).result.tabs.find((t) => t.url === "http://127.0.0.1:8731/options");
  check("a page to pick from first gets its tab", !pick.ok && popped?.openerTabId === tabId && pick.error.includes(`tab ${popped.tabId}`), [brief(pick), popped]);
  const zip = (await call("snapshot", { tabId: popped.tabId })).result.elements.find((e) => e.name === "选 zip").ref;
  await same("and the file comes from there", { tabId: popped.tabId, ref: zip }, ZIP, "文件.zip", "http://127.0.0.1:8731/options");
  await call("close", { tabId: popped.tabId });
  await same("a link broken over two lines", { ref: btn("断成两行的文档") }, Buffer.from("%PDF-1.4 test"));
  const strict = (await call("open", { url: "http://127.0.0.1:8731/strict" })).result.tabId;
  const there = (await call("snapshot", { tabId: strict })).result.elements;
  for (const [name, file] of [["导出", "export.zip"], ["代码导出", "export.zip"], ["一次性链接", "once.zip"], ["一次性窗口", "once.zip"]])
    await same(`a page that forbids frames: ${name}`, { tabId: strict, ref: there.find((e) => e.name === name).ref }, ZIP, file, "http://127.0.0.1:8731/strict");
  await same("a page that forbids fetching: a file built before the press", { tabId: strict, ref: there.find((e) => e.name === "早就造好").ref }, Buffer.from("made here"), "早.zip", "http://127.0.0.1:8731/strict");
  await same("a page that forbids fetching: a link to a file it built", { tabId: strict, ref: there.find((e) => e.name === "连着的链接").ref }, Buffer.from("made here"), "连着的.zip", "http://127.0.0.1:8731/strict");
  const heard = (await call("eval", { tabId: strict, expression: "n===1 && [...document.forms].every(f=>f.target==='_blank')" })).result.value;
  check("its own handlers ran once and its forms are as they were", heard === true, heard);
  await call("close", { tabId: strict });
  const two = await Promise.all([call("download", { tabId, ref: btn("造好就扔") }), call("download", { tabId, ref: btn("附件下载") })]);
  check("two at once on one tab: each gets its own file", two.every((r) => r.ok) && Buffer.from(two[0].result.data, "base64").equals(LARGE) && Buffer.from(two[1].result.data, "base64").equals(ZIP), two.map(brief));
  await call("eval", { tabId, expression: "document.getElementById('over').scrollIntoView({block:'center'})" });
  const at = JSON.parse((await call("eval", { tabId, expression: "(()=>{const r=document.getElementById('over').getBoundingClientRect();return JSON.stringify({x:r.x,y:r.y})})()" })).result.value);
  await same("a spot on a covered picture", { x: at.x + 60, y: at.y + 80 }, SMALL, "pic.png");
  await same("a small button on a picture is the button", { x: at.x + 181, y: at.y + 19 }, ZIP, "文件.zip");
  const page = await call("download", { tabId, url: "http://127.0.0.1:8731/" });
  check("a web page is not a file", !page.ok && /web page, not a file/.test(page.error), brief(page));
  const huge = await call("download", { tabId, ref: btn("太大的") });
  check("too big is refused", !huge.ok && /larger than 40 MB/.test(huge.error), brief(huge));
  const none = await call("download", { tabId, ref: btn("什么都不给") });
  check("a button that gives nothing says so", !none.ok && /handed over no file/.test(none.error), brief(none));
  const back = (await call("eval", { tabId, expression: "native[0]===window.open && native[1]===HTMLFormElement.prototype.submit && [...document.forms].every(f=>f.target==='_blank') && !document.querySelector('iframe[name^=k]') && native[2]===URL.createObjectURL && native[3]===HTMLAnchorElement.prototype.click && native[4]===HTMLAnchorElement.prototype.dispatchEvent && Object.hasOwn(HTMLAnchorElement.prototype,'dispatchEvent') && !Object.hasOwn(HTMLAnchorElement.prototype,'click') && !Object.getOwnPropertyNames(window).some(k=>/^k[0-9a-f]{8}$/.test(k))" })).result.value;
  check("the page is put back as it was", back === true, back);
  const tabs = (await call("tabs")).result.tabs;
  check("no empty tab left behind, the page is still there", tabs.length === 1 && tabs[0].url === "http://127.0.0.1:8731/", tabs);
  await ctx.close();
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit();
})().catch((e) => { console.error(e); process.exit(1); });
