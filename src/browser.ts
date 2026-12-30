#!/usr/bin/env node
// pc-browser driver — your agent's browser, inside the dev zone.
//
// This engine is DEVELOPED HERE (pc-agent-browser, issue #7) and vendored into
// the consumer as a release; the slice's copy of this file is byte-identical to
// what ships, and conformance/cases.json is what holds it.
//
// This process runs in `dev-tools` as the zone's `agent` uid, inside the
// memory-capped systemd scope the agent daemon starts it in, and it is the ONLY thing
// that can drive the browser:
//
//   - Helium starts with --remote-debugging-pipe, so CDP is fds 3 and 4 between
//     this process and the browser. There is no port, on loopback or anywhere;
//     nothing else in the zone, and nothing on the slice root, can attach.
//   - It speaks one narrow protocol on its own stdio (JSON lines), the stdio
//     of the agent daemon's `incus exec`. The vocabulary is schema/ops.json and
//     nothing else: navigate, snapshot, click, type, key, scroll, screenshot,
//     screencast, mouse, status, start, back, context (a jar), forget, stop.
//     There is no evaluate verb: the agent never runs its own script in a page.
//   - One tab. A page that opens a window is folded back into the one tab.
//   - stdin closing is the end: the browser is closed and the process exits,
//     so an idle stop in the agent daemon (it closes the exec) leaves nothing
//     behind.
//
// No dependencies: node builtins only, run by the zone's pinned node.
// Every line on stdout is one JSON object.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

// Everything the engine needs from the shared primitives (src/config.ts, log.ts, url.ts,
// jars.ts, memory.ts). The engine itself is the next thing to split -- launch, cdp, the
// Browser class -- and it stays in one file until the laptop needs those halves (issue #7,
// step 8).
import { HELIUM, PROFILE, WIDTH, HEIGHT, SCREEN_WIDTH, SCREEN_HEIGHT, XVFB, XKB_DIR, DISPLAY_MODE, NAV_TIMEOUT_MS, OP_DEADLINE_MS, LAUNCH_TIMEOUT_MS, HARD_STOP_GRACE_MS, SLOW_OP_MS, TEXT_MAX, REFS_MAX, profileRefusal } from "./config.ts";
import { out, log } from "./log.ts";
import { checkUrl, frameUrlAllowed } from "./url.ts";
import { MAX_CONTEXTS, CONTEXT_HEADROOM_MIB, nowSeconds, normaliseRow, selectDisposals, readLedger, writeLedger } from "./jars.ts";
import { memoryGate, memoryCurrent, memoryNote } from "./memory.ts";
import { giveHollowKey } from "./webauthn.ts";
import { SecondClient } from "./second.ts";
import { Downloads, SECOND } from "./downloads.ts";
import { nameWindows } from "./atoms.ts";

// The deadline of the request being handled (set in handle(); Infinity when an
// exported op is called directly by a contract case).
let opDeadline = Infinity;
const opRemaining = (cap = Infinity) => {
  const byOp = opDeadline === Infinity ? Infinity : opDeadline - Date.now();
  return Math.max(1, Math.min(cap, byOp));
};

/** The last lines of a Helium stderr capture as one line an error can carry:
 * the cause is usually the last thing the process said, not the timeout. */
