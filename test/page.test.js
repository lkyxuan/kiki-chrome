// The injected functions must not reference anything outside their own body:
// Chrome serialises them with Function.prototype.toString.
import test from "node:test";
import assert from "node:assert/strict";
import * as page from "../src/page.js";
import * as bar from "../src/bar.js";
import { mousePath } from "../src/protocol.js";

test("injected functions are self-contained", () => {
  for (const [name, fn] of Object.entries({ ...page, ...bar })) {
    const rebuilt = new Function(`return (${fn.toString()})`)();
    assert.equal(typeof rebuilt, "function", name);
  }
});

test("snapshot lists custom-element buttons (shadow-DOM label, style ignored, inline pieces joined, hidden text skipped) in page order, skips containers and plain ones", async (t) => {
  let chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch {
    return t.skip("playwright not installed");
  }
  const browser = await chromium.launch().catch(() => undefined);
  if (!browser) return t.skip("no chromium");
  try {
    const p = await browser.newPage();
    await p.setContent(`<input placeholder="标题">
      <x-tab style="cursor:pointer;display:inline-block">上传图文</x-tab>
      <xhs-publish-btn style="cursor:pointer;display:inline-block;width:80px;height:30px"></xhs-publish-btn>
      <x-wrap style="cursor:pointer;display:block"><button>inner</button></x-wrap>
      <x-plain style="display:block">not clickable</x-plain>
      <x-card style="cursor:pointer;display:inline-block"></x-card>`);
    await p.evaluate(() => (document.querySelector("xhs-publish-btn").attachShadow({ mode: "open" }).innerHTML = "<style>:host{display:inline-block;padding:4px 12px;border-radius:8px;background:#ff2442;color:#fff}</style><span>发</span><span>布</span><span hidden>Publishing, please wait</span><span style=\"visibility:hidden\">loading</span>"));
    await p.evaluate(() => (document.querySelector("x-card").attachShadow({ mode: "open" }).innerHTML = "<div>Save</div><div>Draft</div>"));
    const r = await p.evaluate(`(${page.snapshotPage.toString()})(500)`);
    assert.deepEqual(r.elements.map((e) => [e.role, e.name]), [["textbox", "标题"], ["button", "上传图文"], ["button", "发布"], ["button", "inner"], ["button", "Save Draft"]]);
    const loc = await p.evaluate(`(${page.locate.toString()})(3)`);
    assert.equal(loc.name, "发布", "describe sees the shadow label, so Kiki's publish check fires");
  } finally {
    await browser.close();
  }
});

async function withPage(t, html, fn) {
  let chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch {
    return t.skip("playwright not installed");
  }
  const browser = await chromium.launch().catch(() => undefined);
  if (!browser) return t.skip("no chromium");
  try {
    const p = await browser.newPage();
    await p.setContent(html);
    await fn(p);
  } finally {
    await browser.close();
  }
}

test("snapshot lists plain-div buttons (outermost pointer only) and buttons inside open shadow roots; skips huge pointer sections", async (t) => {
  await withPage(
    t,
    `<div class="bar"><div class="submit" style="cursor:pointer;display:inline-block;padding:6px"><span>发布</span></div>
      <div style="cursor:pointer;display:inline-block"></div></div>
     <x-host style="display:block"></x-host>
     <div style="cursor:pointer;position:fixed;inset:0;z-index:-1">whole page</div>`,
    async (p) => {
      await p.evaluate(() => (document.querySelector("x-host").attachShadow({ mode: "open" }).innerHTML = "<div><button>暂存离开</button></div>"));
      const r = await p.evaluate(`(${page.snapshotPage.toString()})(500)`);
      assert.deepEqual(r.elements.map((e) => [e.role, e.name]), [["button", "发布"], ["button", "暂存离开"]]);
      const loc = await p.evaluate(`(${page.locate.toString()})(2)`);
      assert.equal(loc.name, "暂存离开", "refs reach into the shadow root");
    },
  );
});

