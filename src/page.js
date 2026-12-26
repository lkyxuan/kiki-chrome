// Functions injected into pages with chrome.scripting.executeScript.
// Each one must be self-contained: Chrome serialises the function body, so no imports or outer variables.

/**
 * List what the model can act on. Remembers each element in the extension's isolated world
 * (invisible to the page's own scripts) so later actions can find it again; nothing is written into the page.
 */
export function snapshotPage(maxText) {
  const SEL = [
    "a[href]", "button", "input:not([type=hidden])", "textarea", "select", "summary", "label[for]",
    "[role=button]", "[role=link]", "[role=textbox]", "[role=checkbox]", "[role=radio]", "[role=switch]",
    "[role=tab]", "[role=menuitem]", "[role=option]", "[role=combobox]", "[contenteditable=''], [contenteditable=true]",
  ].join(",");
  // pages snapshotted by v0.1.x still carry the old marker attribute
  for (const el of document.querySelectorAll("[data-kiki-ref]")) el.removeAttribute("data-kiki-ref");
  const refs = [];
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const st = getComputedStyle(el);
    return st.visibility !== "hidden" && st.display !== "none" && Number(st.opacity) > 0.05;
  };
  const clean = (s, n = 80) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);
  const roleOf = (el) => {
    const r = el.getAttribute("role");
    if (r) return r;
    const t = el.tagName.toLowerCase();
    if (t === "a") return "link";
    if (t === "input") return el.type === "checkbox" || el.type === "radio" || el.type === "file" ? el.type : "textbox";
    if (t === "textarea" || el.isContentEditable) return "textbox";
    if (t === "select") return "select";
    return t === "summary" || t === "label" ? t : "button";
  };
  // visible text of a shadow root: skip <style>/<script>/<template>, whose text isn't rendered
  const shadowText = (el) => {
    if (!el.shadowRoot) return "";
    const w = document.createTreeWalker(el.shadowRoot, NodeFilter.SHOW_TEXT);
    // join inline pieces as-is ("发"+"布"), put a space only between block-level pieces
    const inl = (e) => !e || getComputedStyle(e).display.startsWith("inline");
    let out = "", prev;
    for (let t = w.nextNode(); t; t = w.nextNode()) {
      const p = t.parentElement;
      if (p?.closest("style, script, template")) continue;
      if (p?.checkVisibility && !p.checkVisibility({ visibilityProperty: true })) continue; // hidden loading text, alternate labels
      if (prev !== undefined && prev !== p && !(inl(p) && inl(prev))) out += " ";
      out += t.data;
      prev = p;
    }
    return out;
  };
  const nameOf = (el) =>
    clean(el.getAttribute("aria-label")) ||
    clean(el.getAttribute("aria-labelledby") && document.getElementById(el.getAttribute("aria-labelledby"))?.innerText) ||
    clean(el.labels && el.labels[0]?.innerText) ||
    clean(el.innerText) ||
    clean(el.getAttribute("placeholder") || el.getAttribute("data-placeholder")) ||
    clean(el.getAttribute("title")) ||
    clean(el.querySelector?.("img[alt]")?.alt) ||
    clean(el.getAttribute("name")) ||
    clean(shadowText(el)); // a custom element's label often lives in its shadow DOM
  // things that act as buttons without saying so: custom elements (<xhs-publish-btn>) and plain <div>/<span>
  // with a click handler. Take the outermost element with a pointer cursor (the cursor is inherited, so its
  // children have it too) that has nothing clickable of its own inside and isn't a whole page section.
  const up = (el) => el.parentElement || el.getRootNode()?.host || null;
  const area = innerWidth * innerHeight;
  const memo = new Map();
  const clickable = (el) => {
    if (!memo.has(el)) memo.set(el, isClickable(el));
    return memo.get(el);
  };
  const isClickable = (el) => {
    if (!visible(el) || getComputedStyle(el).cursor !== "pointer") return false;
    const parent = up(el);
    // under a pointer parent: a plain element only inherited the cursor; a custom element is skipped only if
    // that parent gets listed itself (a pointer container with a native button inside doesn't, so keep it)
    if (parent && parent.nodeType === 1 && getComputedStyle(parent).cursor === "pointer" && (!el.tagName.includes("-") || clickable(parent))) return false;
    if (el.querySelector(SEL) || el.shadowRoot?.querySelector?.(SEL)) return false;
    const r = el.getBoundingClientRect();
    if (r.width * r.height > area * 0.25) return false;
    return el.tagName.includes("-") || !!nameOf(el); // a plain div needs words on it to be worth listing
  };
  // Something else lies on top of it (a pop-up, its backdrop), so a click there lands on that instead. Checked at the
  // centre, where clicks go; off screen it can't be told (a click scrolls it in first), so nothing is said.
  const covered = (el) => {
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (r.width < 1 || r.height < 1 || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
    let top = document.elementFromPoint(x, y);
    while (top?.shadowRoot) {
      const inner = top.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === top) break;
      top = inner;
    }
    if (!top) return false;
    for (let e = top; e; e = up(e)) if (e === el) return false;
    // a floating label or placeholder drawn over its own box passes the click on, or sits right next to it in the same field
    if (el.labels && [...el.labels].some((l) => l.contains(top))) return false;
    const field = up(el);
    if (!field?.contains?.(top)) return true;
    // everything from the hit up to the shared parent has to fit on the box: a pop-up or its backdrop is bigger
    for (let e = top; e && e !== field; e = up(e)) {
      const d = e.getBoundingClientRect();
      if (d.left < r.left - 20 || d.right > r.right + 20 || d.top < r.top - 20 || d.bottom > r.bottom + 20) return true;
    }
    return false;
  };
  let focus = document.activeElement;
  while (focus?.shadowRoot?.activeElement) focus = focus.shadowRoot.activeElement;
  const elements = [];
  let n = 0;
  // one walk in document order, so refs keep the page's reading order; open shadow roots are walked too
  // (buttons that live inside a web component are invisible to document.querySelectorAll)
  const visit = (el) => {
    const hit = el.matches(SEL);
    if (!hit && !clickable(el)) return;
    // file inputs are often hidden behind a styled button; keep them so uploads work
    if (hit && !(el.type === "file" || visible(el))) return;
    n += 1;
    refs[n] = new WeakRef(el);
    const item = { ref: n, role: roleOf(el), name: nameOf(el) };
    if ("value" in el && el.type !== "file" && el.value) item.value = clean(el.value, 200);
    else if (el.isContentEditable && el.innerText.trim()) item.value = clean(el.innerText, 200);
    if (el.disabled || el.getAttribute("aria-disabled") === "true") item.disabled = true;
    if (el.type === "checkbox" || el.type === "radio") item.checked = !!el.checked;
    if (el.type === "file") item.accept = el.accept || "*";
    else if (covered(el)) item.covered = true;
    if (el === focus && item.role !== "button" && item.role !== "link") item.focused = true;
    elements.push(item);
  };
  const walk = (root) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let el = walker.currentNode; el && n < 400; el = walker.nextNode()) {
      if (el.nodeType !== 1) continue;
      visit(el);
      if (el.shadowRoot) walk(el.shadowRoot);
    }
  };
  globalThis.__kikiBar?.through(true); // Kiki's own bar doesn't count as covering anything (see bar.js)
  try {
    walk(document.body || document.documentElement);
  } finally {
    globalThis.__kikiBar?.through(false);
  }
  // pictures and videos big enough to be content, numbered after the elements: `download` takes these numbers
  const images = [];
  const gather = (root) => {
    for (const el of root.querySelectorAll("*")) {
      if (images.length >= 40) return;
      if (el.shadowRoot) gather(el.shadowRoot);
      const video = el.tagName === "VIDEO";
      if (!(video || el.tagName === "IMG") || !(el.currentSrc || el.src) || !visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 100 || r.height < 100) continue;
      n += 1;
      refs[n] = new WeakRef(el);
      images.push({ ref: n, kind: video ? "video" : "image", name: clean(el.alt || el.getAttribute("aria-label") || el.title), width: video ? el.videoWidth : el.naturalWidth, height: video ? el.videoHeight : el.naturalHeight });
    }
  };
  gather(document);
  globalThis.__kikiRefs = refs;
  const text = clean(document.body?.innerText, maxText || 6000);
  return { title: document.title, url: location.href, elements, ...(images.length ? { images } : {}), text };
}