function stderrSnippet(text, max = 600) {
  const lines = String(text ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const tail = lines.slice(-3).join(" | ");
  return tail.length > max ? tail.slice(-max) : tail;
}

/** What a Helium exit (or a spawn that never became a process) says, with the
 * stderr tail attached: "Helium exited (1): ..." names the cause a timeout hides. */
function exitReason(stderr, exit) {
  const tail = stderrSnippet(stderr);
  if (exit?.error) return `Helium could not start: ${exit.error.message}${tail ? `: ${tail}` : ""}`;
  const status = exit?.code !== undefined && exit?.code !== null ? exit.code : exit?.signal;
  return `Helium exited (${status ?? "unknown"})${tail ? `: ${tail}` : ""}`;
}

/** An X authority file with one MIT-MAGIC-COOKIE-1 entry and a fresh cookie.
 *
 * WHY THE SCREEN NEEDS ONE (2026-12-23): the browser's tree, its profile and its CDP pipe
 * are private to uid 3000 on purpose (the consumer's browser-own-user decision: the
 * agent's shell must not read the browser's sign-ins). A display server reachable by every
 * uid in the zone would put that back: any X client that can connect can read the screen's
 * pixels (XGetImage) and drive its input (XTEST), which is the browser's session. So the
 * server is started with an authority file only this process and Helium can read, and a
 * peer without the cookie is refused at the socket.
 *
 * The record is Xau's own wire shape: family, address, number, name, data, each length
 * prefixed by two bytes. FamilyWild (65535) and an empty address/number match any host and
 * any display, which is what a private, unix-socket-only server needs. */
function writeXauthority(file) {
  // WRITTEN ONCE PER PROCESS, and never through a name somebody else made: the directory is
  // the browser's own 0700 home, but a driver that trusted an existing path would read a
  // cookie another process planted. So a fresh name, and any file already at it goes.
  rmSync(file, { force: true });
  const u16 = (value) => {
    const buf = Buffer.alloc(2);
    buf.writeUInt16BE(value, 0);
    return buf;
  };
  const field = (value) => {
    const buf = Buffer.from(value);
    return Buffer.concat([u16(buf.length), buf]);
  };
  const cookie = randomBytes(16);
  const record = Buffer.concat([u16(65535), field(""), field(""), field("MIT-MAGIC-COOKIE-1"), field(cookie)]);
  writeFileSync(file, record, { mode: 0o600 });
  return cookie;
}

/** THE SCREEN THE BROWSER HAS TO ITSELF (src/config.ts, DISPLAY_MODE "screen").
 *
 * A headed browser needs a display; a piercloud slice has no desktop, so the display is
 * this process's own child: an X server of a stated size, with a pointer, that Helium's
 * window sits on. The laptop runs the same shape (issue #7 steps 7-8), so both faces of the
 * package launch one way and a page answers the same about the machine on either.
 *
 * MEASURED 2026-12-23 in a 3 GiB / 2 vCPU unprivileged container with this tree, this
 * binary and this engine (the sandbox the launch shape was chosen in):
 *
 *   shape                     display PSS   browser PSS   HeadlessChrome   pointer/hover
 *   --headless=new (before)         0 MiB       447 MiB   yes              false / false
 *   Xvfb                 (this)   46-49 MiB    454-474 MiB   no             true  / true
 *   sway WLR_BACKENDS=headless     21 MiB       514 MiB   no               false / false
 *   weston headless-backend        16 MiB       496 MiB   no               false / false
 *
 * and the two compositors also lost the page's focus (hasFocus false) and, on sway, put a
 * 1616x893 window on a 1600x900 output — the "window bigger than the screen" flaw v0.1.2
 * took off the laptop. The X server is the cheapest shape that is also TRUE about input and
 * focus: its core pointer is a device the page can really see (media queries answer it, X
 * has one whether or not a hand is on it) and the only window is the one on screen. The
 * compositors need a device to be created for them, which an unprivileged zone cannot do
 * (/dev/uinput is not there: the dev zone's own restrictions).
 *
 * -displayfd is how the server says which display number it took, so there is no race and
 * no state: the number arrives on a pipe when the screen is ready. -terminate makes the
 * screen die with the browser (its last client), so a driver killed while the browser lives
 * leaves nothing holding memory in the scope. -nolisten tcp keeps it off every socket but
 * the unix one. */
class Screen {
  constructor() {
    this.child = null;
    this.display = "";
    this.authority = "";
    this.stderr = "";
    /** Closes this process's own connection to the screen (src/atoms.ts). */
    this.letGo = () => undefined;
  }

  /** Start the screen (idempotent), and hand back \":<n>\" when it answers. */
  async start(deadline = Date.now() + LAUNCH_TIMEOUT_MS) {
    if (DISPLAY_MODE !== "screen") return "";
    // REUSE NOTHING, AND LET THE OLD SERVER BE GONE FIRST (2026-12-23). This screen dies with
    // its LAST CLIENT (-terminate), so a server still running when a new launch begins is the
    // ORDINARY state after a browser death: alive for a moment, doomed. Handing Helium that
    // :N would hand it a display that stops listening moments later — the relaunch that "keeps
    // its sign-ins" would fail with nothing to see — and starting a second server beside a
    // dying one makes two processes race for the same /tmp/.X<n>-lock. So the previous child
    // is stopped and WAITED FOR (bounded), and then a number is asked for.
    if (this.child) await this.stopAndWait();
    if (!existsSync(XVFB)) {
      throw new Error(
        `no X server at ${XVFB}: this launch shape runs the browser headed on a screen of its own, and the slice carries the server in the browser's tree (its role's archive). PC_BROWSER_XVFB names it, and PC_BROWSER_DISPLAY=existing runs on the display this process was given instead.`,
      );
    }
    const where = dirname(PROFILE);
    mkdirSync(where, { recursive: true, mode: 0o700 });
    // One authority file per driver process: the mode is applied at creation, and a name that
    // included anything shared would be a name a second browser under the same HOME rewrites.
    this.authority = `${where}/xauthority-${process.pid}`;
    const cookie = writeXauthority(this.authority);
    // THE SCREEN'S OWN TREE (measured 2026-12-23 in a noble container that had only the
    // browser's tree): an X server needs a keymap, and it compiles it with xkbcomp out of the
    // xkb data beside it. The slice's base image carries neither at the system paths — the
    // browser's tree does — so both are derived from the binary's own path, which is the same
    // <prefix>/usr/bin layout for a tree at /opt/pc-browser/lib and for a system /usr/bin.
    // Without this the server answers "Failed to activate virtual core keyboard" and exits.
    const prefix = dirname(dirname(XVFB));
    const xkbdir = XKB_DIR || `${prefix}/share/X11/xkb`;
    const screenEnv = { ...process.env };
    if (existsSync(`${prefix}/bin/xkbcomp`)) screenEnv.PATH = `${prefix}/bin:${screenEnv.PATH || "/usr/bin:/bin"}`;
    const args = [
      "-auth", this.authority,
      "-displayfd", "3",
      "-screen", "0", `${SCREEN_WIDTH}x${SCREEN_HEIGHT}x24`,
      "-nolisten", "tcp",
      "-terminate",
    ];
    if (existsSync(xkbdir)) args.push("-xkbdir", xkbdir);
    const child = spawn(XVFB, args, { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], env: screenEnv });
    this.child = child;
    this.stderr = "";
    // THE SCREEN DIES WITH ITS LAST CLIENT (-terminate), i.e. with Helium. So its exit is a
    // NORMAL event in this driver's life, not only a launch failure: the next start() must
    // start a new server instead of handing Helium a display number nothing is listening on.
    // (Measured 2026-12-23: the engine's own restart path is exactly this — "keeps its
    // sign-ins across a browser death" is a relaunch, and a stale :N makes every relaunch fail.)
    child.once("exit", (code, signal) => {
      if (this.child !== child) return;
      log(`the screen exited (${code ?? signal ?? "unknown"})${this.stderr ? ": " + stderrSnippet(this.stderr) : ""}`);
      this.child = null;
      this.display = "";
      rmSync(this.authority, { force: true });
      this.authority = "";
    });
    child.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-2000);
      if (process.env.PC_BROWSER_DEBUG === "1") process.stderr.write(chunk);
    });
    child.stdio[3].on("error", () => undefined);
    const exited = new Promise((resolveExit) => {
      child.once("error", (error) => resolveExit({ error }));
      child.once("exit", (code, signal) => resolveExit({ code, signal }));
    });
    const ready = new Promise((resolveReady, rejectReady) => {
      let seen = "";
      child.stdio[3].on("data", (chunk) => {
        seen += chunk.toString("utf8");
        const line = seen.split("\n")[0];
        if (!seen.includes("\n")) return;
        if (/^\d+$/.test(line.trim())) resolveReady(`:${line.trim()}`);
        else rejectReady(new Error(`the X server named neither a display nor a reason: ${line.slice(0, 200)}`));
      });
      exited.then((exit) => {
        if (exit.error) rejectReady(new Error(`the X server could not start: ${exit.error.message}`));
        else rejectReady(new Error(`the X server exited (${exit.code ?? exit.signal}) before it answered${this.stderr ? `: ${stderrSnippet(this.stderr)}` : ""}`));
      });
    });
    const timer = new Promise((_, rejectTimeout) => {
      setTimeout(() => rejectTimeout(new Error(`the X server did not answer within ${Math.round((deadline - Date.now()) / 1000)} s${this.stderr ? `: ${stderrSnippet(this.stderr)}` : ""}`)), Math.max(1, deadline - Date.now()));
    });
    try {
      const display = await Promise.race([ready, timer]);
      this.display = display;
      const { letGo, problem } = await nameWindows(display, cookie);
      if (problem) log(`a page that is filmed may end the browser: ${problem}`);
      // Without this, the empty name would start the browser with no screen at all.
      if (this.child !== child) throw new Error("the X server ended before the browser started");
      this.letGo = letGo;
      return display;
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  /** stop(), but the caller waits: SIGTERM, a SIGKILL after a grace, and never longer than
   * `ms`. start() uses it so the next server is not racing a dying one for a display number;
   * stop() stays synchronous for the exit paths, where nothing follows. */
  async stopAndWait(ms = 3000) {
    const child = this.child;
    if (!child) return;
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // already gone
      }
      const gone = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), Math.max(1, ms - 1500));
        child.once("exit", () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      if (!gone) {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 1500);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    }
    // The exit handler normally cleared these; a second call (or one landing mid-exit) is
    // where the rest of the state is let go.
    if (this.child === child) {
      this.child = null;
      this.display = "";
    }
    if (this.authority) rmSync(this.authority, { force: true });
    this.authority = "";
  }

  stop() {
    const child = this.child;
    this.child = null;
    this.display = "";
    if (this.authority) rmSync(this.authority, { force: true });
    this.authority = "";
    if (!child) return;
    try {
      child.kill("SIGTERM");
    } catch {
      // already gone
    }
    setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }, 2000).unref?.();
  }
}

