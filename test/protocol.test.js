import test from "node:test";
import assert from "node:assert/strict";
import { CHALLENGE_AGAIN_MS, CHALLENGE_AUTO_MS, CHALLENGE_PRESSES, challengeStep, ACTIONS, MAX_OPENER_DEPTH, backoff, closeMeansStop, openerPath, hello, keyEvent, looksLikePublish, newInstallId, parseCall, validName } from "../src/protocol.js";

test("browser names: letters in any script, digits, - and _", () => {
  assert.ok(validName("推特-品牌号"));
  assert.ok(validName("x_brand-2"));
  assert.ok(!validName(""));
  assert.ok(!validName("has space"));
  assert.ok(!validName("a/b"));
  assert.ok(!validName("x".repeat(41)));
  assert.ok(!validName("constructor"));
  assert.ok(!validName("__proto__"));
});

test("parseCall accepts a good call", () => {
  const c = parseCall(JSON.stringify({ type: "call", id: 7, action: "click", params: { tabId: 3, ref: 12 } }));
  assert.deepEqual(c, { id: 7, action: "click", params: { tabId: 3, ref: 12 } });
});

test("parseCall rejects what would be unsafe or ambiguous", () => {
  assert.throws(() => parseCall("{"), /bad JSON/);
  assert.throws(() => parseCall({ type: "call", id: 1, action: "rm" }), /unknown action/);
  assert.throws(() => parseCall({ type: "call", id: 1, action: "click", params: { ref: 1 } }), /needs tabId/);
  assert.throws(() => parseCall({ type: "call", id: 1, action: "open", params: {} }), /needs url/);
  assert.throws(() => parseCall({ type: "call", id: 1, action: "open", params: { url: "file:///etc/passwd" } }), /http/);
  assert.throws(() => parseCall({ type: "call", id: 1, action: "open", params: { url: "javascript:alert(1)" } }), /http/);
  assert.throws(() => parseCall({ type: "call", id: 1, action: "upload", params: { tabId: 1, ref: 2, files: ["rel.png"] } }), /absolute/);
  assert.throws(() => parseCall({ type: "call", action: "tabs" }), /missing id/);
});

test("every action that needs a tab says so", () => {
  for (const [name, spec] of Object.entries(ACTIONS)) {
    if (["tabs", "open", "admin.stop", "admin.tabs"].includes(name)) assert.equal(spec.tab, false);
    else assert.equal(spec.tab, true, name);
  }
});

test("closing a tab means stop only when Kiki was working in it, didn't close it itself, and no page popped it up", () => {
  const now = 1_000_000;
  const tab = { byKiki: false, running: 0, lastUsed: now - 5_000, path: [] };
  assert.equal(closeMeansStop(tab, now), true);
  assert.equal(closeMeansStop({ ...tab, path: undefined }, now), true); // a Kiki tab from before Chrome restarted
  assert.equal(closeMeansStop({ ...tab, lastUsed: now - 60_000 }, now), false); // an old page, not in use
  assert.equal(closeMeansStop({ ...tab, lastUsed: now - 60_000, running: 1 }, now), true); // one long typing
  assert.equal(closeMeansStop({ ...tab, lastUsed: undefined }, now), false); // the user's own tab
  assert.equal(closeMeansStop({ ...tab, byKiki: true }, now), false);
  assert.equal(closeMeansStop({ ...tab, path: [7] }, now), false); // a login popup closes itself
});

test("hello says so while stopped, and nothing otherwise", () => {
  assert.equal(JSON.parse(JSON.stringify(hello({ version: "1", install: "x", stopped: true }))).stopped, true);
  assert.equal("stopped" in JSON.parse(JSON.stringify(hello({ version: "1", install: "x", stopped: false }))), false);
});

test("backoff doubles up to 30s", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 10].map(backoff), [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
});