/**
 * What `download` was pointed at: { urls } = addresses to take the file from, best first (the picture or video itself, or a
 * link that is plainly a file), or { press: true } = a button that has to be pressed for the page to hand over its file.
 */
export function downloadTarget(ref, x, y) {
  const host = (e) => e.parentElement || e.getRootNode()?.host || null;
  const isMedia = (e) => /^(IMG|VIDEO|AUDIO)$/.test(e.tagName);
  const big = (e) => { const r = e.getBoundingClientRect(); return r.width >= 100 && r.height >= 100; };
  let el, under = [];
  if (ref != null) {
    el = globalThis.__kikiRefs?.[Number(ref)]?.deref();
    if (!el || !el.isConnected) return { error: `no element ${ref}; take a new snapshot` };
  } else {
    globalThis.__kikiBar?.through(true);
    let root = document;
    for (let top; (top = root.elementFromPoint(x, y)); root = top.shadowRoot) {
      under.unshift(...root.elementsFromPoint(x, y));
      if (!el || top !== el) el = top;
      if (!top.shadowRoot || top.shadowRoot === root) break;
    }
    globalThis.__kikiBar?.through(false);
    if (!el) return { error: `nothing at ${Math.round(x)},${Math.round(y)}; take a new screenshot` };
  }
  let control = null;
  for (let e = el; e && !control; e = host(e)) if (e.matches?.("a[href], button, [role=button], [role=link], [role=menuitem]")) control = e;
  const href = control?.tagName === "A" ? control.href : "";
  // href="#" on a download link: the file is only made once it is pressed
  const later = href.split("#")[0] === location.href.split("#")[0] || /^javascript:/i.test(href);
  if (href && !later && !isMedia(el) && (control.hasAttribute("download") || /^(blob|data):/i.test(href) || (/^https?:/i.test(href) && /\.(png|jpe?g|gif|webp|avif|svg|bmp|tiff?|heic|mp4|mov|webm|mp3|wav|m4a|pdf|zip|csv|xlsx?|docx?|pptx?|txt|json|epub|dmg)$/i.test(new URL(href).pathname))))
    return { urls: [href], name: control.download || "" };
  // the picture itself, one inside what was pointed at, or one under an overlay; a small button on a picture is a button
  let media = isMedia(el) ? el : null;
  if (!media && !(control && !big(control))) media = [...el.querySelectorAll("img, video")].find(big) || under.find((e) => isMedia(e) && big(e)) || null;
  if (!media) return { press: true };
  const urls = [];
  const shown = media.currentSrc || media.src;
  if (media.tagName === "IMG") {
    // the largest version the page offers of the picture it shows, then the one it shows. A <picture> may hold other
    // pictures too (a crop for phones): only the source in use counts
    const sources = media.parentElement?.tagName === "PICTURE" ? [...media.parentElement.querySelectorAll("source")].filter((s) => !s.media || matchMedia(s.media).matches) : [];
    const sets = [...sources, media].map((s) => [...String(s.srcset || "").matchAll(/(\S*[^\s,])(?:\s+([\d.]+)([wx]))?\s*(?:,|$)/g)].map((m) => ({ url: new URL(m[1], document.baseURI).href, size: Number(m[2] || 1) * (m[3] === "w" ? 1 : media.naturalWidth || 1) })));
    const offers = sets.find((set) => set.some((o) => o.url === shown)) || sets.find((set) => set.length) || [];
    const best = [...offers].sort((a, b) => b.size - a.size)[0];
    if (best) urls.push(best.url);
  }
  if (shown && !urls.includes(shown)) urls.push(shown);
  if (!urls.length) return { error: "this picture or video has no address to save from" };
  return { urls, name: "", video: media.tagName !== "IMG" };
}