test("findText finds a button by its words: exact over partial, the clickable ancestor, the one not covered, shadow DOM included", async (t) => {
  await withPage(
    t,
    `<a href="#n">发布笔记</a>
     <div id="hidden-under" style="position:fixed;left:0;top:200px;width:100px;height:40px;cursor:pointer">发布</div>
     <div style="position:fixed;left:0;top:200px;width:300px;height:100px;background:#fff;z-index:2">pop-up</div>
     <div id="real" style="cursor:pointer;display:inline-block;margin-top:400px;padding:8px 20px"><span>发布</span></div>
     <xhs-btn style="display:inline-block;cursor:pointer"></xhs-btn>`,
    async (p) => {
      await p.evaluate(() => (document.querySelector("xhs-btn").attachShadow({ mode: "open" }).innerHTML = "<span>确认</span>"));
      const snap = await p.evaluate(`(${page.snapshotPage.toString()})(500)`);
      const r = await p.evaluate(`(${page.findText.toString()})("发布")`);
      assert.equal(r.ref, snap.elements.length + 1, "new ref goes after the snapshot's");
      assert.equal(r.name, "发布");
      const loc = await p.evaluate(`(${page.locate.toString()})(${r.ref})`);
      assert.equal(loc.tag, "div");
      assert.equal(await p.evaluate((ref) => globalThis.__kikiRefs[ref].deref().id, r.ref), "real", "the covered one and the span inside lose to the clickable div on top");
      const s = await p.evaluate(`(${page.findText.toString()})("确认")`);
      assert.equal(s.tag, "xhs-btn", "a word in a web component's shadow root points at the component");
      const part = await p.evaluate(`(${page.findText.toString()})("笔记")`);
      assert.equal(part.tag, "a");
      const none = await p.evaluate(`(${page.findText.toString()})("没有这个")`);
      assert.match(none.error, /nothing on the page/);
    },
  );
});

test("a custom-element button stays listed inside a pointer container that has a native button (the container isn't listed)", async (t) => {
  await withPage(t, `<div style="cursor:pointer"><button>Other</button><x-tab style="display:inline-block">Publish</x-tab></div>`, async (p) => {
    const r = await p.evaluate(`(${page.snapshotPage.toString()})(500)`);
    assert.deepEqual(r.elements.map((e) => e.name), ["Other", "Publish"]);
  });
});

test("upload marking reaches a file input inside an open shadow root, and unmark clears it", async (t) => {
  await withPage(t, `<x-up style="display:block"></x-up>`, async (p) => {
    await p.evaluate(() => (document.querySelector("x-up").attachShadow({ mode: "open" }).innerHTML = `<input type="file" accept="image/*">`));
    const r = await p.evaluate(`(${page.snapshotPage.toString()})(500)`);
    const ref = r.elements.find((e) => e.role === "file").ref;
    await p.evaluate(`(${page.markRef.toString()})(${ref}, "data-ktest")`);
    assert.equal(await p.evaluate(`${page.deepQuery("data-ktest")}?.type`), "file");
    await p.evaluate(`(${page.unmarkRef.toString()})("data-ktest")`);
    assert.equal(await p.evaluate(page.deepQuery("data-ktest")), null);
  });
});

test("findText doesn't climb to a pointer toolbar that also holds other controls", async (t) => {
  await withPage(t, `<div id="bar" style="cursor:pointer"><div id="pub" style="display:inline-block;padding:4px">Publish</div><button>Other</button></div>`, async (p) => {
    const r = await p.evaluate(`(${page.findText.toString()})("Publish")`);
    assert.equal(await p.evaluate((ref) => globalThis.__kikiRefs[ref].deref().id, r.ref), "pub");
  });
});

test("pointInfo says what sits at a screenshot spot: through open shadow roots up to the clickable thing; a closed web component reads as itself", async (t) => {
  await withPage(
    t,
    `<style>body{margin:0}</style>
     <div style="height:40px"><button id="b" style="width:100px;height:40px"><span>发布</span></button></div>
     <x-open style="display:block;height:40px"></x-open>
     <div><button>Save draft</button><x-closed style="display:block;width:80px;height:40px;cursor:pointer"></x-closed></div>`,
    async (p) => {
      await p.evaluate(() => (document.querySelector("x-open").attachShadow({ mode: "open" }).innerHTML = "<div role=button style=\"height:40px\">暂存离开</div>"));
      await p.evaluate(() => (document.querySelector("x-closed").attachShadow({ mode: "closed" }).innerHTML = "<div style=\"height:40px\">发布</div>"));
      const at = (x, y) => p.evaluate(`(${page.pointInfo.toString()})(${x}, ${y})`);
      const b = await at(30, 20);
      assert.deepEqual([b.tag, b.name], ["button", "发布"], "the span inside climbs to its button");
      const o = await at(30, 60);
      assert.deepEqual([o.tag, o.name], ["div", "暂存离开"], "looks inside an open shadow root");
      const c = await p.evaluate(`(${page.pointInfo.toString()})(...(() => { const r = document.querySelector("x-closed").getBoundingClientRect(); return [r.left + 10, r.top + 10]; })())`);
      assert.equal(c.tag, "x-closed", "a closed one is only its host; Kiki asks before clicking an unnamed spot");
      assert.equal(c.name, "", "never borrows the neighbouring button's words");
      assert.ok(c.vw > 0 && c.vh > 0);
    },
  );
});