class Cdp {
  constructor(write, read) {
    this.write = write;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = null;
    this.listeners = new Set();
    /** The live view's engine, when it has a session of its own (src/second.ts). */
    this.second = null;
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
          const { resolve, reject, pass } = this.pending.get(message.id);
          this.pending.delete(message.id);
          if (pass) pass(message.error ? { error: message.error } : { result: message.result ?? {} });
          else if (message.error) reject(new Error(message.error.message || "CDP error"));
          else resolve(message.result ?? {});
        } else if (message.method) {
          if (this.second?.onEvent(message)) continue;
          for (const listener of this.listeners) listener(message);
        }
      }
    });
  }

  send(method, params = {}, sessionId, timeoutMs = 30000) {
    // A browser that is already gone must not make each later request wait out
    // its own (30 s) timeout on a dead pipe: the exit reason IS the answer.
    if (this.closed) return Promise.reject(this.closed);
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

  /** One call of the live view's engine: its answer goes back as it came, and it waits as long as the
   * engine does. */
  pass(method, params, sessionId, answer) {
    if (this.closed) return answer({ error: { code: -32000, message: this.closed.message } });
    const id = this.nextId++;
    this.pending.set(id, { pass: answer });
    this.write.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
  }

  failAll(error) {
    if (!this.closed) this.closed = error;
    // The exit event says it of a browser that died, but not of one that was replaced or stopped.
    if (this.second) out({ event: "cdp-ended" });
    this.second = null;
    for (const { reject } of this.pending.values()) reject?.(error);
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

/** How long a picture may take before the frame on the screen is taken instead. */
const CAPTURE_LATE_MS = 3000;
/** No picture at all by then means the graphics hang: the frame on the screen comes at once from a page that still draws. */
const NO_PICTURE_MS = 15_000;
/** So long after a fresh browser (or a crash) every answer says that there was one: a chat that had a page in the old one may not
 * have asked for it. */
const FRESH_TOLD_MS = 600_000;
/** The JPEG quality of the live view. */
const LIVE_QUALITY = 60;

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

// THE BROWSER SAYS WHOSE IT IS WITH A MARK, NOT WITH navigator.webdriver (2026-12-29). Chromium sets
// webdriver to true for any browser that is driven over a pipe, and a site's robot check reads that
// one value, so the person's own errands failed on it. The launch turns it off
// (--disable-blink-features=AutomationControlled). A page that refuses an agent, such as a feed the
// person answers in, reads this mark as well, so the two go together: a page that can't be marked
// is not opened, and the flag is never set without the mark.
const MARK_JS = `try{localStorage.setItem("home-updates.automated","1")}catch(e){}`;

// NO PAGE FILMS ANOTHER ONE. The launch lets a tab be captured without a question, for the live view's engine, whose own
// page (an address that exists nowhere else) keeps the call. It goes with the mark, so into every tab and every frame, those
// in a process of their own too.
const NO_CAPTURE_JS = `if(location.origin!=="https://pi-capture.invalid"&&window.MediaDevices)MediaDevices.prototype.getDisplayMedia=()=>Promise.reject(new DOMException("Permission denied","NotAllowedError"))`;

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
    /** Who waits for the next frame, whether or not the live view is on (picture()). */
    this.frameTakers = [];
    this.seq = 0;
    this.url = "about:blank";
    this.title = "";
    this.loadWaiters = [];
    this.dialog = null;
    this.starting = null;
    // THE BROWSER'S OWN SCREEN (src/config.ts DISPLAY_MODE): the X server this driver
    // starts, when the shape is "screen". null means the browser is on the display it was
    // given, or headless.
    this.screen = new Screen();
    /** The graphics process this browser started with, and whether a page gave no picture or no answer in time (broken()). */
    this.graphics = null;
    this.hung = "";
    /** The last fresh browser that took the place of one with pages in it (restart()). */
    this.fresh = null;
    // What a page would see: "the browser has a display" is a fact the ops report and the
    // activation below depends on.
    this.shown = false;
    // The browser contexts whose jar page is being created right now (issue #16): a
    // targetCreated for one of these is the jar's own page arriving before its reply.
    this.jarPagesOpening = new Set<string>();
    // The current Helium child's last stderr, so an error can name what it said.
    this.stderrTail = "";
    // THE JARS (pc-agent-browser spec/contexts.md): one entry per browser context this
    // driver opened, keyed by the caller's NAME (never by the CDP id, which is
    // per-process). "" is the profile's own context -- the one tab this browser has
    // always had, and the one every op uses until a jar is asked for.
    this.pages = new Map();
    this.active = "";
    // Files a page hands over (src/downloads.ts). Its calls are the browser's own, not a page's.
    // A download event names a frame and never a jar, so what the browser says of its contexts,
    // sessions and frames is kept here: context id -> jar, session -> jar, frame -> jar.
    this.contextJars = new Map<string, string>();
    this.sessionJars = new Map<string, string>();
    this.frameJars = new Map<string, string>();
    /** A second program's tab -> the tab that opened it. */
    this.openers = new Map<string, string>();
    this.downloads = new Downloads(
      (method, params) => (this.cdp ? this.cdp.send(method, params, undefined, 10000) : Promise.reject(new Error("the browser is not running"))),
      () => [...this.contextJars.keys()],
      (download) => {
        const opener = this.openers.get(download.frame);
        if (this.cdp?.second) out({ event: "download", download: { ...download, ...(opener ? { opener } : {}) } });
      },
    );
  }

  async start() {
    if (this.cdp) return;
    if (this.starting) return this.starting;
    const deadline = opDeadline === Infinity ? Date.now() + OP_DEADLINE_MS : opDeadline;
    this.starting = (async () => {
      const wantSandbox = process.env.PC_BROWSER_SANDBOX !== "off";
      try {
        await this.launch(wantSandbox, deadline);
      } catch (error) {
        if (!wantSandbox) throw error;
        // A failed sandbox launch leaves no time or no need for the fallback when
        // the request's own budget is already spent.
        if (deadline - Date.now() < 1000) throw error;
        log(`the browser did not start with Chromium's sandbox (${error.message}); starting without it, the dev zone is the boundary`);
        await this.launch(false, deadline);
      }
    })();
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  async launch(sandbox, deadline = Date.now() + OP_DEADLINE_MS) {
    if (!existsSync(HELIUM)) throw new Error(`no browser at ${HELIUM}`);
    // The profile is this browser's memory (cookies, sign-ins, the jar ledger). A profile in a
    // temporary root is a memory a sweep deletes, so it is refused before anything is started
    // into it; the default is never in one and only an override can be (src/config.ts).
    const refused = profileRefusal(PROFILE);
    if (refused) throw new Error(refused);
    mkdirSync(PROFILE, { recursive: true, mode: 0o700 });
    if (!["screen", "existing", "headless"].includes(DISPLAY_MODE)) {
      throw new Error(`PC_BROWSER_DISPLAY=${DISPLAY_MODE} is not one of screen, existing or headless (src/config.ts)`);
    }
    // THE SCREEN FIRST, THEN THE BROWSER ON IT (src/config.ts DISPLAY_MODE). The screen is
    // this process's child, so its lifetime is the browser's: -terminate ends it when Helium
    // does, and close() ends it either way.
    const own = await this.screen.start(Math.min(deadline, Date.now() + LAUNCH_TIMEOUT_MS));
    const shown = own !== "" || DISPLAY_MODE === "existing";
    if (DISPLAY_MODE === "existing" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      throw new Error("PC_BROWSER_DISPLAY=existing, and this process has neither DISPLAY nor WAYLAND_DISPLAY: there is no seat to run the browser on");
    }
    const env = own === "" ? process.env : { ...process.env, DISPLAY: own, XAUTHORITY: this.screen.authority };
    const args = [];
    if (!shown) {
      args.push("--headless=new");
      // THE SCREEN IS AT LEAST THE WINDOW (measured 2026-12-23). Left to itself, --headless=new
      // states an 800x600 screen, so with --window-size=1280,800 a page read innerWidth 1272
      // against screen.width 800 — a value no real machine reports. A headless browser's screen
      // IS virtual, so it is stated here rather than left at a default: the SAME screen this
      // engine really gives the browser in the screen shape above, so the rollback shape and the
      // shipped shape agree about the machine they are on.
      args.push(`--screen-info={${SCREEN_WIDTH}x${SCREEN_HEIGHT}}`);
    }
    args.push(
      "--remote-debugging-pipe",
      // What the live view's engine captures its tabs with: the tab whose title carries its marker,
      // without the question nobody could answer.
      "--auto-accept-this-tab-capture",
      "--auto-select-tab-capture-source-by-title=__pi_capture__",
      // With MARK_JS only, never alone.
      "--disable-blink-features=AutomationControlled",
      // A page rendered ahead of the click has no session of ours yet, so no mark.
      "--disable-features=Prerender2",
      `--user-data-dir=${PROFILE}`,
      `--window-size=${WIDTH},${HEIGHT}`,
      "--force-device-scale-factor=1",
      "--renderer-process-limit=2",
      "--disable-extensions",
      // Helium carries uBlock Origin as a component extension: its background
      // page is a renderer of ~110 MB that a capped browser cannot afford
      // (browser-unify measured eleven of them wedging the laptop's browser).
      "--disable-component-extensions-with-background-pages",
      // --enable-unsafe-swiftshader is an ALLOWANCE, not a claim: it lets the browser use the
      // software renderer the pin ships (SwiftShader) where there is no GPU to use. Measured
      // 2026-12-23: with it both shapes answer WebGL 1 and 2 through ANGLE/SwiftShader, 35
      // extensions, maxTexture 8192 — the real software renderer, reporting itself by name, which
      // is what a machine with no usable GPU is. Without it, --headless=new answers no WebGL at
      // all (0 extensions, getContext('webgl') null); a headed browser on the private X server
      // answers WebGL either way, and this flag costs nothing where a GPU exists.
      "--enable-unsafe-swiftshader",
      "--disable-dev-shm-usage",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--no-first-run",
      "--no-default-browser-check",
      "--mute-audio",
      "--password-store=basic",
      "--lang=en-US",
    );
    // --disable-gpu ONLY WHERE THERE IS NO GPU TO USE (2026-12-23). On the browser's own X
    // server there is none (a slice's zone has none, and that screen is software), and the
    // headless rollback shape keeps the argv it shipped with. On a seat this driver was HANDED
    // ("existing") the line is not said at all: that machine may have a GPU, and a flag that made
    // its WebGL report SwiftShader would be a false description of hardware it has.
    if (own !== "" || !shown) args.push("--disable-gpu");
    if (!sandbox) args.push("--no-sandbox");
    args.push("about:blank");
    const child = spawn(HELIUM, args, { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], env });
    // The browser is on a display and the display is this process's: say which, once, before
    // anything else in the launch can fail, so a log names the shape it was trying.
    this.shown = shown;
    if (shown) log(`the browser's screen: ${own || process.env.DISPLAY || process.env.WAYLAND_DISPLAY} ${own ? `${SCREEN_WIDTH}x${SCREEN_HEIGHT} (this driver's own X server)` : "(the display this driver was given)"}`);
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-4000);
      this.stderrTail = stderr;
      if (process.env.PC_BROWSER_DEBUG === "1") process.stderr.write(chunk);
    });
    // A spawn that never became a process (ENOENT, EACCES) fires 'error' and NO
    // 'exit': both end the launch, and the error's message is the cause.
    const exited = new Promise((resolve) => {
      child.once("error", (error) => resolve({ error }));
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    // A browser that dies mid-launch resets its pipes: that is the exit
    // below speaking, never a reason for this process to die.
    child.stdio[3].on("error", () => undefined);
    child.stdio[4].on("error", () => undefined);
    const cdp = new Cdp(child.stdio[3], child.stdio[4]);
    // One launch attempt is bounded by both the request's budget and the launch's
    // own ceiling: a slow CDP setup call can never outlive either.
    const launchDeadline = Math.min(deadline, Date.now() + LAUNCH_TIMEOUT_MS);
    const left = () => Math.max(1, launchDeadline - Date.now());
    try {
      const ready = cdp.send("Browser.getVersion", {}, undefined, left());
      const first = await Promise.race([ready.then((value) => ({ ok: value })), exited]);
      if (first.exit) throw new Error(exitReason(stderr, first.exit));
      this.child = child;
      this.cdp = cdp;
      this.sandbox = sandbox;
      this.targetId = null;
      this.session = null;
      this.graphics = null;
      this.hung = "";
      this.stderrTail = stderr;
      exited.then((exit) => {
        const reason = exitReason(stderr, exit);
        // The exit reason is the answer every later send on this pipe gets at
        // once, instead of each waiting out its own 30 s timeout on a dead pipe.
        cdp.failAll(new Error(reason));
        if (this.child === child) {
          // A load that was in flight is over too: nothing is coming to load.
          this.releaseLoadWaiters();
          log(`the browser exited: ${reason}`);
          this.fresh = { why: "died", at: Date.now() };
          this.forgetPages();
          this.child = null;
          this.cdp = null;
          this.session = null;
          out({ event: "exit", code: exit.code, signal: exit.signal });
        }
      });
      cdp.listeners.add((message) => this.onEvent(message));
      // Downloads go through this process, never straight into SHARE (src/downloads.ts). A browser
      // that will not take that setting saves nothing at all.
      this.downloads.reset();
      for (const known of [this.contextJars, this.sessionJars, this.frameJars, this.openers]) known.clear();
      await this.downloads.allow().catch(async (error) => {
        log(`downloads stay off: ${error?.message ?? error}`);
        await cdp.send("Browser.setDownloadBehavior", { behavior: "deny" }, undefined, left()).catch(() => undefined);
      });
      await cdp.send("Target.setDiscoverTargets", { discover: true }, undefined, left());
      // A new tab waits before its first script until onWaiting lets it go: it may run for a moment
      // before the one-tab rule closes it.
      await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "page" }] }, undefined, left());
      // The tab Helium opens by itself is not the one we drive (attaching to it
      // can leave Page.enable unanswered): open our own and close the rest.
      const created = await cdp.send("Target.createTarget", { url: "about:blank" }, undefined, left());
      this.targetId = created.targetId;
      const page = { targetId: created.targetId };
      const { targetInfos } = await cdp.send("Target.getTargets", {}, undefined, left());
      for (const info of targetInfos) {
        if (info.type === "page" && info.targetId !== created.targetId) await cdp.send("Target.closeTarget", { targetId: info.targetId }, undefined, left()).catch(() => undefined);
      }
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: page.targetId, flatten: true }, undefined, left());
      this.session = sessionId;
      this.pages.clear();
      this.pages.set("", { name: "", targetId: page.targetId, sessionId, url: "about:blank", title: "" });
      this.active = "";
      await this.page("Runtime.enable", {}, left());
      await this.mark(sessionId, left());
      await this.page("Page.addScriptToEvaluateOnNewDocument", { source: ONE_TAB_JS }, left());
      await giveHollowKey((method, params) => this.page(method, params, left())).catch((error) => log(`a page that asks for a passkey will wait: ${error?.message ?? error}`));
      if (!shown) {
        // THE HEADLESS SHAPE STATES ITS VIEWPORT, the headed one HAS it (2026-12-23). An override
        // in a browser with a window makes innerWidth/outerWidth disagree with a real window's
        // chrome — a page can see outerHeight == innerHeight, which no browser with a toolbar
        // reports. So the emulation stays with the shape that has no window, and nowhere else.
        await this.page("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false }, left());
        await this.page("Emulation.setFocusEmulationEnabled", { enabled: true }, left()).catch(() => undefined);
      }
      // THE PAGE THE AGENT (AND THE PERSON) IS LOOKING AT IS THE ONE ON SCREEN.
      await this.showOnScreen(page.targetId);
      // NOT startScreencast() here: its two CDP calls are bounded by the request's
      // budget too, and a slow screenshot must not fail the launch (it used to kill
      // the browser and retry it with --no-sandbox). OPS.screencast starts it.
      this.screen.letGo();
      log(`the browser is up (sandbox ${sandbox ? "on" : "off"})`);
    } catch (error) {
      // A failed launch leaves nothing behind for the --no-sandbox fallback to
      // trip over (the profile's SingletonLock is held by the live process).
      cdp.failAll(error);
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
      // AND THE SCREEN LEAVES NOTHING BEHIND EITHER (2026-12-23). -terminate ends the server
      // when its last client DISCONNECTS; a launch that failed before Helium ever connected
      // leaves a server with no client to disconnect, so it would sit there for the life of
      // the machine. The fallback re-launch below starts a screen of its own, so nothing is
      // lost by ending this one here — and it is waited for, so the next start cannot race it.
      await this.screen.stopAndWait();
      if (this.child === child) {
        this.child = null;
        this.cdp = null;
        this.session = null;
        this.sandbox = null;
      }
      throw error;
    }
  }

  /** The mark (MARK_JS) in every document this session will show, before its first script, and in
   * every frame that gets a process of its own. It throws when the browser refuses: the caller
   * then does not open the page. */
  mark(sessionId, timeoutMs) {
    const send = (method, params) => this.cdp.send(method, params, sessionId, timeoutMs);
    return Promise.all([
      send("Page.enable", {}),
      send("Page.addScriptToEvaluateOnNewDocument", { source: MARK_JS }),
      send("Page.addScriptToEvaluateOnNewDocument", { source: NO_CAPTURE_JS }),
      send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "iframe" }] }),
    ]);
  }

  /** A page or a frame that waits before its first script (Target.setAutoAttach): it gets the mark
   * and goes on. The go-ahead is sent behind the mark and not after its answer, because a waiting
   * tab answers nothing and the page that opened it stands still with it; the browser takes them
   * in this order. The launch has already shown that this browser takes the mark. A page this
   * driver is opening itself is marked on the session that drives it, before it goes anywhere. */
  async onWaiting({ sessionId, targetInfo }) {
    if (!this.cdp) return;
    const ours = targetInfo.type === "page" && this.isOurs(targetInfo);
    try {
      await Promise.all([ours ? null : this.mark(sessionId, 5000), this.cdp.send("Runtime.runIfWaitingForDebugger", {}, sessionId, 5000)]);
      if (ours) await this.cdp?.send("Target.detachFromTarget", { sessionId }, undefined, 5000);
    } catch (error) {
      // Closing a frame's target closes the whole page, so a frame is only spoken of: it is slow or
      // gone, and its mark still stands before the go-ahead. A tab the one-tab rule has closed
      // meanwhile ends here too, and that is no news.
      if (targetInfo.type === "iframe") log(`a frame did not answer when it got its mark: ${error.message}`);
      else if (!ours) this.cdp?.send("Target.closeTarget", { targetId: targetInfo.targetId }, undefined, 5000).catch(() => undefined);
    }
  }

  /** The launch's own tab, a jar's page, or the page of a jar being opened right now. */
  isOurs(info) {
    if (!this.session || info.targetId === this.targetId) return true;
    for (const page of this.pages.values()) {
      if (page.targetId === info.targetId) return true;
    }
    return this.jarPagesOpening.has(String(info.browserContextId ?? ""));
  }

  /** A page of this driver's, or one that such a page opened: the live view's engine never gets it. */
  isOursOrFromOurs(info) {
    return this.isOurs(info) || [...this.pages.values()].some((page) => page.targetId === info.openerId);
  }

  /** The live view's engine comes (or comes again) and goes. */
  async second(on) {
    await this.cdp?.second?.close();
    if (!on) return;
    await this.start();
    await new SecondClient(this.cdp, (info) => info.type === "page" && this.isOursOrFromOurs(info), (message) => out({ event: "cdp", message })).open(opRemaining(10000));
  }

  page(method, params = {}, timeoutMs) {
    if (!this.cdp || !this.session) return Promise.reject(new Error("the browser is not running"));
    return this.cdp.send(method, params, this.session, opRemaining(timeoutMs ?? 30000));
  }

  /** Point every page op at one jar. "" is the profile's own tab. */
  usePage(name) {
    const page = this.pages.get(name);
    if (!page) throw new Error(`no jar named ${JSON.stringify(name)} is open in this browser${this.fresh ? ", which was started afresh since" : ""}; open it with the context op`);
    this.active = name;
    this.session = page.sessionId;
    this.targetId = page.targetId;
    this.url = page.url;
    this.title = page.title;
    // ASKED, NOT AWAITED, HERE: usePage is synchronous and every caller of it is not a page
    // op. An op goes through activate() below, which waits for the activation, so the spec's
    // ordering ("before the op runs") is the code's.
    this.showOnScreen(page.targetId);
    return page;
  }

  /** THE PAGE THE AGENT IS DRIVING IS THE ONE ON SCREEN (2026-12-23).
   *
   * A tab in the background reports document.visibilityState "hidden" and document.hasFocus()
   * false: the page a site sees is a page nobody is looking at, and it is also the everyday
   * failure — the person in the panel watching a page the agent is not driving, or the agent
   * clicking through a page nobody can see. One call fixes both, and it is a REAL activation:
   * Chromium raises the target and gives its widget the focus. In a headless browser the call
   * is a no-op, which is why the headless shape leaned on Emulation.setFocusEmulationEnabled
   * and this arm does not: on a screen, focus is a fact, not an emulation.
   *
   * It is best-effort on purpose: a page that has just been created can be closed by the
   * one-tab rule in the same breath, and an activation that fails must not fail the op that
   * asked for it — the page's own reply says where it is. */
  async showOnScreen(targetId) {
    if (!this.cdp || !this.shown || !targetId) return;
    await this.cdp.send("Target.activateTarget", { targetId }, undefined, opRemaining(2000)).catch(() => undefined);
  }

  /** Resolve the jar an op names (or the default one) -- and refuse a name this
   * browser never opened, instead of quietly acting on somebody else's jar: a read
   * that answers about the wrong account is the failure this whole feature exists
   * for. */
  async activate(name) {
    const wanted = String(name ?? "").trim();
    const page = wanted === "" || wanted === this.active ? this.pages.get(this.active) ?? null : this.usePage(wanted);
    // THE ACTIVATION IS WAITED FOR WHEN AN OP ASKS (2026-12-23): a page op must not run against
    // a page the browser is still bringing to the front, or the page answers
    // visibilityState "hidden" to a site that asks during the op.
    if (page) await this.showOnScreen(page.targetId);
    return page;
  }

  async browserContexts() {
    const answer = await this.cdp.send("Target.getBrowserContexts", {}, undefined, opRemaining(5000)).catch(() => ({ browserContextIds: [] }));
    return Array.isArray(answer.browserContextIds) ? answer.browserContextIds : [];
  }

  /** How many pages each browser context holds, from the browser's own list: the
   * ledger's row is this driver's memory, and this is the fact. */
  async pagesPerContext() {
    const { targetInfos } = await this.cdp.send("Target.getTargets", {}, undefined, opRemaining(5000)).catch(() => ({ targetInfos: [] }));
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
      this.downloads.gone(name);
      await this.cdp.send("Target.disposeBrowserContext", { browserContextId: contextId }).catch((error) => log(`the browser refused to dispose ${name}: ${error.message}`));
      this.contextJars.delete(contextId);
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
    if (wanted === "") throw new Error("context needs a name (the caller's own word, e.g. console:alice)");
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
    const { browserContextId } = await this.cdp.send("Target.createBrowserContext", { disposeOnDetach: false }, undefined, opRemaining(10000));
    // Recorded BEFORE the create: its targetCreated event arrives first (issue #16).
    this.jarPagesOpening.add(String(browserContextId));
    this.contextJars.set(String(browserContextId), wanted);
    let created;
    let sessionId;
    try {
      created = await this.cdp.send("Target.createTarget", { url: "about:blank", browserContextId }, undefined, opRemaining(10000));
      ({ sessionId } = await this.cdp.send("Target.attachToTarget", { targetId: created.targetId, flatten: true }, undefined, opRemaining(10000)));
      await this.mark(sessionId, opRemaining(10000));
    } catch (error) {
      this.jarPagesOpening.delete(String(browserContextId));
      this.contextJars.delete(String(browserContextId));
      await this.cdp?.send("Target.disposeBrowserContext", { browserContextId }, undefined, 5000).catch(() => undefined);
      throw error;
    }
    const setup = (method, params = {}) => this.cdp.send(method, params, sessionId).catch(() => undefined);
    await setup("Runtime.enable");
    await setup("Page.addScriptToEvaluateOnNewDocument", { source: ONE_TAB_JS });
    await giveHollowKey((method, params = {}) => this.cdp.send(method, params, sessionId)).catch((error) => log(`a page that asks for a passkey will wait: ${error?.message ?? error}`));
    await this.downloads.allow(String(browserContextId)).catch((error) => log(`downloads stay off in this jar: ${error?.message ?? error}`));
    if (!this.shown) {
      await setup("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
      await setup("Emulation.setFocusEmulationEnabled", { enabled: true });
    }
    this.pages.set(wanted, { name: wanted, targetId: created.targetId, sessionId, url: "about:blank", title: "" });
    this.jarPagesOpening.delete(String(browserContextId));
    const kept = readLedger().filter((entry) => entry.name !== wanted);
    kept.push({ name: wanted, agent: String(agent ?? ""), born: nowSeconds(), used: nowSeconds(), hold: hold === true, browserContextId });
    writeLedger(kept);
    this.usePage(wanted);
    out({ event: "context", name: wanted, created: true });
    return { name: wanted, browserContextId, created: true };
  }

  /** Which jar a frame belongs to: a tab, popup or framed process says its context when this driver is
   * attached to it, and a frame inside one is announced on that one's session. */
  noteFrame(method, params, sessionId) {
    let frame = "";
    let jar: string | undefined;
    if (method === "Target.attachedToTarget") {
      frame = params.targetInfo.targetId;
      // This driver's mark is on every tab, so it is attached to a second program's too: those files aren't a jar's. A frame
      // in a process of its own is announced on its page's session.
      const { targetInfo } = params;
      const theirs = targetInfo.type === "page" ? this.cdp?.second && !this.isOursOrFromOurs(targetInfo) : this.sessionJars.get(sessionId) === SECOND;
      jar = theirs ? SECOND : (this.contextJars.get(String(targetInfo.browserContextId ?? "")) ?? "");
      this.sessionJars.set(params.sessionId, jar);
      if (theirs && targetInfo.openerId) {
        this.openers.set(frame, targetInfo.openerId);
        if (this.openers.size > 500) this.openers.delete(this.openers.keys().next().value);
      }
    } else if (method === "Target.detachedFromTarget") {
      this.sessionJars.delete(params.sessionId);
    } else if (method === "Page.frameAttached" || method === "Page.frameNavigated") {
      frame = params.frameId ?? params.frame.id;
      jar = this.sessionJars.get(sessionId);
    }
    if (frame === "" || jar === undefined) return;
    this.frameJars.delete(frame);
    this.frameJars.set(frame, jar);
    // A page may make frames without end: the oldest are forgotten, and never a jar's own page.
    if (this.frameJars.size <= 5000) return;
    const tabs = new Set([...this.pages.values()].map((page) => page.targetId));
    for (const oldest of this.frameJars.keys()) {
      if (tabs.has(oldest)) continue;
      this.frameJars.delete(oldest);
      break;
    }
  }

  onEvent(message) {
    const { method, params, sessionId } = message;
    this.noteFrame(method, params, sessionId);
    // Of a frame nobody knows, every jar of the ops is told, but not while the file may be a second program's.
    if (this.downloads.onEvent(method, params, this.frameJars.get(params?.frameId) ?? (this.cdp?.second ? SECOND : null))) return;
    if (method === "Target.attachedToTarget" && params.waitingForDebugger) {
      this.onWaiting(params);
      return;
    }
    if (method === "Target.targetCreated" && this.session && params.targetInfo.type === "page" && params.targetInfo.targetId !== this.targetId) {
      // A jar's own page is ours and stays. Any OTHER second page is the one-tab
      // rule's: close it, and open its address in the tab the agent and the person
      // share (the active jar's).
      const extra = params.targetInfo;
      for (const page of this.pages.values()) {
        if (page.targetId === extra.targetId) return;
      }
      // THE PAGE OF A JAR BEING OPENED RIGHT NOW (pc-agent-browser #16, 2026-12-23).
      // Target.createTarget answers AFTER the browser has announced the target, so the
      // jar's own page reached this arm before openContext could register it, and the
      // rule below closed it: a jar opened, the ledger said pages: 0, and every page op
      // in it answered "Session with given id not found". A jar mid-open is a fact
      // this process knows and the event does not, so it is recorded before the call.
      if (this.jarPagesOpening.has(String(extra.browserContextId ?? ""))) return;
      // A tab of the live view's engine, or one that its page opened.
      if (this.cdp.second && !this.isOursOrFromOurs(extra)) return;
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
    } else if (method === "Page.frameNavigated") {
      const child = Boolean(params.frame.parentId);
      if (!frameUrlAllowed(params.frame.url, { child })) {
        this.leave(owner, params.frame.url);
        return;
      }
      if (child) return;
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
      for (const taker of this.frameTakers) if (taker.sessionId === sessionId) taker.take(params.data);
      if (!this.screencast) return;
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

  /** A tab that reached an address no page may be on: back to about:blank. */
  leave(page, from) {
    log(`a page went to ${String(from).slice(0, 200)}, which this browser does not open; back to about:blank`);
    page.url = "about:blank";
    page.title = "";
    if (page.name === this.active) {
      this.url = page.url;
      this.title = page.title;
    }
    this.cdp?.send("Page.navigate", { url: "about:blank" }, page.sessionId).catch(() => undefined);
  }

  async refreshPage(timeoutMs = 5000) {
    try {
      // The browser's own history entry, not the page's script context: a
      // page that reloads or replaces itself right after loading would answer
      // from the document that is going away.
      const { currentIndex, entries } = await this.page("Page.getNavigationHistory", {}, timeoutMs);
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

  /** Every navigation waiting for a load event that will now never come: a browser
   * that died under a page op is not going to fire Page.loadEventFired, and its
   * waiter would sit out the request's whole budget before answering "ok" about a
   * browser that is gone. MEASURED: an OOM-killed Helium
   * under one navigate made the navigate answer in 25 075 ms; with this it is the
   * exit's own answer. */
  releaseLoadWaiters() {
    const waiters = this.loadWaiters;
    this.loadWaiters = [];
    for (const resolve of waiters) resolve();
  }

  waitLoad(timeoutMs = NAV_TIMEOUT_MS) {
    const wait = opRemaining(timeoutMs);
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, wait);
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

  /** The page's REAL viewport, from the browser: WIDTH/HEIGHT are the window this driver
   * asks for, and the viewport inside it is smaller by the browser's own chrome. Reporting
   * the window as the size of a screenshot was the headless shape's licence (an override made
   * the two equal); a headed page's screenshot is of the viewport, so it says so. */
  async viewport() {
    const metrics = await this.page("Page.getLayoutMetrics", {}, 5000).catch(() => null);
    const css = metrics?.cssLayoutViewport ?? metrics?.layoutViewport ?? {};
    const width = Math.round(Number(css.clientWidth) || 0);
    const height = Math.round(Number(css.clientHeight) || 0);
    // NO FALLBACK TO THE WINDOW: reporting WIDTHxHEIGHT when the measurement failed would be
    // the very lie this exists to stop (the headless shape stated the window as the image
    // size). null says "not measured", and a reader can tell the two apart.
    if (width <= 0 || height <= 0) return { width: null, height: null };
    return { width, height };
  }

  /** The page as a JPEG. A CAPTURE WAITS FOR NEW FRAMES, and a heavy 3D page without a GPU takes seconds
   * for each (measured 2026-12-30: 800,000 triangles, 5 s a frame, no answer in 30 s). A screencast hands
   * over the frame that is on the screen at once, so that is the answer when the capture is late, and late says so. */
  async picture(quality) {
    const captured = this.page("Page.captureScreenshot", { format: "jpeg", quality });
    captured.catch(() => undefined);
    let timer;
    const late = new Promise((resolve) => (timer = setTimeout(resolve, CAPTURE_LATE_MS)));
    const shot = await Promise.race([captured, late]);
    clearTimeout(timer);
    if (shot) return { data: shot.data, late: false };
    // Only this page's frame will do: another jar's page may still have one on its way.
    let taker;
    const frame = new Promise((resolve) => this.frameTakers.push((taker = { sessionId: this.session, take: resolve })));
    try {
      // One that runs has sent its last frame already: a new one starts with the frame on the screen.
      await this.page("Page.stopScreencast", {}, 5000).catch(() => undefined);
      // Without it the capture may still answer.
      await this.cast(quality, 5000).catch(() => undefined);
      return await Promise.race([frame.then((data) => ({ data, late: true })), captured.then(({ data }) => ({ data, late: false }))]);
    } finally {
      this.frameTakers = this.frameTakers.filter((other) => other !== taker);
      // The live view goes on at its own quality; nobody waits for that.
      this.page("Page.stopScreencast", {}, 5000)
        .catch(() => undefined)
        .then(() => (this.screencast ? this.cast(LIVE_QUALITY, 5000) : undefined))
        .catch((error) => log(`the live view did not start again after a screenshot: ${error?.message ?? error}`));
    }
  }

  /** The graphics process's pid, or null when there is none (or the browser does not say). */
  async graphicsPid() {
    const { processInfo } = await this.cdp.send("SystemInfo.getProcessInfo", {}, undefined, opRemaining(2000));
    return processInfo.find(({ type }) => type === "GPU")?.id ?? null;
  }

  /** Why this browser is not worth another page, or "". A heavy 3D page can take the graphics process down, and
   * pages opened after that draw nothing or take 25 s for everything (measured on a piercloud, 2026-12-29). */
  async broken() {
    if (!this.cdp) return "";
    // A page that was only busy answers again by now; one that gave no picture is not asked twice.
    if (this.hung === "page" && (await this.page("Runtime.evaluate", { expression: "1" }, 1500).then(() => true, () => false))) this.hung = "";
    if (this.hung) return "hung";
    const now = await this.graphicsPid().catch(() => undefined);
    if (now === undefined) return "";
    this.graphics ??= now;
    return this.graphics === now ? "" : "graphics";
  }

  /** A fresh browser on the same profile: its sign-ins stay, a jar's go with it. More than one chat may use this
   * browser, so what was open is counted and never named: an address can be private to another chat. The other chats
   * hear of it in their own next answers (pageState's fresh). */
  async restart(why) {
    const jars = this.pages.size - (this.pages.has("") ? 1 : 0);
    const first = this.active === "" ? this.url : this.pages.get("")?.url;
    const closed = { pages: jars + (first && first !== "about:blank" ? 1 : 0), jars };
    log(`a fresh browser (${why})`);
    await this.close();
    this.forgetPages();
    this.fresh = { why, at: Date.now() };
    await this.start();
    if (this.screencast) this.cast(LIVE_QUALITY, 5000).catch((error) => log(`the live view did not start in the fresh browser: ${error?.message ?? error}`));
    return { why, closed };
  }

  /** The browser is gone and its pages with it: no later op may take a jar for open or tell an old address. */
  forgetPages() {
    this.pages.clear();
    this.active = "";
    this.url = "about:blank";
    this.title = "";
  }

  /** The page's frames as they are drawn. */
  cast(quality, timeoutMs) {
    return this.page("Page.startScreencast", { format: "jpeg", quality, maxWidth: WIDTH, maxHeight: HEIGHT, everyNthFrame: 1 }, timeoutMs);
  }

  async startScreencast() {
    // A screencast that is ALREADY running is this call's own outcome, not its
    // failure: Chromium answers "Screencast is already active" whenever a stop was
    // lost (a killed link, an op cut by its budget), and failing the poll for that
    // would leave the panel with no status at all while the browser was fine.
    await this.cast(LIVE_QUALITY, 10000).catch((error) => {
      if (!/already active/i.test(String(error?.message ?? error))) throw error;
    });
    // Headless sends a frame only when something paints: send the current
    // view at once so a viewer that just arrived is not looking at nothing.
    const { data } = await this.picture(LIVE_QUALITY).catch(() => ({ data: null }));
    if (data) {
      const view = await this.viewport();
      this.seq += 1;
      out({ event: "frame", seq: this.seq, data, width: view.width, height: view.height, url: this.url, title: this.title });
    }
  }

  async close() {
    const child = this.child;
    this.child = null;
    this.cdp = null;
    this.session = null;
    this.releaseLoadWaiters();
    if (!child) {
      // Nothing of the browser is left, so nothing may be left of its screen either: a server
      // with no client would hold memory in a scope whose whole point is the bound.
      this.screen.stop();
      return;
    }
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
    await new Promise((resolve) => child.once("exit", resolve));
    clearTimeout(timer);
    this.screen.stop();
  }
}

const browser = new Browser();

async function settle(after) {
  // A click or a key may start a navigation: wait briefly for its load, never
  // for long, then report where the page is.
  await Promise.race([browser.waitLoad(4000), new Promise((resolve) => setTimeout(resolve, after))]);
  await browser.downloads.brief(4000, browser.active);
  await browser.refreshPage();
}

function pageState(extra = {}) {
  // WHICH JAR ANSWERED, in every reply that reads or writes a page: a read that does
  // not say whose session it used is the bug this feature exists to end.
  const state = { url: browser.url, title: browser.title, sandbox: browser.sandbox, context: browser.active, ...extra };
  const dialog = browser.takeDialog();
  if (dialog) state.dialog = dialog;
  const downloads = browser.downloads.take(browser.active);
  if (downloads.length > 0) state.downloads = downloads;
  if (browser.fresh && !extra.restarted && Date.now() - browser.fresh.at < FRESH_TOLD_MS) {
    state.fresh = { why: browser.fresh.why, seconds: Math.round((Date.now() - browser.fresh.at) / 1000) };
  }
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
      // WHAT SCREEN THIS BROWSER IS ON (2026-12-23). A headed browser's shape is a fact the
      // panel and the operator read, not something to infer from an argv: "" is a browser with
      // no display (the headless rollback shape), ":N" is the X server this driver started,
      // and screen carries the size only when the screen is the driver's own.
      display: browser.shown ? browser.screen.display || process.env.DISPLAY || process.env.WAYLAND_DISPLAY || "" : "",
      screen: browser.screen.display ? { width: SCREEN_WIDTH, height: SCREEN_HEIGHT } : null,
      maxContexts: MAX_CONTEXTS,
      contextHeadroomMiB: CONTEXT_HEADROOM_MIB,
      // THE BOUND THAT MAY NOT BIND (pc-agent-browser spec/contexts.md): Helium, like
      // Chromium, moves itself into its own app-*.scope when a user manager answers on
      // DBus, and that unit has MemoryMax=infinity. This reading is how a bound that
      // stopped binding is SEEN instead of inferred from an OOM elsewhere.
      memory: memory ? { ...memory, escaped: escapedChildren(), gate: memoryGate({ high: memory.high, current: memory.current, headroom: CONTEXT_HEADROOM_MIB * 1048576 }) } : null,
      contexts: await browser.ledgerView().catch(() => []),
      downloads: browser.downloads.list(),
    };
  },
  async context(args) {
    const opened = await browser.openContext(args);
    return { ...opened, url: browser.url, title: browser.title, context: browser.active, contexts: await browser.ledgerView() };
  },
  async start({ restart } = {}) {
    if (restart === true && browser.cdp) await browser.restart("asked");
    else await browser.start();
    return OPS.status();
  },
  async navigate({ url, restart, context }) {
    const checked = checkUrl(url);
    if (checked.error) throw new Error(checked.error);
    const deadline = opDeadline === Infinity ? Date.now() + OP_DEADLINE_MS : opDeadline;
    const left = () => Math.max(1, deadline - Date.now());
    // One op, one budget: a stuck launch or CDP call must answer with what
    // stalled inside the front's cut, not hang until the link is killed.
    const within = (promise, what) => {
      promise.catch(() => undefined);
      let timer;
      const expiry = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} did not answer within ${OP_DEADLINE_MS / 1000} s`)), left());
      });
      return Promise.race([promise, expiry]).finally(() => clearTimeout(timer));
    };
    let download;
    let restarted;
    try {
      const broken = await browser.broken();
      const why = restart === true && browser.cdp ? "asked" : broken;
      // By itself only while no jar and no tab of a second program is open: a jar's sign-ins or what somebody typed
      // there would go with the old browser, so that is asked for.
      if (why === "asked" || (why && browser.pages.size < 2 && !browser.cdp?.second?.tabs.size)) {
        // The jar this call is for (named, or the one in use) goes with the old browser: it is opened again, empty,
        // and never the default page instead.
        const jar = String(context ?? "").trim() || browser.active;
        const row = readLedger().find((entry) => entry.name === jar);
        restarted = await within(browser.restart(why), "starting a fresh browser");
        if (jar !== "") await within(browser.openContext({ name: jar, agent: row?.agent, hold: row?.hold }), "opening the jar again");
      }
      await within(browser.start(), "starting the browser");
      const load = browser.waitLoad(left());
      // An address that answers with a file loads no page: the download beginning is the answer.
      download = browser.downloads.next(browser.active);
      const file = download.news.then(() => browser.downloads.brief(4000, browser.active));
      const answer = await browser.page("Page.navigate", { url: checked.url }, Math.min(NAV_TIMEOUT_MS, left()));
      // ERR_ABORTED is a navigation another one replaced (a click still landing,
      // a redirect the page made itself): wait for whatever loads, then say where
      // the page is. Every other error is the page's and is reported.
      if (answer.errorText && answer.errorText !== "net::ERR_ABORTED") throw new Error(answer.errorText);
      await Promise.race([load, file]);
      await browser.refreshPage(Math.min(5000, left()));
      browser.graphics ??= await browser.graphicsPid().catch(() => null);
      return pageState(restarted ? { restarted } : broken ? { broken } : {});
    } catch (error) {
      const detail = String(error?.message ?? error);
      const tail = stderrSnippet(browser.stderrTail);
      // When the browser said something before it stopped answering, the error
      // carries it: "Page.navigate timed out (Helium said: ...)" names the cause.
      const said = tail !== "" && !detail.includes(tail) ? ` (Helium said: ${tail})` : "";
      throw new Error(`could not open ${checked.url}: ${detail}${said}`);
    } finally {
      download?.leave();
    }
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
    // What this op waited in the queue is not the page's fault: only the full time says that the browser hangs.
    const wait = opRemaining(NO_PICTURE_MS);
    let timer;
    const none = new Promise((_, reject) => {
      timer = setTimeout(() => {
        if (wait === NO_PICTURE_MS) browser.hung = "picture";
        reject(new Error(`this page gave no picture in ${Math.round(wait / 1000)} s: it is too heavy to draw here, or the browser hangs`));
      }, wait);
    });
    const { data, late } = await Promise.race([browser.picture(Math.max(20, Math.min(90, Number(quality) || 70))), none]).finally(() => clearTimeout(timer));
    if (!late) browser.hung = "";
    const view = await browser.viewport();
    // Without its graphics process a page's 3D part is blank, and the picture alone does not say why.
    const broken = await browser.broken();
    return pageState({ data, mimeType: "image/jpeg", width: view.width, height: view.height, late, ...(broken ? { broken } : {}) });
  },
  async screencast({ on }) {
    browser.screencast = Boolean(on);
    if (browser.screencast) {
      // Asking for the live view is asking for the browser: never return
      // running:true while only the driver link is alive.
      await browser.start();
      await browser.startScreencast();
      return { screencast: true, running: true };
    }
    if (!browser.cdp) return { screencast: false, running: false };
    await browser.page("Page.stopScreencast").catch(() => undefined);
    return { screencast: false, running: true };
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
  async cdp({ on }) {
    await browser.second(Boolean(on));
    return { open: Boolean(on), running: browser.cdp !== null };
  },
  async stop() {
    await browser.close();
    browser.forgetPages();
    return { running: false };
  },
};

/** The ops that read or write a page, and therefore need the jar resolved first. */
const PAGE_OPS = new Set(["navigate", "back", "snapshot", "click", "type", "key", "scroll", "mouse", "insert", "screenshot"]);

async function handle(line, receivedAt = Date.now()) {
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
  // THE REQUEST'S OWN BUDGET, from when its line arrived: a request queued behind
  // another answers "busy" at once instead of dying at the caller's 45 s bound.
  const deadline = receivedAt + OP_DEADLINE_MS;
  if (deadline - Date.now() <= 0) {
    out({ id, ok: false, error: `the browser was busy with another request and could not start ${op} within ${OP_DEADLINE_MS / 1000} s; try again` });
    return;
  }
  const previousDeadline = opDeadline;
  opDeadline = deadline;
  let timer;
  try {
    // ONE PLACE decides which jar an op acts on (pc-agent-browser spec/contexts.md):
    // args.context names it, absent means the profile's own tab, and a name this
    // browser never opened is a refusal rather than somebody else's session.
    if (PAGE_OPS.has(op)) await browser.activate(request.args?.context);
    const work = run(request.args ?? {});
    work.catch(() => undefined);
    // The op's own bound answers first and names what stalled (an address, a stage);
    // this one is the hard stop for the ops that have none, a moment later so it never
    // talks over a better sentence.
    const budget = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`the browser did not answer ${op} within ${OP_DEADLINE_MS / 1000} s; try again`)), Math.max(1, deadline + HARD_STOP_GRACE_MS - Date.now()));
    });
    out({ id, ok: true, result: await Promise.race([work, budget]) });
  } catch (error) {
    const said = String(error?.message ?? error);
    // A page that answers nothing keeps the next address waiting too (measured on a piercloud, 2026-12-29: 25 s each).
    // Not an address that is slow to answer: that is the site's, and the page before it is fine.
    if (PAGE_OPS.has(op) && op !== "navigate" && browser.cdp && !browser.hung && /timed out|did not answer/.test(said)) browser.hung = "page";
    out({ id, ok: false, error: said.slice(0, 1000) });
  } finally {
    clearTimeout(timer);
    opDeadline = previousDeadline;
    // From the line's ARRIVAL, not from this op's start: an op queued behind a slow
    // one is slow for the caller too, and that wait was invisible before.
    const took = Date.now() - receivedAt;
    if (took >= SLOW_OP_MS) log(`${op} took ${took} ms${memoryNote()}`);
  }
}

// THE RUN, AND ONLY WHEN THIS FILE IS THE PROGRAM. The shared contract's cases hold
// this driver's vocabulary and its URL rule against pc-agent-browser's schema, and the
// honest way to do that is to import THIS file and ask it -- not to keep a second list
// of op names in a test, which is the copy that goes stale. So the module exports what
// the cases need (OPS, checkUrl) and reads stdin only when node was pointed at it.
export function main() {
  // Nothing this driver or Helium creates is for everyone. In the shared folder the
  // setgid bit makes the group the agent's, so the agent reads those files; in the
  // profile the group is the browser's own, under a 0700 home.
  process.umask(0o007);
  // Requests run one at a time, in order: one tab, one pointer.
  let queue = Promise.resolve();
  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    if (line.trim() === "") return;
    // The engine's own words don't stand in the ops' line: a page op may take seconds.
    if (line.startsWith('{"cdp":')) return void browser.cdp?.second?.take(JSON.parse(line).cdp);
    const receivedAt = Date.now();
    queue = queue.then(() => handle(line, receivedAt));
  });
  lines.on("close", () => {
    // The end of stdin is the end: close the browser now even while a request
    // is stuck in the queue (awaiting it kept the zone scope alive behind a
    // hung navigate, and the next launch then hit "Unit pc-browser.scope was
    // already loaded"). The timer is the last word if close() itself stalls.
    setTimeout(() => process.exit(0), 4000).unref();
    browser.close().catch(() => undefined).finally(() => process.exit(0));
  });
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, async () => {
      await browser.close().catch(() => undefined);
      process.exit(0);
    });
  }
  out({ event: "ready", pid: process.pid });
}

// There is no entry guard here: the two entries are bin/pc-browser.mjs (this
// repo: `node bin/pc-browser.mjs driver`) and the bundle's own footer
// (tools/bundle.mjs, which the zone runs as `node <zone>/driver.mjs`). An import
// from anywhere else gets the exports and no stdin reader, which is what a
// conformance runner and the agent daemon's link test both do.