/** Fetch an address as the page itself would (its login, blob: addresses) and hand back the bytes as base64. */
export async function fetchInPage(url, max, ms) {
  try {
    const r = await fetch(url, { credentials: "include", signal: AbortSignal.timeout(ms) });
    // counted while it comes in: an endless answer must not be read to the end first
    const parts = [];
    let size = 0;
    for (const reader = r.body?.getReader(); reader; ) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) {
        reader.cancel().catch(() => {});
        return { tooBig: true };
      }
      parts.push(value);
    }
    const b = new Blob(parts, { type: r.headers.get("content-type") || "" });
    const data = await new Promise((res, rej) => {
      const f = new FileReader();
      f.onload = () => res(f.result.slice(f.result.indexOf(",") + 1));
      f.onerror = () => rej(f.error);
      f.readAsDataURL(b);
    });
    return { status: r.status || 200, type: r.headers.get("content-type") || b.type, disposition: r.headers.get("content-disposition") || "", from: r.url || url, size: b.size, data };
  } catch (e) {
    return { error: String(e?.message || e) };
  }
}

/**
 * Runs in the page's own world, only while a download button is being pressed. Pages often build the file themselves
 * (createObjectURL), click a link that is not in the page, and drop the file right after: keep it, and don't let Chrome
 * put a second copy in the user's Downloads. releaseBlobs puts everything back.
 */