test("putFiles puts sent bytes on a file input as real files and fires change", async (t) => {
  await withPage(t, `<input type="file" multiple><div id="out"></div>`, async (p) => {
    await p.evaluate(() => {
      const i = document.querySelector("input");
      globalThis.__kikiRefs = [, new WeakRef(i), new WeakRef(document.getElementById("out"))];
      i.addEventListener("change", async () => (document.getElementById("out").textContent = [...i.files].map((f) => `${f.name}:${f.type}:${f.size}`).join(",")));
    });
    const r = await p.evaluate(`(${page.putFiles.toString()})(1, [{ name: "a.png", type: "image/png", data: "iVBORw0K" }, { name: "b.txt", data: "aGk=" }])`);
    assert.deepEqual(r, { ok: true, count: 2 });
    assert.equal(await p.textContent("#out"), "a.png:image/png:6,b.txt:application/octet-stream:2");
    const bad = await p.evaluate(`(${page.putFiles.toString()})(2, [])`);
    assert.match(bad.error, /not a file input/);
  });
});

const POPUP = `<style>body{margin:0}#home,#pop{padding:20px}[contenteditable]{height:40px;width:300px}</style>
  <div id="home"><div contenteditable="true" role="textbox" aria-label="Post text" id="behind"></div><button>Post</button></div>
  <div style="position:fixed;inset:0;background:rgba(0,0,0,.4)"><div id="pop" style="position:absolute;top:200px;left:50px;background:#fff">
    <div contenteditable="true" role="textbox" aria-label="Post text" id="front"></div><button>Post</button></div></div>`;

test("snapshot says which of two same-named boxes is behind a pop-up and which one has the cursor", async (t) => {
  await withPage(t, POPUP, async (p) => {
    await p.focus("#front");
    const r = await p.evaluate(`(${page.snapshotPage.toString()})(500)`);
    assert.deepEqual(r.elements.map((e) => [e.name, !!e.covered, !!e.focused]), [["Post text", true, false], ["Post", true, false], ["Post text", false, true], ["Post", false, false]]);
  });
});

test("snapshot: a floating label or placeholder over its own box is not a cover; off-screen boxes are not called covered", async (t) => {
  await withPage(
    t,
    `<div style="position:relative;width:300px"><div contenteditable="true" role="textbox" aria-label="Body" style="height:40px"></div><div style="position:absolute;inset:0">What's happening?</div></div>
     <div style="position:relative;width:300px"><input id="a" style="width:100%;height:40px"><label for="a" style="position:absolute;inset:0">Title</label></div>
     <div style="height:3000px"></div><textarea aria-label="Far"></textarea>`,
    async (p) => {
      const r = await p.evaluate(`(${page.snapshotPage.toString()})(500)`);
      assert.deepEqual(r.elements.filter((e) => e.covered).map((e) => e.name), []);
    },
  );
});

test("snapshot: a backdrop or pop-up right next to a box under the same short parent still covers it", async (t) => {
  for (const pop of [`<div style="position:fixed;inset:0"></div>`, `<div style="position:fixed;top:0;left:0;width:500px;height:300px"><p style="position:absolute;margin:0;top:12px;left:20px;width:80px;height:20px">Hi</p></div>`])
    await withPage(t, `<body style="margin:0"><input aria-label="Name" style="display:block;width:120px;height:40px">${pop}</body>`, async (p) => {
      const r = await p.evaluate(`(${page.snapshotPage.toString()})(500)`);
      assert.deepEqual(r.elements.map((e) => [e.name, !!e.covered]), [["Name", true]]);
    });
});

