#!/usr/bin/env node
// pc-browser driver — your agent's browser, inside the dev zone (pc-tenant #1788).
//
// This engine is DEVELOPED HERE (pc-agent-browser, issue #7) and vendored into
// pc-tenant as a release; the slice's copy of this file is byte-identical to what
// ships, and conformance/cases.json is what holds it.
//
// This process runs in `dev-tools` as the zone's `agent` uid, inside the
// memory-capped systemd scope pc-agentd starts it in, and it is the ONLY thing
// that can drive the browser:
//
//   - Helium starts with --remote-debugging-pipe, so CDP is fds 3 and 4 between
//     this process and the browser. There is no port, on loopback or anywhere;
//     nothing else in the zone, and nothing on the slice root, can attach.
//   - It speaks one narrow protocol on its own stdio (JSON lines), the stdio
//     of pc-agentd's `incus exec`. The vocabulary is schema/ops.json and nothing
//     else: navigate, snapshot, click, type, key, scroll, screenshot, screencast,
//     mouse, status, start, back, context (a jar), forget, stop.
//     There is no evaluate verb: the agent never runs its own script in a page.
//   - One tab. A page that opens a window is folded back into the one tab.
//   - stdin closing is the end: the browser is closed and the process exits,
//     so an idle stop in pc-agentd (it closes the exec) leaves nothing behind.
//
// No dependencies: node builtins only, run by the zone's pinned node
// (/opt/bb-sdk/bin/node). Every line on stdout is one JSON object.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Everything the engine needs from the shared primitives (src/config.ts, log.ts, url.ts,
// jars.ts, memory.ts). The engine itself is the next thing to split -- launch, cdp, the
// Browser class -- and it stays in one file until the laptop needs those halves (issue #7,
// step 8).
import { HELIUM, PROFILE, WIDTH, HEIGHT, NAV_TIMEOUT_MS, TEXT_MAX, REFS_MAX } from "./config.ts";
import { out, log } from "./log.ts";
import { checkUrl } from "./url.ts";
import { MAX_CONTEXTS, CONTEXT_HEADROOM_MIB, nowSeconds, normaliseRow, selectDisposals, readLedger, writeLedger } from "./jars.ts";
import { memoryGate, memoryCurrent } from "./memory.ts";

class Cdp {
  constructor(write, read) {
    this.write = write;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    let buffer = Buffer.alloc(0);
    read.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      let index;
      while ((index = buffer.indexOf(0)) !== -1) {
        const text = buffer.subarray(0, index).toString("utf8");
        if (process.env.PC_BROWSER_DEBUG === "2") process.stderr.write(`cdp< ${text.slice(0, 300)}\n`);
        buffer = buffer.subarray(index + 1);
        let message;
        try {
          message = JSON.parse(text);
        } catch {
          continue;
        }
        if (message.id !== undefined && this.pending.has(message.id)) {
          const { resolve, reject } = this.pending.get(message.id);
          this.pending.delete(message.id);
          if (message.error) reject(new Error(message.error.message || "CDP error"));
          else resolve(message.result ?? {});
        } else if (message.method) {
          for (const listener of this.listeners) listener(message);
        }
      }
    });
  }

  send(method, params = {}, sessionId, timeoutMs = 30000) {
    const id = this.nextId++;
    const frame = { id, method, params };
    if (sessionId) frame.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      if (process.env.PC_BROWSER_DEBUG === "2") process.stderr.write(`cdp> ${JSON.stringify(frame).slice(0, 300)}\n`);
      this.write.write(`${JSON.stringify(frame)}\0`);
    });
  }

  failAll(error) {
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
  }
}