export function holdBlobs(key) {
  const kept = new Map(), clicked = [];
  const make = URL.createObjectURL, proto = HTMLAnchorElement.prototype, click = proto.click, send = proto.dispatchEvent;
  const open = window.open, forms = HTMLFormElement.prototype, submit = forms.submit, restore = [];
  // put back exactly as found: the page's own version, or nothing where it was only inherited
  for (const [o, name] of [[URL, "createObjectURL"], [proto, "click"], [proto, "dispatchEvent"], [window, "open"], [forms, "submit"]]) {
    const was = Object.getOwnPropertyDescriptor(o, name);
    restore.push(() => (was ? Object.defineProperty(o, name, was) : delete o[name]));
  }
  URL.createObjectURL = function createObjectURL(o) {
    const u = make.call(URL, o);
    if (o instanceof Blob) kept.set(u, o);
    return u;
  };
  const take = (a) => {
    if (!/^(blob|data):/i.test(a.href) || !a.hasAttribute("download")) return false;
    // built before we were listening: have keepBlobs read it now, the page may drop it right after the click
    if (!kept.has(a.href)) window.dispatchEvent(new CustomEvent(key, { detail: a.href }));
    clicked.push({ url: a.href, name: a.download });
    return true;
  };
  proto.click = function () {
    if (this.isConnected || !take(this)) return click.call(this);
  };
  proto.dispatchEvent = function (e) {
    return !this.isConnected && e?.type === "click" && take(this) ? true : send.call(this, e);
  };
  // What would open in a new tab goes to a hidden frame instead: there its one and only answer can be caught,
  // where asking the new tab's address again loses a posted form and links that work once.
  // Another site's address (unless posted) still gets its tab: a frame would not carry that site's login.
  const leaves = (t) => !!t && !/^_(self|parent|top)$/i.test(t) && ![...document.getElementsByName(t)].some((e) => e.tagName === "IFRAME");
  const ours = (u) => { try { const at = new URL(u, document.baseURI); return /^https?:$/.test(at.protocol) && at.origin === location.origin; } catch { return false; } };
  const frame = () => {
    if (document.getElementsByName(key).length) return key;
    const f = document.createElement("iframe");
    f.name = key;
    f.style.display = "none";
    document.documentElement.append(f);
    restore.push(() => f.remove());
    return key;
  };
  // A page may forbid frames (its CSP): nothing was sent then, so ask once more in this very tab, where a file leaves the page as it is.
  let blocked;
  const toFrame = (u) => {
    const at = new URL(u, document.baseURI).href;
    blocked = { url: at, retry: () => open.call(window, at, "_self") };
    return open.call(window, at, frame());
  };
  const onBlocked = (e) => {
    const same = (u) => u.split(/[?#]/)[0];
    if (!blocked || e.effectiveDirective !== "frame-src" || (same(e.blockedURI) !== same(blocked.url) && e.blockedURI !== new URL(blocked.url).origin)) return;
    const { retry } = blocked;
    blocked = undefined;
    retry();
  };
  window.open = function (u, name, ...more) {
    return u && leaves(String(name || "_blank")) && ours(u) ? toFrame(u) : open.call(this ?? window, u, name, ...more);
  };
  const route = (form, by) => {
    const on = by?.hasAttribute("formtarget") ? by : form, attr = on === form ? "target" : "formtarget", was = on.getAttribute(attr);
    const post = /^post$/i.test(by?.getAttribute("formmethod") || form.getAttribute("method") || "");
    const url = new URL(by?.getAttribute("formaction") || form.getAttribute("action") || location.href, document.baseURI).href;
    if (!leaves(was) || !(post || ours(url))) return;
    blocked = {
      url,
      retry: () => {
        on.setAttribute(attr, "_self");
        if (!by) return submit.call(form);
        // the page's own handlers already had their turn
        window.addEventListener("submit", (e) => e.stopImmediatePropagation(), { capture: true, once: true });
        form.requestSubmit(by);
      },
    };
    on.setAttribute(attr, frame());
    restore.push(() => on.setAttribute(attr, was));
  };
  forms.submit = function () {
    route(this);
    return submit.call(this);
  };
  // after the page's own handlers, which may have filled in the address or taken over
  const onSubmit = (e) => { if (!e.defaultPrevented && e.target instanceof HTMLFormElement) route(e.target, e.submitter); };
  const onClick = (e) => {
    const a = e.composedPath().find((n) => n.tagName === "A" && n.href);
    if (!a || e.defaultPrevented) return;
    if (take(a)) e.preventDefault();
    else if (a.hasAttribute("download")) {
      // still a placeholder: Chrome would save this very page
      if (a.href.split("#")[0] === location.href.split("#")[0]) e.preventDefault();
    } else if (leaves(a.target) && ours(a.href)) {
      e.preventDefault();
      toFrame(a.href);
    }
  };
  window.addEventListener("submit", onSubmit);
  window.addEventListener("click", onClick);
  document.addEventListener("securitypolicyviolation", onBlocked);
  Object.defineProperty(window, key, {
    configurable: true,
    value: {
      clicked,
      kept,
      undo() {
        window.removeEventListener("submit", onSubmit);
        window.removeEventListener("click", onClick);
        document.removeEventListener("securitypolicyviolation", onBlocked);
        for (const back of restore) back();
        delete window[key];
      },
    },
  });
}

/** The extension's own side of holdBlobs: reads a file at once when told to, also where the page's CSP lets no page code fetch it. */
export function keepBlobs(key) {
  const kept = new Map();
  const keep = (e) => kept.set(e.detail, fetch(e.detail).then((r) => r.blob()).catch(() => undefined));
  window.addEventListener(key, keep);
  window[key] = {
    clicked: [],
    kept,
    undo() {
      window.removeEventListener(key, keep);
      delete window[key];
    },
  };
}

/** The file the page built, once its link was clicked: undefined while there is none. `url`: Chrome says this one started. */
export async function heldBlob(key, url, max) {
  const h = window[key];
  const hit = url ? { url, name: "" } : h?.clicked[0];
  if (!hit) return undefined;
  const b = (await h?.kept.get(hit.url)) || (await fetch(hit.url).then((r) => r.blob(), () => undefined));
  if (!b) return { error: "the page dropped the file before it could be read", ...hit };
  if (b.size > max) return { tooBig: true };
  const data = await new Promise((res) => {
    const f = new FileReader();
    f.onload = () => res(f.result.slice(f.result.indexOf(",") + 1));
    f.readAsDataURL(b);
  });
  return { type: b.type, name: hit.name, from: hit.url.slice(0, 200), size: b.size, data };
}

export function releaseBlobs(key) {
  window[key]?.undo();
}

/**
 * Find what the user sees by its words ("发布", "Post") when the list from snapshotPage doesn't have it:
 * searches the whole page including open shadow roots, prefers an exact match, then the shortest text that
 * contains it, and among those the one on top at its centre (not covered by a pop-up). The hit is added to the
 * refs, so describe / click work on it like on any other element.
 */
export function findText(words) {
  const want = String(words || "").replace(/\s+/g, " ").trim();
  if (!want) return { error: "find needs text" };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const st = getComputedStyle(el);
    return st.visibility !== "hidden" && st.display !== "none" && Number(st.opacity) > 0.05;
  };
  // the words an element shows: its own text, or (a web component) the text in its shadow root
  const said = (el) => {
    const own = el.shadowRoot ? [...el.shadowRoot.querySelectorAll("*")].filter((x) => !x.closest("style, script, template") && x.children.length === 0).map((x) => x.textContent).join("") : "";
    return String(el.innerText || el.value || el.getAttribute("aria-label") || own || "").replace(/\s+/g, " ").trim();
  };
  const onTop = (el) => {
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    if (cx < 0 || cy < 0 || cx > innerWidth || cy > innerHeight) return true; // off screen: can't tell, click will scroll it in
    globalThis.__kikiBar?.through(true); // Kiki's own bar doesn't count as covering it (see bar.js)
    let top = document.elementFromPoint(cx, cy);
    globalThis.__kikiBar?.through(false);
    while (top?.shadowRoot) {
      const inner = top.shadowRoot.elementFromPoint(cx, cy);
      if (!inner || inner === top) break;
      top = inner;
    }
    for (let x = top; x; x = x.parentElement || x.getRootNode()?.host) if (x === el) return true;
    return false;
  };
  const exact = [], partial = [];
  const walk = (root) => {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let el = w.currentNode; el; el = w.nextNode()) {
      if (el.nodeType !== 1) continue;
      if (el.shadowRoot) walk(el.shadowRoot);
      if (/^(SCRIPT|STYLE|TEMPLATE|HEAD|HTML|BODY)$/.test(el.tagName) || !visible(el)) continue;
      const t = said(el);
      if (!t || t.length > 200) continue;
      if (t === want) exact.push(el);
      else if (t.includes(want)) partial.push({ el, len: t.length });
    }
  };
  walk(document.body || document.documentElement);
  // smallest box first: the button itself, not the toolbar around it
  const size = (el) => { const r = el.getBoundingClientRect(); return r.width * r.height; };
  let pool = exact.sort((a, b) => size(a) - size(b));
  if (!pool.length) {
    const best = Math.min(...partial.map((p) => p.len));
    pool = partial.filter((p) => p.len === best).map((p) => p.el).sort((a, b) => size(a) - size(b));
  }
  if (!pool.length) return { error: `nothing on the page says "${want}"` };
  // a text node inside the button: climb to the element that takes the click (a button, a link, or the outermost pointer)
  const SEL = "a[href],button,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],input,label,summary";
  const target = (el) => {
    const hit = el.closest?.(SEL);
    if (hit) return hit;
    // a container that also holds other controls (a toolbar) isn't this button: stop below it
    const others = (x) => [...x.querySelectorAll(SEL), ...(x.shadowRoot ? x.shadowRoot.querySelectorAll(SEL) : [])].some((c) => !c.contains(el) && !el.contains(c));
    let best = el;
    for (let x = el, i = 0; x && x.nodeType === 1 && i < 6; x = x.parentElement || x.getRootNode()?.host, i++) {
      if (x !== el && others(x)) break;
      if (x.matches?.(SEL)) return x;
      if (getComputedStyle(x).cursor === "pointer") best = x;
      else if (best !== el) break;
    }
    return best;
  };
  const el = target(pool.find(onTop) || pool[0]);
  const refs = globalThis.__kikiRefs || (globalThis.__kikiRefs = []);
  const ref = Math.max(refs.length, 1);
  refs[ref] = new WeakRef(el);
  return { ref, name: said(el).slice(0, 80), tag: el.tagName.toLowerCase(), matches: exact.length || pool.length };
}