test("cursorCheck: stops when the cursor leaves the box, lets a swapped box and a code field go on", async (t) => {
  const check = (p, ...a) => p.evaluate(`(${page.cursorCheck.toString()})(${a.map((x) => JSON.stringify(x)).join(",")})`);
  await withPage(t, POPUP + `<button id="out">Messages</button><input id="c1" maxlength="1"><input id="c2" maxlength="1">`, async (p) => {
    await p.focus("#front");
    assert.deepEqual(await check(p, true, null), { ok: true });
    assert.deepEqual(await check(p, false, null), { ok: true });
    await p.evaluate(() => document.activeElement.blur());
    assert.equal((await check(p, false, null)).ok, false, "in no box: keys would be shortcuts");
    await p.evaluate(() => document.querySelector("#out").focus());
    assert.deepEqual(await check(p, false, null), { ok: false, now: "Messages" });
    await p.focus("#behind");
    assert.equal((await check(p, false, null)).ok, false, "another editor, ours is still there");
    // the page swaps the editor for a new one
    await p.focus("#front");
    await p.evaluate(() => { const o = document.querySelector("#front"), n = o.cloneNode(); o.replaceWith(n); n.focus(); });
    assert.equal((await check(p, false, null)).ok, true);
    // one-character boxes hand the cursor on
    await p.focus("#c1");
    await check(p, true, null);
    await p.focus("#c2");
    assert.equal((await check(p, false, null)).ok, true);
    // clicked a box but the cursor went nowhere
    await p.evaluate(() => document.activeElement.blur());
    const r = await p.evaluate(`(${page.snapshotPage.toString()})(500)`);
    assert.equal((await check(p, true, r.elements[0].ref)).ok, false);
    // the click was swallowed and the cursor is still in another box: that one must not be cleared
    const front = r.elements.find((e) => e.ref !== r.elements[0].ref && e.tag === r.elements[0].tag);
    await p.evaluate((n) => globalThis.__kikiRefs[n].deref().focus(), front.ref);
    await check(p, "before", null);
    assert.equal((await check(p, true, r.elements[0].ref)).ok, false);
    assert.equal((await check(p, true, front.ref)).ok, true, "it was already in the box we want");
    // the click opened a search window and put the cursor there: the page's doing, go on
    await p.focus("#c1");
    assert.equal((await check(p, true, r.elements[0].ref)).ok, true);
    await p.evaluate(() => document.activeElement.blur());
    // nothing to judge by at the start: never stops
    assert.equal((await check(p, true, null)).ok, true);
    assert.equal((await check(p, false, null)).ok, true);
    // a whole new page
    await p.evaluate(() => { delete globalThis.__kikiCursor; });
    assert.equal((await check(p, false, null)).ok, false);
  });
});

test("finds Cloudflare's check: the whole page, a box in a form, passed or not, covered; leaves other pages alone", (t) =>
  withPage(t, "", async (p) => {
    await p.route("https://challenges.cloudflare.com/**", (r) => r.fulfill({ contentType: "text/html", body: "box" }));
    const see = async (html) => {
      await p.setContent(html);
      return p.evaluate(`(${page.findChallenge.toString()})(false)`);
    };
    const frame = (style = "width:300px;height:65px") => `<iframe src="https://challenges.cloudflare.com/x" style="${style}"></iframe>`;
    const form = (value, more = "") => `<div><div><template shadowrootmode="open">${frame()}</template></div><input type="hidden" name="cf-turnstile-response" value="${value}"></div>${more}`;
    assert.equal(await see("<p>Just a moment...</p><iframe src='about:blank'></iframe>"), null, "the words alone don't count");
    assert.equal(await see("<script>window.__CF$cv$params={r:1}</script>"), null, "Cloudflare's script on an ordinary page");
    assert.equal(await see(frame("width:0;height:0")), null, "an invisible one has nothing to press");
    assert.deepEqual(await see("<script>window._cf_chl_opt={}</script>"), { kind: "page", passed: false }, "whole page, box not there yet");
    assert.equal((await see(`<script>window._cf_chl_opt={}</script>${form("token")}`)).passed, false, "over only when the page goes away");
    const open = await see(form(""));
    assert.deepEqual([open.kind, open.passed, open.covered], ["widget", false, false]);
    assert.equal((await see(form("token"))).passed, true);
    assert.equal((await see(frame())).passed, null, "no answer on the page");
    assert.equal((await see(form("", '<div style="position:fixed;inset:0"></div>'))).covered, true);
  }));