// The in-page snapshot. It numbers the interactive elements a person could
// use (links, buttons, fields, selects, anything with a button role or a click
// handler attribute) with data-pc-ref, so a click or a type names a ref and
// never a selector the agent invents. Refs are valid until the next snapshot.
const SNAPSHOT_JS = `(() => {
  const max = ${REFS_MAX};
  for (const el of document.querySelectorAll('[data-pc-ref]')) el.removeAttribute('data-pc-ref');
  const sel = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem],[onclick],[contenteditable=""],[contenteditable=true]';
  const items = [];
  let n = 0;
  for (const el of document.querySelectorAll(sel)) {
    if (items.length >= max) break;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    if (r.width < 1 || r.height < 1 || st.visibility === 'hidden' || st.display === 'none') continue;
    if (el.disabled) continue;
    if (el.tagName === 'INPUT' && el.type === 'hidden') continue;
    n += 1;
    el.setAttribute('data-pc-ref', String(n));
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'input' ? (el.type || 'text') : tag);
    const label = (el.getAttribute('aria-label') || el.innerText || el.value || el.placeholder || el.title || el.name || el.alt || '').replace(/\\s+/g, ' ').trim().slice(0, 100);
    const item = { ref: n, role, name: label };
    if (tag === 'a') item.href = el.href.slice(0, 200);
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      if (el.type === 'password') item.value = el.value ? '(filled)' : '';
      else if (el.type === 'checkbox' || el.type === 'radio') item.checked = el.checked;
      else item.value = String(el.value || '').slice(0, 100);
    }
    if (r.bottom < 0 || r.top > innerHeight) item.offscreen = true;
    items.push(item);
  }
  const text = (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').slice(0, ${TEXT_MAX});
  return { url: location.href, title: document.title, text, refs: items, scroll: { y: Math.round(scrollY), height: document.documentElement.scrollHeight, viewport: innerHeight } };
})()`;

const FOCUS_JS = (ref, clear) => `(() => {
  const el = document.querySelector('[data-pc-ref="${Number(ref)}"]');
  if (!el) return { error: 'no element with ref ${Number(ref)} on this page: take a new snapshot' };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  el.focus();
  if (${clear ? "true" : "false"}) {
    if ('value' in el) { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); }
    else if (el.isContentEditable) el.textContent = '';
  }
  return { ok: true };
})()`;

const RECT_JS = (ref) => `(() => {
  const el = document.querySelector('[data-pc-ref="${Number(ref)}"]');
  if (!el) return { error: 'no element with ref ${Number(ref)} on this page: take a new snapshot' };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
})()`;

// One tab: a link that would open a window opens in this tab, and window.open
// navigates this tab instead.
const ONE_TAB_JS = `(() => {
  document.addEventListener('click', (e) => { const a = e.target && e.target.closest && e.target.closest('a[target]'); if (a) a.target = '_self'; }, true);
  window.open = (url) => { if (url) location.href = url; return window; };
})()`;

const KEYS = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
};

// --- the jar ledger, the LRU rule and the memory gate ---------------------------
// pc-agent-browser spec/contexts.md is the contract these four functions implement,
// and conformance/cases.json (vendored) is where they are held to it. They are

class Browser {
  constructor() {
    this.child = null;
    this.cdp = null;
    this.session = null;
    this.targetId = null;
    this.sandbox = null;
    this.screencast = false;
    this.seq = 0;
    this.url = "about:blank";
    this.title = "";
    this.loadWaiters = [];
    this.dialog = null;
    this.starting = null;
    // THE JARS (pc-agent-browser spec/contexts.md): one entry per browser context this
    // driver opened, keyed by the caller's NAME (never by the CDP id, which is
    // per-process). "" is the profile's own context -- the one tab this browser has
    // always had, and the one every op uses until a jar is asked for.
    this.pages = new Map();
    this.active = "";
  }