/** Scroll the element into view and return its box in viewport CSS pixels, plus what it says. */
export function locate(ref) {
  const shadowText = (el) => {
    if (!el.shadowRoot) return "";
    const w = document.createTreeWalker(el.shadowRoot, NodeFilter.SHOW_TEXT);
    // join inline pieces as-is ("发"+"布"), put a space only between block-level pieces
    const inl = (e) => !e || getComputedStyle(e).display.startsWith("inline");
    let out = "", prev;
    for (let t = w.nextNode(); t; t = w.nextNode()) {
      const p = t.parentElement;
      if (p?.closest("style, script, template")) continue;
      if (p?.checkVisibility && !p.checkVisibility({ visibilityProperty: true })) continue; // hidden loading text, alternate labels
      if (prev !== undefined && prev !== p && !(inl(p) && inl(prev))) out += " ";
      out += t.data;
      prev = p;
    }
    return out;
  };
  const el = globalThis.__kikiRefs?.[Number(ref)]?.deref();
  if (!el || !el.isConnected) return { error: `no element ${ref}; take a new snapshot` };
  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  // a link broken over two lines: the middle of the box around both can be another button, so aim at its larger piece
  const pieces = [...el.getClientRects()];
  const r = pieces.length > 1 ? pieces.sort((a, b) => b.width * b.height - a.width * a.height)[0] : el.getBoundingClientRect();
  const name = (el.getAttribute("aria-label") || el.innerText || el.value || el.getAttribute("placeholder") || el.getAttribute("title") || shadowText(el) || "")
    .replace(/\s+/g, " ").trim().slice(0, 80);
  return {
    x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height,
    vw: window.innerWidth, vh: window.innerHeight,
    name, tag: el.tagName.toLowerCase(), type: el.type || "",
  };
}