test("keyEvent: named keys, letters, shortcuts", () => {
  assert.deepEqual(keyEvent("Enter"), { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 0, text: "\r" });
  assert.equal(keyEvent("shift+Tab").modifiers, 8);
  const sa = keyEvent("cmd+a");
  assert.equal(sa.modifiers, 4);
  assert.deepEqual(sa.commands, ["selectAll"]);
  assert.equal(sa.text, undefined);
  assert.equal(keyEvent("b").text, "b");
  assert.equal(keyEvent("7").code, "Digit7");
  assert.throws(() => keyEvent("hyper+a"), /modifier/);
  assert.throws(() => keyEvent("F99"), /unknown key/);
});

test("publish buttons are recognised, long text is not", () => {
  for (const w of ["发布", "发送", "Post", "Reply", "发布笔记", "立即发布"]) assert.ok(looksLikePublish(w), w);
  for (const w of ["", "首页", "Posts you liked and everything else that goes on", "Following"]) assert.ok(!looksLikePublish(w), w);
});

import { STEP_ROUND_TRIP_MS, TYPING_BUDGET_MS, charKeyEvent, clickPoint, mousePath, typingPlan } from "../src/protocol.js";

const seeded = (seed = 1) => () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

const joined = (plan) => plan.map((s) => (s.kind === "newline" ? "\n" : s.ch ?? s.text)).join("");

test("typing: ASCII key by key, other text in small runs, newline a step of its own", () => {
  const plan = typingPlan("Hi 你好世界\nok+", seeded());
  assert.equal(joined(plan), "Hi 你好世界\nok+");
  assert.equal(plan.filter((s) => s.kind === "newline").length, 1);
  assert.deepEqual(plan.filter((s) => s.kind === "key").map((s) => s.ch), ["H", "i", " ", "o", "k", "+"]);
  for (const s of plan.filter((s) => s.kind === "insert")) assert.ok([...s.text].length <= 3, s.text);
  assert.ok(plan.every((s) => s.wait >= 30));
});

test("typing: no insert ever carries a newline (即刻's Lexical drops it and loses the caret); CRLF is one break", () => {
  for (const text of ["第一段，接着想。\n\n第二段 https://a.cn/x 工。\n第三行", "长".repeat(2000) + "\n\n" + "文".repeat(2000), "a\r\nb\rc"]) {
    const plan = typingPlan(text, seeded(3));
    assert.ok(plan.every((s) => s.kind === "newline" || !/[\r\n]/.test(s.ch ?? s.text)), text.slice(0, 20));
    assert.equal(joined(plan), text.replace(/\r\n?/g, "\n"));
  }
});

test("typing: many short lines still fit the time budget (pauses shrink, nothing lost)", () => {
  for (const text of ["a\n".repeat(1000), "好\n\n".repeat(600), "line one\n".repeat(400)]) {
    const plan = typingPlan(text, seeded(7));
    assert.equal(joined(plan), text);
    const ms = plan.reduce((n, s) => n + s.wait + (s.hold ?? 0) + STEP_ROUND_TRIP_MS, 0);
    assert.ok(ms <= TYPING_BUDGET_MS, `${ms} ms`);
  }
});

test("typing: long text still fits the time budget and loses nothing", () => {
  for (const text of ["字".repeat(5000), "a".repeat(3000), "mix 混合 ".repeat(400), ("段落，接着想。".repeat(20) + "\n\n").repeat(40)]) {
    const plan = typingPlan(text, seeded(7));
    assert.equal(joined(plan), text);
    assert.ok(plan.length * 120 <= TYPING_BUDGET_MS + 120 * 3, `${plan.length} steps`);
  }
});

test("charKeyEvent: '+' is a character, capitals hold shift", () => {
  assert.equal(charKeyEvent("+").text, "+");
  assert.deepEqual([charKeyEvent("A").modifiers, charKeyEvent("A").code], [8, "KeyA"]);
  assert.equal(charKeyEvent(" ").code, "Space");
});