test("the resting mouse goes a short way off, keeps off links all the way, and stays on a button it rests on", (t) =>
  withPage(t, "", async (p) => {
    const ask = (from, paths) => p.evaluate(`(${page.driftSpot.toString()})(${JSON.stringify(from)}, ${JSON.stringify(paths)})`);
    const step = (from, to) => Math.hypot(to.x - from.x, to.y - from.y);
    const LINK = '<a href="#" style="position:absolute;left:0;top:300px;width:100%;height:60px">link</a>';
    await p.setContent(`<body style="margin:0;height:3000px">${LINK}<button style="position:absolute;left:500px;top:500px;width:100px;height:40px">menu</button>`);
    const tag = (at) => p.evaluate(({ x, y }) => document.elementFromPoint(x, y).tagName, at);
    for (const at of [null, { x: 600, y: 250 }, { x: 5000, y: 5000 }]) {
      const { from, to } = await ask(at);
      assert.equal(to.length, 8);
      for (const s of to) {
        assert.ok(!["A", "BUTTON"].includes(await tag(s)));
        assert.ok(step(from, s) >= 3 && step(from, s) <= 141 && s.y >= 64, JSON.stringify(s));
      }
    }
    // a straight line passes above the link, but the curve the mouse takes dips into it
    const from = { x: 200, y: 290 }, dips = mousePath(from, { x: 340, y: 290 }, () => 0.99), away = mousePath(from, { x: 340, y: 200 }, () => 0.5);
    assert.ok(dips.some((pt) => pt.y > 300));
    assert.equal((await ask(from, [dips, away])).path, 1);
    assert.equal((await ask(from, [dips])).path, -1);
    const onButton = { x: 502, y: 538 }, held = await ask(onButton);
    assert.ok(held.to.length > 0);
    for (const s of held.to) assert.equal(await tag(s), "BUTTON");
    assert.equal((await ask(onButton, [[{ x: 502, y: 545 }, { x: 510, y: 530 }], [{ x: 510, y: 530 }]])).path, 1, "leaving it on the way counts too");
    await p.setContent('<a href="#" style="position:fixed;inset:0">everything is a link</a>');
    const full = await ask(null);
    assert.ok(full.to.length > 0, "still moves");
    // frames can't be looked into: not entered, and only the smallest moves inside one
    await p.setContent('<body style="margin:0"><iframe srcdoc="<a href=#>x</a>" style="position:absolute;left:0;top:300px;width:600px;height:300px;border:0"></iframe>');
    assert.equal((await ask({ x: 300, y: 250 }, [[{ x: 300, y: 320 }], [{ x: 300, y: 240 }]])).path, 1);
    const inFrame = await ask({ x: 300, y: 450 });
    assert.ok(inFrame.to.length > 0 && inFrame.to.every((s) => step(inFrame.from, s) < 9));
    // a button made of a custom element: what is inside its shadow root is still that button
    await p.setContent('<x-b role="button" style="position:absolute;left:300px;top:300px"><template shadowrootmode="open"><div style="width:200px;height:60px">menu</div></template></x-b>');
    await p.evaluate(() => { const b = document.querySelector("x-b"); if (!b.shadowRoot) b.attachShadow({ mode: "open" }).innerHTML = '<div style="width:200px;height:60px">menu</div>'; });
    assert.equal((await ask({ x: 400, y: 250 }, [[{ x: 400, y: 330 }], [{ x: 400, y: 240 }]])).path, 1, "not onto it");
    assert.equal((await ask({ x: 400, y: 330 }, [[{ x: 400, y: 250 }], [{ x: 410, y: 330 }]])).path, 1, "nor off it");
    // a control too small to move on: no spot at all rather than off it
    await p.setContent('<button style="position:absolute;left:199px;top:199px;width:2px;height:2px;padding:0;border:0"></button>');
    const small = await ask({ x: 200, y: 200 });
    for (const s of small.to) assert.equal(await tag(s), "BUTTON");
    assert.equal((await ask({ x: 200, y: 200 }, small.to.map((s) => mousePath({ x: 200, y: 200 }, s, () => 0.99)).concat([[{ x: 203, y: 202 }]]))).path, -1);
  }));