/**
 * Is the keyboard still going into the box it started in? `start` remembers the focused box (`ref`: the box that was just
 * clicked), later calls compare. Keys typed after the cursor left a box are the page's shortcuts: they can open another page.
 * Fine: the page swapped the box for a new one and put the cursor there; one-character boxes that hand the cursor on (a code
 * field). Not fine: the cursor is in no box any more, or jumped from an editor or textarea to another box that is not its replacement.
 * `start` = "before": just remember where the cursor was before the click, so a click that moved nothing is seen as one that failed
 * (a click that moves it to another box is the page's doing: a search box that opens a search window).
 * A place we can't judge at the start (a frame, a canvas app) is never judged later: { ok: true }.
 */
export function cursorCheck(start, ref) {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  const box = (e) => !!e && (e.isContentEditable || e.tagName === "TEXTAREA" || (e.tagName === "INPUT" && !/^(button|submit|reset|checkbox|radio|file|image|range|color)$/.test(e.type)));
  const said = (e) => (!e || e === document.body ? "" : (e.getAttribute("aria-label") || e.getAttribute("placeholder") || e.getAttribute("title") || (box(e) ? "" : e.innerText) || e.tagName.toLowerCase()).replace(/\s+/g, " ").trim().slice(0, 60));
  if (start === "before") {
    globalThis.__kikiBefore = el ? new WeakRef(el) : undefined;
    return { ok: true };
  }
  if (start) {
    const want = ref == null ? undefined : globalThis.__kikiRefs?.[Number(ref)]?.deref();
    globalThis.__kikiCursor = box(el) ? new WeakRef(el) : undefined;
    // clicked a box, but the keyboard goes nowhere: something covers it or the page refused the click
    if (box(want) && !box(el) && !/^I?FRAME$/.test(el?.tagName || "")) return { ok: false, now: said(el) };
    // the click did nothing and the cursor is still in the box it was in before: that box would be cleared and typed into
    if (box(want) && want.isConnected && el !== want && el === globalThis.__kikiBefore?.deref() && !el.contains(want) && !want.contains(el)) return { ok: false, now: said(el) };
    return { ok: true };
  }
  if (!("__kikiCursor" in globalThis)) return { ok: false, now: "another page" }; // the page was replaced: this world is new
  if (!globalThis.__kikiCursor) return { ok: true };
  const from = globalThis.__kikiCursor.deref();
  if (el === from) return { ok: true };
  if (!box(el)) return { ok: false, now: said(el) };
  if (from?.isConnected && (from.isContentEditable || from.tagName === "TEXTAREA") && !from.contains(el) && !el.contains(from)) return { ok: false, now: said(el) };
  globalThis.__kikiCursor = new WeakRef(el);
  return { ok: true };
}

/**
 * Where the mouse may go next while Kiki rests (`from`: where it is, null when it has not been in this page yet):
 * a short way off and never onto a link or button, which could open something over the page. Resting on one already
 * (Kiki just opened a menu there), it stays on it, or the menu may close.
 * Asked twice: first for some spots (`to`), then with the
 * `paths` the mouse would really take there, curves and all: `path` is the first that keeps to this the whole way (-1: none, better not to move).
 */