  async start() {
    if (this.cdp) return;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const wantSandbox = process.env.PC_BROWSER_SANDBOX !== "off";
      try {
        await this.launch(wantSandbox);
      } catch (error) {
        if (!wantSandbox) throw error;
        log(`the browser did not start with Chromium's sandbox (${error.message}); starting without it, the dev zone is the boundary`);
        await this.launch(false);
      }
    })();
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  async launch(sandbox) {
    if (!existsSync(HELIUM)) throw new Error(`no browser at ${HELIUM}`);
    mkdirSync(PROFILE, { recursive: true, mode: 0o700 });
    const args = [
      "--headless=new",
      "--remote-debugging-pipe",
      `--user-data-dir=${PROFILE}`,
      `--window-size=${WIDTH},${HEIGHT}`,
      "--force-device-scale-factor=1",
      "--renderer-process-limit=2",
      "--disable-extensions",
      // Helium carries uBlock Origin as a component extension: its background
      // page is a renderer of ~110 MB that a capped browser cannot afford
      // (browser-unify measured eleven of them wedging the laptop's browser).
      "--disable-component-extensions-with-background-pages",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--no-first-run",
      "--no-default-browser-check",
      "--mute-audio",
      "--password-store=basic",
      "--lang=en-US",
    ];
    if (!sandbox) args.push("--no-sandbox");
    args.push("about:blank");
    const child = spawn(HELIUM, args, { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-4000);
      if (process.env.PC_BROWSER_DEBUG === "1") process.stderr.write(chunk);
    });
    const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    // A browser that dies mid-launch resets its pipes: that is the exit
    // below speaking, never a reason for this process to die.
    child.stdio[3].on("error", () => undefined);
    child.stdio[4].on("error", () => undefined);
    child.on("error", () => undefined);
    const cdp = new Cdp(child.stdio[3], child.stdio[4]);
    const ready = cdp.send("Browser.getVersion", {}, undefined, 15000);
    const first = await Promise.race([ready.then((v) => ({ ok: v })), exited.then((e) => ({ exit: e }))]);
    if (first.exit) {
      const reason = stderr.split("\n").filter((line) => /sandbox|namespace|FATAL|error/i.test(line)).slice(-3).join(" | ") || `exit ${first.exit.code ?? first.exit.signal}`;
      throw new Error(reason.slice(0, 600));
    }
    this.child = child;
    this.cdp = cdp;
    this.sandbox = sandbox;
    exited.then(({ code, signal }) => {
      log(`the browser exited (${code ?? signal})`);
      cdp.failAll(new Error("the browser exited"));
      if (this.child === child) {
        this.child = null;
        this.cdp = null;
        this.session = null;
        out({ event: "exit", code, signal });
      }
    });
    cdp.listeners.add((message) => this.onEvent(message));
    await cdp.send("Browser.setDownloadBehavior", { behavior: "deny" }).catch(() => undefined);
    await cdp.send("Target.setDiscoverTargets", { discover: true });
    // The tab Helium opens by itself is not the one we drive (attaching to it
    // can leave Page.enable unanswered): open our own and close the rest.
    const created = await cdp.send("Target.createTarget", { url: "about:blank" });
    this.targetId = created.targetId;
    const page = { targetId: created.targetId };
    const { targetInfos } = await cdp.send("Target.getTargets");
    for (const info of targetInfos) {
      if (info.type === "page" && info.targetId !== created.targetId) await cdp.send("Target.closeTarget", { targetId: info.targetId }).catch(() => undefined);
    }
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: page.targetId, flatten: true });
    this.session = sessionId;
    this.pages.clear();
    this.pages.set("", { name: "", targetId: page.targetId, sessionId, url: "about:blank", title: "" });
    this.active = "";
    await this.page("Page.enable");
    await this.page("Runtime.enable");
    await this.page("Page.addScriptToEvaluateOnNewDocument", { source: ONE_TAB_JS });
    await this.page("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
    await this.page("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => undefined);
    if (this.screencast) await this.startScreencast();
    log(`the browser is up (sandbox ${sandbox ? "on" : "off"})`);
  }

  page(method, params = {}, timeoutMs) {
    if (!this.cdp || !this.session) return Promise.reject(new Error("the browser is not running"));
    return this.cdp.send(method, params, this.session, timeoutMs);
  }

  /** Point every page op at one jar. "" is the profile's own tab. */
  usePage(name) {
    const page = this.pages.get(name);
    if (!page) throw new Error(`no jar named ${JSON.stringify(name)} is open in this browser; open it with the context op`);
    this.active = name;
    this.session = page.sessionId;
    this.targetId = page.targetId;
    this.url = page.url;
    this.title = page.title;
    return page;
  }

  /** Resolve the jar an op names (or the default one) -- and refuse a name this
   * browser never opened, instead of quietly acting on somebody else's jar: a read
   * that answers about the wrong account is the failure this whole feature exists
   * for. */
  async activate(name) {
    const wanted = String(name ?? "").trim();
    if (wanted === "" || wanted === this.active) return this.pages.get(this.active) ?? null;
    return this.usePage(wanted);
  }

  async browserContexts() {
    const answer = await this.cdp.send("Target.getBrowserContexts").catch(() => ({ browserContextIds: [] }));
    return Array.isArray(answer.browserContextIds) ? answer.browserContextIds : [];
  }

  /** How many pages each browser context holds, from the browser's own list: the
   * ledger's row is this driver's memory, and this is the fact. */
  async pagesPerContext() {
    const { targetInfos } = await this.cdp.send("Target.getTargets").catch(() => ({ targetInfos: [] }));
    const counts = new Map();
    for (const info of targetInfos) {
      if (info.type !== "page") continue;
      const id = info.browserContextId ?? "";
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  }

  /** The ledger as the panel reads it: the shared contract's rows, each with the pages
   * the browser says it holds, most recently used first. */
  async ledgerView() {
    const counts = await this.pagesPerContext().catch(() => new Map());
    return readLedger()
      .map((row) => ({ ...normaliseRow(row), hold: row.hold === true, pages: counts.get(row.browserContextId) ?? 0 }))
      .sort((a, b) => b.orderKey - a.orderKey);
  }

  /** Dispose every jar the bound cannot afford, least-recently-used first. */
  async reap({ keep = "" } = {}) {
    if (!this.cdp) return [];
    const rows = readLedger();
    const counts = await this.pagesPerContext();
    const candidates = rows
      .filter((row) => row.name !== keep)
      .map((row) => ({ name: row.name, born: row.born, used: row.used, hold: row.hold, pages: counts.get(row.browserContextId) ?? 0 }));
    const { dispose, refused } = selectDisposals({ rows: candidates, maxContexts: MAX_CONTEXTS, lastContext: candidates.length === rows.length && rows.length <= 1 });
    if (refused) log(`the jar reap refused: ${refused}`);
    const disposed = [];
    for (const name of dispose) {
      await this.disposeContext(name);
      disposed.push(name);
    }
    return disposed;
  }

  /** One jar gone: its pages, its cookie store, its ledger row. */
  async disposeContext(name) {
    const row = readLedger().find((entry) => entry.name === name);
    const page = this.pages.get(name);
    if (!row && !page) return false;
    const contextId = row?.browserContextId ?? "";
    if (contextId !== "" && this.cdp) {
      const { targetInfos } = await this.cdp.send("Target.getTargets").catch(() => ({ targetInfos: [] }));
      for (const info of targetInfos) {
        if (info.type === "page" && info.browserContextId === contextId) await this.cdp.send("Target.closeTarget", { targetId: info.targetId }).catch(() => undefined);
      }
      await this.cdp.send("Target.disposeBrowserContext", { browserContextId: contextId }).catch((error) => log(`the browser refused to dispose ${name}: ${error.message}`));
    }
    this.pages.delete(name);
    if (this.active === name) this.usePage("");
    writeLedger(readLedger().filter((entry) => entry.name !== name));
    out({ event: "context", name, disposed: true });
    return true;
  }

  /** Open (or find again) one jar with one page in it. */
  async openContext({ name, agent, hold } = {}) {
    const wanted = String(name ?? "").trim();
    if (wanted === "") throw new Error("context needs a name (the caller's own word, e.g. console:memdiet8)");
    await this.start();
    const rows = readLedger();
    const live = new Set(await this.browserContexts());
    const row = rows.find((entry) => entry.name === wanted);
    if (row && row.browserContextId && live.has(row.browserContextId) && this.pages.has(wanted)) {
      row.used = nowSeconds();
      if (hold !== undefined) row.hold = hold === true;
      writeLedger(rows);
      this.usePage(wanted);
      return { name: wanted, browserContextId: row.browserContextId, created: false };
    }
    const memory = memoryCurrent();
    if (memoryGate({ high: memory?.high, current: memory?.current, headroom: CONTEXT_HEADROOM_MIB * 1024 * 1024 }) === "refused") {
      const used = Math.round((Number(memory.current) || 0) / 1048576);
      const high = memory.high === "max" ? "unbounded" : `${Math.round((Number(memory.high) || 0) / 1048576)} MiB`;
      throw new Error(
        `a new jar needs ${CONTEXT_HEADROOM_MIB} MiB of headroom under this browser's memory bound and it has less: ` +
          `${used} MiB in use of ${high}. Close a jar with forget, or use the tab this browser already has.`,
      );
    }
    await this.reap({ keep: wanted });
    const { browserContextId } = await this.cdp.send("Target.createBrowserContext", { disposeOnDetach: false });
    const created = await this.cdp.send("Target.createTarget", { url: "about:blank", browserContextId });
    const { sessionId } = await this.cdp.send("Target.attachToTarget", { targetId: created.targetId, flatten: true });
    const setup = (method, params = {}) => this.cdp.send(method, params, sessionId).catch(() => undefined);
    await setup("Page.enable");
    await setup("Runtime.enable");
    await setup("Page.addScriptToEvaluateOnNewDocument", { source: ONE_TAB_JS });
    await setup("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
    await setup("Emulation.setFocusEmulationEnabled", { enabled: true });
    this.pages.set(wanted, { name: wanted, targetId: created.targetId, sessionId, url: "about:blank", title: "" });
    const kept = readLedger().filter((entry) => entry.name !== wanted);
    kept.push({ name: wanted, agent: String(agent ?? ""), born: nowSeconds(), used: nowSeconds(), hold: hold === true, browserContextId });
    writeLedger(kept);
    this.usePage(wanted);
    out({ event: "context", name: wanted, created: true });
    return { name: wanted, browserContextId, created: true };
  }

  onEvent(message) {
    const { method, params, sessionId } = message;
    if (method === "Target.targetCreated" && this.session && params.targetInfo.type === "page" && params.targetInfo.targetId !== this.targetId) {
      // A jar's own page is ours and stays. Any OTHER second page is the one-tab
      // rule's: close it, and open its address in the tab the agent and the person
      // share (the active jar's).
      const extra = params.targetInfo;
      for (const page of this.pages.values()) {
        if (page.targetId === extra.targetId) return;
      }
      this.cdp.send("Target.closeTarget", { targetId: extra.targetId }).catch(() => undefined);
      const checked = checkUrl(extra.url);
      if (checked.url && checked.url !== "about:blank") this.page("Page.navigate", { url: checked.url }).catch(() => undefined);
      return;
    }
    // The page each session belongs to, so a jar's page keeps its own address even
    // while another jar is the active one.
    let owner = null;
    for (const page of this.pages.values()) {
      if (page.sessionId === sessionId) owner = page;
    }
    if (!owner) return;
    const mine = owner.name === this.active;
    if (method === "Page.loadEventFired") {
      if (!mine) {
        this.refreshPageOf(owner);
        return;
      }
      const waiters = this.loadWaiters;
      this.loadWaiters = [];
      for (const resolve of waiters) resolve();
      this.refreshPage();
    } else if (method === "Page.frameNavigated" && !params.frame.parentId) {
      owner.url = params.frame.url;
      if (!mine) return;
      this.url = params.frame.url;
      out({ event: "page", url: this.url, title: this.title, context: this.active });
    } else if (method === "Page.javascriptDialogOpening") {
      // Nobody can answer a dialog in a headless page: alerts are accepted,
      // confirms and prompts dismissed, and the next answer says so.
      this.dialog = `${params.type}: ${String(params.message).slice(0, 300)}`;
      this.page("Page.handleJavaScriptDialog", { accept: params.type === "alert" || params.type === "beforeunload" }).catch(() => undefined);
    } else if (method === "Page.screencastFrame") {
      this.page("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => undefined);
      this.seq += 1;
      out({
        event: "frame",
        seq: this.seq,
        data: params.data,
        width: params.metadata?.deviceWidth ?? WIDTH,
        height: params.metadata?.deviceHeight ?? HEIGHT,
        url: this.url,
        title: this.title,
        context: this.active,
      });
    }
  }

  async refreshPage() {
    try {
      // The browser's own history entry, not the page's script context: a
      // page that reloads or replaces itself right after loading would answer
      // from the document that is going away.
      const { currentIndex, entries } = await this.page("Page.getNavigationHistory", {}, 5000);
      const entry = entries[currentIndex];
      this.url = entry?.url ?? this.url;
      this.title = entry?.title ?? "";
      out({ event: "page", url: this.url, title: this.title });
    } catch {
      // The page went away between the event and the read; the next one tells.
    }
  }

  async refreshPageOf(page) {
    try {
      const { currentIndex, entries } = await this.cdp.send("Page.getNavigationHistory", {}, page.sessionId, 5000);
      const entry = entries[currentIndex];
      page.url = entry?.url ?? page.url;
      page.title = entry?.title ?? "";
      if (page.name === this.active) {
        this.url = page.url;
        this.title = page.title;
      }
    } catch {
      // The page went away between the event and the read; the next one tells.
    }
  }

  async evaluate(expression, timeoutMs = 10000) {
    const answer = await this.page("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, timeoutMs);
    if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.exception?.description?.split("\n")[0] || "the page threw");
    return answer.result.value;
  }

  waitLoad(timeoutMs = NAV_TIMEOUT_MS) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      this.loadWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  takeDialog() {
    const dialog = this.dialog;
    this.dialog = null;
    return dialog;
  }

  async startScreencast() {
    await this.page("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: WIDTH, maxHeight: HEIGHT, everyNthFrame: 1 });
    // Headless sends a frame only when something paints: send the current
    // view at once so a viewer that just arrived is not looking at nothing.
    const shot = await this.page("Page.captureScreenshot", { format: "jpeg", quality: 60 }).catch(() => null);
    if (shot) {
      this.seq += 1;
      out({ event: "frame", seq: this.seq, data: shot.data, width: WIDTH, height: HEIGHT, url: this.url, title: this.title });
    }
  }

  async close() {
    const child = this.child;
    this.child = null;
    this.cdp = null;
    this.session = null;
    if (!child) return;
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
    await new Promise((resolve) => child.once("exit", resolve));
    clearTimeout(timer);
  }
}

const browser = new Browser();

async function settle(after) {
  // A click or a key may start a navigation: wait briefly for its load, never
  // for long, then report where the page is.
  await Promise.race([browser.waitLoad(4000), new Promise((resolve) => setTimeout(resolve, after))]);
  await browser.refreshPage();
}

function pageState(extra = {}) {
  // WHICH JAR ANSWERED, in every reply that reads or writes a page: a read that does
  // not say whose session it used is the bug this feature exists to end.
  const state = { url: browser.url, title: browser.title, sandbox: browser.sandbox, context: browser.active, ...extra };
  const dialog = browser.takeDialog();
  if (dialog) state.dialog = dialog;
  return state;
}

async function clickAt(x, y, button = "left", clickCount = 1) {
  await browser.page("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await browser.page("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount });
  await browser.page("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount });
}

async function pressKey(name) {
  const key = KEYS[name] ?? (typeof name === "string" && name.length === 1 ? { key: name, text: name } : null);
  if (!key) throw new Error(`unknown key ${JSON.stringify(name)}; one of ${Object.keys(KEYS).join(", ")} or a single character`);
  await browser.page("Input.dispatchKeyEvent", { type: key.text ? "keyDown" : "rawKeyDown", key: key.key, code: key.code, windowsVirtualKeyCode: key.keyCode, text: key.text });
  await browser.page("Input.dispatchKeyEvent", { type: "keyUp", key: key.key, code: key.code, windowsVirtualKeyCode: key.keyCode });
}

/** The children that left this driver's cgroup. Helium is not supposed to be one of
 * them (spec/contexts.md, "The bound that does not bind"). */
export function escapedChildren() {
  const mine = (() => {
    try {
      return readFileSync("/proc/self/cgroup", "utf8").trim();
    } catch {
      return "";
    }
  })();
  if (mine === "") return [];
  const escaped = [];
  let pids = [];
  try {
    pids = readdirSync("/proc").filter((entry) => /^\d+$/.test(entry));
  } catch {
    return [];
  }
  for (const pid of pids) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      if (parent !== process.pid) continue;
      const where = readFileSync(`/proc/${pid}/cgroup`, "utf8").trim();
      if (where !== mine) {
        const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").slice(0, 120);
        escaped.push({ pid: Number(pid), cgroup: where, argv: cmd });
      }
    } catch {
      // a process that went away between the listing and the read
    }
  }
  return escaped;
}

/** The ops table, exported so the shared contract's cases can hold the slice's
 * vocabulary against pc-agent-browser's schema/ops.json without a second list of
 * op names living in a test (vendor/pc-agent-browser/README.md). */
export const OPS = {
  async status() {
    const memory = memoryCurrent();
    return {
      running: browser.cdp !== null,
      sandbox: browser.sandbox,
      url: browser.url,
      title: browser.title,
      context: browser.active,
      screencast: browser.screencast,
      seq: browser.seq,
      maxContexts: MAX_CONTEXTS,
      contextHeadroomMiB: CONTEXT_HEADROOM_MIB,
      // THE BOUND THAT MAY NOT BIND (pc-agent-browser spec/contexts.md): Helium, like
      // Chromium, moves itself into its own app-*.scope when a user manager answers on
      // DBus, and that unit has MemoryMax=infinity. This reading is how a bound that
      // stopped binding is SEEN instead of inferred from an OOM elsewhere.
      memory: memory ? { ...memory, escaped: escapedChildren(), gate: memoryGate({ high: memory.high, current: memory.current, headroom: CONTEXT_HEADROOM_MIB * 1048576 }) } : null,
      contexts: await browser.ledgerView().catch(() => []),
    };
  },
  async context(args) {
    const opened = await browser.openContext(args);
    return { ...opened, url: browser.url, title: browser.title, context: browser.active, contexts: await browser.ledgerView() };
  },
  async start() {
    await browser.start();
    return OPS.status();
  },
  async navigate({ url }) {
    const checked = checkUrl(url);
    if (checked.error) throw new Error(checked.error);
    await browser.start();
    const load = browser.waitLoad();
    const answer = await browser.page("Page.navigate", { url: checked.url }, NAV_TIMEOUT_MS);
    // ERR_ABORTED is a navigation another one replaced (a click still landing,
    // a redirect the page made itself): wait for whatever loads, then say where
    // the page is. Every other error is the page's and is reported.
    if (answer.errorText && answer.errorText !== "net::ERR_ABORTED") throw new Error(`could not open ${checked.url}: ${answer.errorText}`);
    await load;
    await browser.refreshPage();
    return pageState();
  },
  async back() {
    await browser.start();
    const { currentIndex, entries } = await browser.page("Page.getNavigationHistory");
    if (currentIndex < 1) throw new Error("there is no earlier page in this tab");
    const load = browser.waitLoad(8000);
    await browser.page("Page.navigateToHistoryEntry", { entryId: entries[currentIndex - 1].id });
    await load;
    await browser.refreshPage();
    return pageState();
  },
  async snapshot() {
    await browser.start();
    const snap = await browser.evaluate(SNAPSHOT_JS);
    browser.url = snap.url;
    browser.title = snap.title;
    return pageState(snap);
  },
  async click({ ref, x, y }) {
    await browser.start();
    let point;
    if (ref !== undefined) {
      point = await browser.evaluate(RECT_JS(ref));
      if (point.error) throw new Error(point.error);
    } else if (Number.isFinite(x) && Number.isFinite(y)) {
      point = { x, y };
    } else {
      throw new Error("click needs a ref from a snapshot");
    }
    await clickAt(point.x, point.y);
    await settle(600);
    return pageState();
  },
  async type({ ref, text, submit, clear }) {
    await browser.start();
    if (typeof text !== "string") throw new Error("type needs text");
    if (ref !== undefined) {
      const focused = await browser.evaluate(FOCUS_JS(ref, clear !== false));
      if (focused.error) throw new Error(focused.error);
    }
    await browser.page("Input.insertText", { text });
    if (submit) {
      await pressKey("Enter");
      await settle(1000);
    }
    return pageState();
  },
  async key({ key }) {
    await browser.start();
    await pressKey(key);
    await settle(300);
    return pageState();
  },
  async scroll({ x = WIDTH / 2, y = HEIGHT / 2, dy = 600, dx = 0 }) {
    await browser.start();
    await browser.page("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: dx, deltaY: dy });
    return pageState();
  },
  async mouse({ type, x, y, button = "left", clickCount = 1 }) {
    // The person's own pointer, from the panel, in frame coordinates.
    await browser.start();
    if (type === "click") {
      await clickAt(x, y, button, clickCount);
      return pageState();
    }
    if (!["mouseMoved", "mousePressed", "mouseReleased"].includes(type)) throw new Error(`unknown mouse event ${type}`);
    await browser.page("Input.dispatchMouseEvent", { type, x, y, button, clickCount });
    return pageState();
  },
  async insert({ text }) {
    await browser.start();
    await browser.page("Input.insertText", { text: String(text ?? "") });
    return pageState();
  },
  async screenshot({ quality = 70 } = {}) {
    await browser.start();
    const shot = await browser.page("Page.captureScreenshot", { format: "jpeg", quality: Math.max(20, Math.min(90, Number(quality) || 70)) });
    return pageState({ data: shot.data, mimeType: "image/jpeg", width: WIDTH, height: HEIGHT });
  },
  async screencast({ on }) {
    browser.screencast = Boolean(on);
    if (!browser.cdp) return { screencast: browser.screencast, running: false };
    if (browser.screencast) await browser.startScreencast();
    else await browser.page("Page.stopScreencast").catch(() => undefined);
    return { screencast: browser.screencast, running: true };
  },
  async forget({ context } = {}) {
    const wanted = String(context ?? "").trim();
    if (wanted !== "") {
      // One jar: its pages, its cookies, its row. The rest keep their sign-ins.
      const gone = await browser.disposeContext(wanted);
      return { forgotten: gone, context: wanted, contexts: await browser.ledgerView() };
    }
    // Stop the browser and delete its profile: every sign-in it held is gone, and so
    // is every row that named one.
    await browser.close();
    rmSync(PROFILE, { recursive: true, force: true });
    browser.pages.clear();
    browser.active = "";
    browser.url = "about:blank";
    browser.title = "";
    return { forgotten: true };
  },
  async stop() {
    await browser.close();
    return { running: false };
  },
};

/** The ops that read or write a page, and therefore need the jar resolved first. */
const PAGE_OPS = new Set(["navigate", "back", "snapshot", "click", "type", "key", "scroll", "mouse", "insert", "screenshot"]);

async function handle(line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    out({ ok: false, error: "not JSON" });
    return;
  }
  const { id, op } = request;
  const run = Object.hasOwn(OPS, op) ? OPS[op] : null;
  if (!run) {
    out({ id, ok: false, error: `unknown op ${JSON.stringify(op)}` });
    return;
  }
  try {
    // ONE PLACE decides which jar an op acts on (pc-agent-browser spec/contexts.md):
    // args.context names it, absent means the profile's own tab, and a name this
    // browser never opened is a refusal rather than somebody else's session.
    if (PAGE_OPS.has(op)) await browser.activate(request.args?.context);
    out({ id, ok: true, result: await run(request.args ?? {}) });
  } catch (error) {
    out({ id, ok: false, error: String(error?.message ?? error).slice(0, 1000) });
  }
}

// THE RUN, AND ONLY WHEN THIS FILE IS THE PROGRAM (pc-tenant lane
// agent-browser-share, 2026-12-21). The shared contract's cases hold this driver's
// vocabulary and its URL rule against pc-agent-browser's schema, and the honest way
// to do that is to import THIS file and ask it -- not to keep a second list of op
// names in a test, which is the copy that goes stale. So the module exports what the
// cases need (OPS, checkUrl) and reads stdin only when node was pointed at it.
export function main() {
  // Requests run one at a time, in order: one tab, one pointer.
  let queue = Promise.resolve();
  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    if (line.trim() === "") return;
    queue = queue.then(() => handle(line));
  });
  lines.on("close", async () => {
    await queue.catch(() => undefined);
    await browser.close().catch(() => undefined);
    process.exit(0);
  });
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, async () => {
      await browser.close().catch(() => undefined);
      process.exit(0);
    });
  }
  out({ event: "ready", pid: process.pid });
}

// The zone runs this as `node <zone>/driver.mjs`, so argv[1] is this file. An
// import from anywhere else gets the exports and no stdin reader.
const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (entry !== "" && entry === import.meta.url) main();