test("mouse path: curved, several steps, ends exactly on target", () => {
  const pts = mousePath({ x: 10, y: 10 }, { x: 410, y: 310 }, seeded(3));
  assert.ok(pts.length >= 6 && pts.length <= 25);
  assert.deepEqual([pts.at(-1).x, pts.at(-1).y], [410, 310]);
  // not a straight line: some middle point is off the direct segment
  const off = pts.slice(1, -1).some((p) => Math.abs((p.y - 10) / 300 - (p.x - 10) / 400) > 0.02);
  assert.ok(off);
  assert.deepEqual(mousePath({ x: 5, y: 5 }, { x: 5, y: 6 }), [{ x: 5, y: 6, wait: 0 }]);
});

test("click point stays inside the element's middle", () => {
  for (let i = 0; i < 50; i++) {
    const p = clickPoint({ x: 100, y: 50, w: 80, h: 20 });
    assert.ok(Math.abs(p.x - 100) <= 16 && Math.abs(p.y - 50) <= 4);
  }
});

test("click point on an element taller than the window stays on screen", () => {
  for (let i = 0; i < 50; i++) {
    const p = clickPoint({ x: 400, y: 300, w: 600, h: 3000, vw: 1200, vh: 600 });
    assert.ok(p.y >= 0 && p.y <= 600, String(p.y));
    assert.ok(Math.abs(p.y - 300) <= 120);
  }
});

test("hello: sends only what is set, so Kiki can tell approve / key / pairing code apart", () => {
  const ask = JSON.parse(JSON.stringify(hello({ token: "", name: "", version: "0.1.3", key: "", install: "abcdefgh12" })));
  assert.deepEqual(ask, { type: "hello", protocol: 2, version: "0.1.3", install: "abcdefgh12" });
  const keyed = JSON.parse(JSON.stringify(hello({ name: "浏览器1", version: "0.1.3", key: "k", install: "abcdefgh12" })));
  assert.equal(keyed.key, "k");
  assert.equal(keyed.token, undefined);
});

test("install ids are random and fit what Kiki accepts", () => {
  const a = newInstallId();
  assert.match(a, /^[A-Za-z0-9_-]{8,64}$/);
  assert.notEqual(a, newInstallId());
});

test("click and describe take a ref or a screenshot spot; upload blobs are checked", () => {
  assert.deepEqual(parseCall({ type: "call", id: 1, action: "click", params: { tabId: 3, x: 120, y: 40 } }).params, { tabId: 3, x: 120, y: 40 });
  assert.ok(parseCall({ type: "call", id: 1, action: "describe", params: { tabId: 3, x: 1, y: 2 } }));
  assert.throws(() => parseCall({ type: "call", id: 1, action: "click", params: { tabId: 3 } }), /needs ref, or x and y/);
  assert.throws(() => parseCall({ type: "call", id: 1, action: "click", params: { tabId: 3, x: 5 } }), /needs ref, or x and y/);
  assert.throws(() => parseCall({ type: "call", id: 1, action: "click", params: { tabId: 3, x: -1, y: 5 } }), /on the screenshot/);
  assert.throws(() => parseCall({ type: "call", id: 1, action: "upload", params: { tabId: 3, ref: 1, files: ["/a"], blobs: [{ name: "a" }] } }), /blobs/);
});

test("openerPath: nearest opener first, kept when a middle page is gone", () => {
  assert.deepEqual(openerPath(undefined), []);
  assert.deepEqual(openerPath(5), [5]);
  // 7 was popped up by 5, which came from 3: a page 7 opens remembers all of them even after 7 closes itself
  assert.deepEqual(openerPath(7, { 7: [5, 3] }), [7, 5, 3]);
  const deep = Object.fromEntries([...Array(30).keys()].map((i) => [i + 1, [...Array(i + 1).keys()].reverse()]));
  assert.equal(openerPath(30, deep).length, MAX_OPENER_DEPTH);
});