export function driftSpot(from, paths) {
  const w = innerWidth, h = innerHeight, m = 8;
  if (w < 40 || h < 40) return null;
  const top = h > 200 ? 64 : m; // Kiki's own bar lives along the top
  const LIVE = "a,button,input,select,textarea,label,summary,[role=button],[role=link],[role=menu],[role=menuitem],[role=option],[role=listbox],[role=tab],[aria-haspopup]";
  const live = ({ x, y }) => {
    let el = document.elementFromPoint(x, y);
    for (let inner; (inner = el?.shadowRoot?.elementFromPoint(x, y)) && inner !== el; ) el = inner;
    if (el?.matches("iframe,frame,object,embed")) return el; // no seeing what is in there: like one big button
    const pointer = el && getComputedStyle(el).cursor === "pointer" ? el : null;
    for (let e = el; e; e = e.getRootNode().host) {
      const hit = e.closest(LIVE);
      if (hit) return hit;
    }
    return pointer;
  };
  const rand = (lo, hi) => lo + Math.random() * (hi - lo);
  const near = (v, d, lo, hi) => rand(Math.max(lo, v - d), Math.min(hi, v + d));
  globalThis.__kikiBar?.through(true);
  try {
    let start = from && from.x < w && from.y < h ? from : null;
    const fresh = !start;
    for (let i = 0; fresh && i < 12 && (!start || live(start)); i++) start = { x: rand(w * 0.25, w * 0.75), y: rand(Math.max(top, h * 0.3), h * 0.75) };
    const on = live(start); // when all of the page is one link, the mouse stays on that
    if (paths) return { path: paths.findIndex((p) => p.every((pt) => live(pt) === on)) };
    const to = [];
    if (on) {
      const r = on.getBoundingClientRect(), d = on.matches("iframe,frame,object,embed") ? 6 : 40;
      for (let i = 0; i < 24 && to.length < 8; i++) {
        const spot = { x: near(start.x, d, Math.max(0, r.left + 1), Math.min(w, r.right) - 1), y: near(start.y, d, Math.max(0, r.top + 1), Math.min(h, r.bottom) - 1) };
        if (Math.hypot(spot.x - start.x, spot.y - start.y) >= 2 && live(spot) === on) to.push(spot);
      }
    } else {
      for (let i = 0; i < 48 && to.length < 8; i++) {
        const a = rand(0, Math.PI * 2), d = i < 24 ? rand(30, 140) : rand(4, 30); // little room: closer by
        const spot = { x: Math.min(w - m, Math.max(m, start.x + Math.cos(a) * d)), y: Math.min(h - m, Math.max(top, start.y + Math.sin(a) * d)) };
        if (Math.hypot(spot.x - start.x, spot.y - start.y) >= 3 && !live(spot)) to.push(spot);
      }
    }
    return { from: start, to };
  } finally {
    globalThis.__kikiBar?.through(false);
  }
}

/**
 * What sits at a spot of the window (viewport CSS pixels, the same frame as the screenshot): looks into open
 * shadow roots, climbs to the clickable thing, and says what it reads, so Kiki can check "发布" before clicking.
 */
export function pointInfo(x, y) {
  globalThis.__kikiBar?.through(true); // what is under Kiki's own bar (see bar.js)
  let el = document.elementFromPoint(x, y);
  globalThis.__kikiBar?.through(false);
  if (!el) return { error: `nothing at ${Math.round(x)},${Math.round(y)}; take a new screenshot` };
  while (el.shadowRoot) {
    const inner = el.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === el) break;
    el = inner;
  }
  const host = (e) => e.parentElement || e.getRootNode()?.host || null;
  let hit = el;
  for (let e = el; e; e = host(e)) {
    if (e.matches?.("a[href], button, input, select, textarea, summary, label, [role=button], [role=link], [onclick], [tabindex]:not([tabindex='-1'])")) { hit = e; break; }
    if (getComputedStyle(e).cursor === "pointer") hit = e;
  }
  const text = (e) => (e.getAttribute?.("aria-label") || e.innerText || e.value || e.getAttribute?.("title") || "").replace(/\s+/g, " ").trim();
  // only what the target itself says: an unlabeled closed component stays unnamed (Kiki then asks), never a neighbour's words
  const name = text(hit);
  return { x, y, vw: window.innerWidth, vh: window.innerHeight, name: name.slice(0, 80), tag: hit.tagName.toLowerCase(), type: hit.type || "" };
}

/**
 * Upload without the "Allow access to file URLs" switch: Kiki sends the files' bytes (base64), the page gets
 * them as real File objects on the input, then the same input/change events a file picker fires.
 */
export function putFiles(ref, blobs) {
  const el = globalThis.__kikiRefs?.[Number(ref)]?.deref();
  if (!el || !el.isConnected) return { error: `no element ${ref}; take a new snapshot` };
  if (!(el instanceof HTMLInputElement) || el.type !== "file") return { error: `element ${ref} is not a file input; use the upload box (input type=file)` };
  const dt = new DataTransfer();
  for (const b of blobs) {
    const bin = atob(b.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    dt.items.add(new File([bytes], b.name, { type: b.type || "application/octet-stream", lastModified: Date.now() }));
  }
  el.files = dt.files;
  el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  return { ok: true, count: el.files.length };
}

/**
 * Upload needs a handle the debugger can see, so the element gets a one-off random attribute
 * for the moment of the upload; unmarkRef takes it off again right after.
 */
export function markRef(ref, attr) {
  const el = globalThis.__kikiRefs?.[Number(ref)]?.deref();
  if (!el || !el.isConnected) return { error: `no element ${ref}; take a new snapshot` };
  el.setAttribute(attr, "");
  return { ok: true };
}

export function unmarkRef(attr) {
  // the element may sit inside an open shadow root, which querySelectorAll doesn't reach
  const sweep = (root) => {
    for (const el of root.querySelectorAll(`[${attr}]`)) el.removeAttribute(attr);
    for (const el of root.querySelectorAll("*")) if (el.shadowRoot) sweep(el.shadowRoot);
  };
  sweep(document);
}

/** Expression for the debugger to find the marked element, looking into open shadow roots too. */
export const deepQuery = (attr) =>
  `(function f(root){const hit=root.querySelector(${JSON.stringify(`[${attr}]`)});if(hit)return hit;for(const el of root.querySelectorAll("*")){if(el.shadowRoot){const x=f(el.shadowRoot);if(x)return x}}return null})(document)`;

/**
 * Is Cloudflare asking to verify you are human? Its whole-page check ("page"), or its box in a form ("widget").
 * The box is a frame from challenges.cloudflare.com, usually inside a closed shadow root, which only extensions can look into.
 * `passed`: true / false for a widget, null when the page doesn't show it. `bringIn`: scroll it into the window first.
 */
export function findChallenge(bringIn) {
  const rootOf = (el) => {
    try {
      return globalThis.chrome?.dom?.openOrClosedShadowRoot?.(el) || el.shadowRoot;
    } catch {
      return el.shadowRoot; // not an HTML element
    }
  };
  const frames = [];
  const walk = (root) => {
    for (const el of root.querySelectorAll("*")) {
      if (el.tagName === "IFRAME" && el.src.startsWith("https://challenges.cloudflare.com/")) frames.push(el);
      const inner = rootOf(el);
      if (inner) walk(inner);
    }
  };
  walk(document);
  const page = [...document.scripts].some((s) => !s.src && s.text.includes("_cf_chl_opt"));
  // an invisible widget works by itself; there is nothing to press
  const shown = frames.filter((f) => {
    const r = f.getBoundingClientRect();
    return r.width >= 50 && r.height >= 30 && getComputedStyle(f).visibility !== "hidden";
  });
  const passed = (f) => {
    const host = f.getRootNode().host;
    const field = (host?.parentElement || f.parentElement)?.querySelector("input[name=cf-turnstile-response], input[id^=cf-chl-widget-][id$=_response]");
    return field ? !!field.value : null;
  };
  const kind = page ? "page" : "widget";
  const f = page ? shown[0] : shown.find((x) => !passed(x)) || shown[0];
  if (!f) return page ? { kind, passed: false } : null;
  if (bringIn) f.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = f.getBoundingClientRect();
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  let covered = false;
  if (x >= 0 && y >= 0 && x < innerWidth && y < innerHeight) {
    globalThis.__kikiBar?.through(true); // Kiki's own bar doesn't count (see bar.js)
    let top = document.elementFromPoint(x, y);
    globalThis.__kikiBar?.through(false);
    for (let inner; top && top !== f && (inner = rootOf(top)?.elementFromPoint(x, y)) && inner !== top; ) top = inner;
    covered = top !== f;
  }
  // a whole-page check is over when the page goes away, not before
  return { kind, passed: page ? false : passed(f), covered, src: f.src, x: r.left + f.clientLeft, y: r.top + f.clientTop, vw: innerWidth, vh: innerHeight };
}

/** Runs in every frame: in Cloudflare's own, where its checkbox is (in that frame's pixels) once there is one to press. */
export function challengeBox() {
  if (location.origin !== "https://challenges.cloudflare.com") return null;
  const find = (root) => {
    for (const el of root.querySelectorAll("*")) {
      if (el.matches("input[type=checkbox]")) return el;
      let inner;
      try {
        inner = globalThis.chrome?.dom?.openOrClosedShadowRoot?.(el);
      } catch {}
      inner ||= el.shadowRoot;
      const hit = inner && find(inner);
      if (hit) return hit;
    }
  };
  const el = find(document);
  if (!el || el.disabled || el.checked) return null;
  const r = el.getBoundingClientRect(); // empty while the widget keeps the box hidden (display: none)
  if (r.width < 4 || r.height < 4 || getComputedStyle(el).visibility === "hidden") return null;
  return { src: location.href, x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
}