test("a Cloudflare check: wait first, press twice at most, then the user", () => {
  const box = { x: 1, y: 1, w: 9, h: 9 };
  const step = (o) => challengeStep({ seen: { kind: "page", passed: false, box }, presses: 0, since: 0, now: CHALLENGE_AUTO_MS, end: 60_000, ...o });
  assert.equal(step({ now: CHALLENGE_AUTO_MS - 1 }), "wait", "it may pass by itself");
  assert.equal(step({}), "press");
  assert.equal(step({ seen: { kind: "page", passed: false } }), "wait", "no box to press yet");
  assert.equal(step({ presses: 1, now: CHALLENGE_AGAIN_MS - 1 }), "wait", "give the press time");
  assert.equal(step({ presses: 1, now: CHALLENGE_AGAIN_MS }), "press");
  assert.equal(step({ presses: CHALLENGE_PRESSES, now: CHALLENGE_AGAIN_MS }), "needs_user");
  assert.equal(step({ seen: { kind: "widget", passed: false, box, covered: true } }), "needs_user", "something lies over it");
  assert.equal(step({ seen: { kind: "page", passed: false }, now: 60_000 }), "needs_user", "out of time");
});

test("a Cloudflare check: how it ended", () => {
  const step = (o) => challengeStep({ presses: 1, since: 0, now: CHALLENGE_AGAIN_MS, end: 60_000, ...o });
  assert.equal(step({ seen: { kind: "widget", passed: true } }), "passed");
  assert.equal(step({ gone: 1 }), "wait", "may be the page between two loads");
  assert.equal(step({ gone: 2 }), "passed");
  assert.equal(step({ gone: 0, now: 60_000 }), "needs_user", "a page that never finishes loading");
  assert.equal(step({ seen: { kind: "widget", passed: null } }), "clicked", "pressed, and the page keeps no answer we can see");
});

test("download needs something to download: ref, a spot, or an address", async () => {
  const { parseCall } = await import("../src/protocol.js");
  const call = (params) => parseCall({ type: "call", id: 1, action: "download", params: { tabId: 1, ...params } });
  assert.throws(() => call({}), /needs ref, or x and y, or url/);
  assert.throws(() => call({ url: "file:///etc/passwd" }), /http/);
  for (const p of [{ ref: 3 }, { x: 1, y: 2 }, { url: "https://a.com/b.png" }]) assert.equal(call(p).action, "download");
});

test("isFile: attachments and anything that isn't a web page; never an error or a redirect", async () => {
  const { isFile } = await import("../src/protocol.js");
  assert.equal(isFile(200, "image/png", ""), true);
  assert.equal(isFile(200, "text/html", "attachment; filename=a.html"), true);
  assert.equal(isFile(200, "text/html; charset=utf-8", ""), false);
  assert.equal(isFile(200, "", ""), false);
  assert.equal(isFile(302, "application/zip", "attachment"), false);
  assert.equal(isFile(403, "application/json", ""), false);
});

test("fileName: what the site calls it, else the end of the address, else nothing", async () => {
  const { fileName } = await import("../src/protocol.js");
  assert.equal(fileName("https://a.com/x", "attachment; filename=\"a \\\"b\\\".png\""), 'a "b".png');
  assert.equal(fileName("https://a.com/x", "attachment; filename=x.zip; filename*=UTF-8''%E6%96%87.zip"), "文.zip");
  assert.equal(fileName("https://a.com/x", "attachment; filename=%zz.zip"), "%zz.zip");
  assert.equal(fileName("https://a.com/d/pic%201.webp?x=1"), "pic 1.webp");
  assert.equal(fileName("https://chatgpt.com/backend-api/estuary/content?id=file_1"), "");
  assert.equal(fileName("blob:https://a.com/1-2"), "");
});
