// What happens to a file a page hands over: the browser saves it in a folder of its own inside
// the profile, and when it is whole this process copies it into the one folder the browser user
// and the agent share (SHARE). Chromium never writes into SHARE itself, because the agent can
// plant a symlink there; the copy goes through openShareFile and always makes a NEW file, so an
// existing one is never overwritten.
//
// The limits are about the machine's disk: SHARE holds at most DOWNLOAD_MAX_FILES files and
// DOWNLOAD_MAX_MIB together (deleting files there makes room again), and DOWNLOAD_RESERVE_MIB stays
// free. A size the site did not announce is checked while it arrives, a file that stops arriving gives
// its place back, and one the browser never spoke of is stopped where it is found (sweep).
//
// A file belongs to the jar whose page handed it over, and only that jar's answers name it. One of a second program's page
// (src/second.ts) is told to that program, and to nobody else.
import { closeSync, createReadStream, createWriteStream, lstatSync, mkdirSync, readdirSync, rmSync, statfsSync, constants as fsConstants } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { DOWNLOAD_MAX_FILES, DOWNLOAD_MAX_MIB, DOWNLOAD_RESERVE_MIB, DOWNLOAD_STALL_S, PROFILE, SHARE } from "./config.ts";
import { log } from "./log.ts";
import { openShareFile } from "./share.ts";

/** The "jar" of a second program's files: no jar can be called that. */
export const SECOND = "\u0000second";
const MIB = 1048576;
/** How many finished downloads are remembered for the next answer. */
const TOLD_MAX = 20;
/** What must arrive of a file in DOWNLOAD_STALL_S for it to go on: a byte now and then keeps no place. */
const PACE_BYTES = 65536;

/** A site's file name as one plain name: no path, no character that ends a line, hides or turns the
 * text around it, no leading dot, and short enough for any filesystem with its ending kept. A site may
 * send a name of any length, so it is cut before anything counts its bytes. */
export function safeName(suggested) {
  const last = String(suggested ?? "").split(/[\/\\]/).pop() ?? "";
  const clean = last.replace(/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/gu, "").trim().replace(/^\.+/, "");
  if (clean === "") return "download";
  const dot = clean.lastIndexOf(".");
  const ending = dot > 0 && clean.length - dot <= 12 ? clean.slice(dot) : "";
  let stem = [...(ending === "" ? clean : clean.slice(0, dot)).slice(0, 400)].slice(0, 200).join("");
  while (Buffer.byteLength(stem + ending) > 200) stem = [...stem].slice(0, -1).join("");
  return stem + ending;
}

/** "Report.zip", "Report (2).zip", ... */
export function numbered(name, n) {
  if (n < 2) return name;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
}

/** Why this download may not go on, or "" when it may. Every size in bytes. The room asked for is the
 * file twice, because the copy into SHARE exists beside the saved file for a moment; `coming` is the
 * same room for the other files still on their way. */
export function downloadRefusal({ size, received = 0, files, held, free, coming = 0, running = 0 }, limits = { files: DOWNLOAD_MAX_FILES, bytes: DOWNLOAD_MAX_MIB * MIB, reserve: DOWNLOAD_RESERVE_MIB * MIB }) {
  const whole = Math.max(Number(size) || 0, Number(received) || 0);
  const others = running > 0 ? ` (${running} still on the way counted in)` : "";
  if (files >= limits.files) return `the folder for downloads already holds ${files} files${others}; delete the ones you no longer need`;
  if (held + whole > limits.bytes) return `the folder for downloads holds at most ${Math.round(limits.bytes / MIB)} MiB and this would go over it${others}; delete what you no longer need`;
  if (free - coming - (whole - (Number(received) || 0)) - whole < limits.reserve) return "there is not enough free disk space on this machine for it";
  return "";
}

/** Where a file came from, as a host: a file a page made itself (blob:) came from that page. */
export function hostOf(url) {
  try {
    const { host, origin } = new URL(url);
    return host || (origin === "null" ? "" : new URL(origin).host);
  } catch {
    return "";
  }
}

/** `jar` is the name of the jar whose page handed it over ("" is the profile's own tab), null when the
 * browser did not say. `moved` is when it last got PACE_BYTES further, and `paced` how far that was; `waited` that an answer has already waited. */
type Download = { guid: string; frame: string; name: string; from: string; jar: string | null; state: "running" | "done" | "failed"; received: number; total: number; path?: string; why?: string; told: boolean; moved: number; paced: number; copying: boolean; waited: boolean };

export class Downloads {
  incoming = join(PROFILE, "incoming-files");
  all = new Map<string, Download>();
  waiters: Array<{ jar: string; resolve: () => void }> = [];
  watch;
  strangers = new Map<string, number>();
  send;
  jars;
  tell;

  /** `send` speaks to the browser itself; `jars` names the browser contexts that are open besides the
   * profile's own; `tell` hears of a second program's files, as they begin and as they end. */
  constructor(send, jars = () => [], tell: (news) => void = () => {}) {
    this.send = send;
    this.jars = jars;
    this.tell = tell;
  }

  /** An empty folder of the browser's own, and Chromium told to save there under a name it makes up.
   * Called per browser context: a jar has a download setting of its own. */
  async allow(browserContextId?: string) {
    mkdirSync(this.incoming, { recursive: true, mode: 0o700 });
    await this.send("Browser.setDownloadBehavior", {
      behavior: "allowAndName",
      downloadPath: this.incoming,
      eventsEnabled: true,
      ...(browserContextId ? { browserContextId } : {}),
    });
  }

  /** A new browser: what an earlier one left half saved is gone. */
  reset() {
    clearInterval(this.watch);
    this.strangers.clear();
    this.watch = setInterval(() => {
      this.giveUpStalled();
      this.sweep();
    }, 2000);
    this.watch.unref();
    rmSync(this.incoming, { recursive: true, force: true });
    for (const one of this.all.values()) if (one.state === "running") this.end(one, "failed", "the browser stopped before it was whole");
  }

  /** What SHARE holds now, without following anything in it. */
  held() {
    let files = 0;
    let bytes = 0;
    for (const entry of readdirSync(SHARE)) {
      try {
        const st = lstatSync(join(SHARE, entry));
        files += 1;
        bytes += st.isFile() ? st.size : 0;
      } catch {
        // gone between the listing and the read
      }
    }
    for (const one of this.all.values()) {
      if (one.state !== "running") continue;
      files += 1;
      bytes += Math.max(one.total, one.received);
    }
    return { files, held: bytes };
  }

  refusal(one: Download) {
    try {
      const { files, held } = this.held();
      const free = Math.min(...[SHARE, this.incoming].map((dir) => statfsSync(dir)).map((disk) => disk.bavail * disk.bsize));
      const others = [...this.all.values()].filter((other) => other !== one && other.state === "running");
      const coming = others.reduce((sum, other) => sum + 2 * Math.max(other.total, other.received) - other.received, 0);
      return downloadRefusal({ size: one.total, received: one.received, files: files - 1, held: held - Math.max(one.total, one.received), free, coming, running: others.length });
    } catch (error) {
      return `the folder for downloads could not be read: ${error.message}`;
    }
  }

  onEvent(method, params, jar: string | null = null) {
    if (method === "Browser.downloadWillBegin") {
      const one: Download = { guid: String(params.guid), frame: String(params.frameId ?? ""), name: safeName(params.suggestedFilename), from: hostOf(params.url), jar, state: "running", received: 0, total: 0, told: false, moved: Date.now(), paced: 0, copying: false, waited: false };
      this.all.set(one.guid, one);
      this.news(one);
      const why = this.refusal(one);
      if (why !== "") this.cancel(one, why);
      this.wake(one);
      return true;
    }
    if (method !== "Browser.downloadProgress") return false;
    const one = this.all.get(String(params.guid));
    if (!one || one.state !== "running") {
      // Given up here and still arriving there: the browser is told again, or it writes on until the
      // disk is full.
      if (params.state === "inProgress") void this.stop(String(params.guid));
      return true;
    }
    one.received = Number(params.receivedBytes) || 0;
    if (one.received >= one.paced + PACE_BYTES) {
      one.paced = one.received;
      one.moved = Date.now();
    }
    one.total = Number(params.totalBytes) || 0;
    if (params.state === "canceled") {
      this.drop(one);
      this.end(one, "failed", "it was stopped before it was whole");
    } else {
      const why = this.refusal(one);
      if (why !== "") this.cancel(one, why);
      else if (params.state === "completed") void this.deliver(one);
    }
    return true;
  }

  cancel(one: Download, why: string) {
    this.end(one, "failed", why);
    // A file the browser goes on writing stays in sight, so that sweep() asks again: one that is taken
    // away meanwhile would grow where nobody looks.
    void this.stop(one.guid).then((stopped) => {
      if (stopped) this.drop(one);
      else log("a download was not stopped; it is asked again");
    });
  }

  /** The browser stops it. Chromium looks for a download only in the context the call names, and in
   * the profile's own when it names none, so every open one is asked. Whether one of them had it. */
  async stop(guid: string): Promise<boolean> {
    const asked = [undefined, ...this.jars()].map((browserContextId) => this.send("Browser.cancelDownload", { guid, ...(browserContextId ? { browserContextId } : {}) }));
    const answers = await Promise.allSettled(asked);
    return answers.some((answer) => answer.status === "fulfilled");
  }

  /** A file that stands still, or nearly, gives its place back. */
  giveUpStalled() {
    for (const one of [...this.all.values()]) {
      if (one.state !== "running" || one.copying || Date.now() - one.moved <= DOWNLOAD_STALL_S * 1000) continue;
      this.cancel(one, `less than ${PACE_BYTES / 1024} KiB of it arrived in ${DOWNLOAD_STALL_S} seconds`);
    }
  }

  /** The browser says nothing of a download whose frame is gone when its answer comes, and saves it all
   * the same. So whatever lies in the browser's own folder and is no running download is stopped and
   * taken away. It must be there twice: a file may be a moment ahead of its event. */
  sweep() {
    let names: string[] = [];
    try {
      names = readdirSync(this.incoming);
    } catch {
      // no browser has saved anything yet
    }
    const strangers = new Map<string, number>();
    for (const name of names) {
      if (this.all.get(name.replace(/\.crdownload$/, ""))?.state === "running") continue;
      strangers.set(name, lstatSync(join(this.incoming, name), { throwIfNoEntry: false })?.size ?? 0);
    }
    for (const [name, size] of strangers) {
      if (!this.strangers.has(name)) continue;
      const guid = name.replace(/\.crdownload$/, "");
      if (!this.all.has(guid)) log("a download the browser did not speak of was stopped");
      // Nobody writes to it any more when it was stopped or has not grown.
      const still = this.strangers.get(name) === size;
      void this.stop(guid).then((stopped) => {
        if (stopped || still) rmSync(join(this.incoming, name), { recursive: true, force: true });
      });
    }
    this.strangers = strangers;
  }

  /** A jar that was closed: its files stop, and nobody is left to be told of them. */
  gone(jar: string) {
    for (const one of [...this.all.values()]) {
      if (one.jar !== jar) continue;
      if (one.state === "running" && !one.copying) this.cancel(one, "its jar was closed");
      this.all.delete(one.guid);
    }
  }

  drop(one: Download) {
    rmSync(join(this.incoming, one.guid), { force: true });
  }

  async deliver(one: Download) {
    const saved = join(this.incoming, one.guid);
    one.copying = true;
    try {
      for (let n = 1; ; n += 1) {
        const target = openShareFile(numbered(one.name, n), fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o660);
        if (!target.ok) {
          // A name that is taken (or is a planted link) is somebody's: the next number.
          if (n < 200) continue;
          throw new Error(target.error);
        }
        try {
          await pipeline(createReadStream(saved), createWriteStream("", { fd: target.fd, autoClose: false }));
        } catch (error) {
          rmSync(target.path, { force: true });
          throw error;
        } finally {
          closeSync(target.fd);
        }
        one.path = target.path;
        break;
      }
      this.end(one, "done");
    } catch (error) {
      this.end(one, "failed", `it could not be put into the folder for downloads: ${error.message}`);
    } finally {
      this.drop(one);
    }
  }

  end(one: Download, state: "done" | "failed", why = "") {
    one.state = state;
    if (why !== "") one.why = why;
    this.news(one);
    const over = [...this.all.values()].filter((entry) => entry.state !== "running");
    for (const old of over.slice(0, Math.max(0, over.length - TOLD_MAX))) this.all.delete(old.guid);
    this.wake(one);
  }

  /** A file the browser gave no page for is everybody's news: better told twice over than never. */
  concerns(one: Download, jar: string) {
    return one.jar === jar || one.jar === null;
  }

  news(one: Download) {
    if (one.jar === SECOND) this.tell({ guid: one.guid, frame: one.frame, ...this.view(one), context: null });
  }

  wake(one: Download) {
    const waiters = this.waiters;
    this.waiters = waiters.filter((waiter) => !this.concerns(one, waiter.jar));
    for (const waiter of waiters) if (this.concerns(one, waiter.jar)) waiter.resolve();
  }

  /** The next thing that happens to a download of this jar: one begins, or one ends. Whoever stops
   * waiting before that calls `leave`. */
  next(jar: string): { news: Promise<void>; leave: () => void } {
    const waiter = { jar, resolve: () => {} };
    const news = new Promise<void>((resolve) => (waiter.resolve = resolve));
    this.waiters.push(waiter);
    return { news, leave: () => void (this.waiters = this.waiters.filter((one) => one !== waiter)) };
  }

  /** Most files are whole in a moment: wait for this jar's running ones, never longer than ms, and for
   * each file in one answer only. */
  async brief(ms: number, jar: string) {
    const until = Date.now() + ms;
    const running = () => [...this.all.values()].filter((one) => one.state === "running" && !one.waited && this.concerns(one, jar));
    while (running().length > 0 && Date.now() < until) {
      const next = this.next(jar);
      let timer;
      await Promise.race([next.news, new Promise((resolve) => (timer = setTimeout(resolve, until - Date.now())))]);
      clearTimeout(timer);
      next.leave();
    }
    for (const one of running()) one.waited = true;
  }

  view(one: Download) {
    const { name, from, jar, state, received, total, path, why } = one;
    return { name, from, context: jar, state, received, total, ...(path ? { path } : {}), ...(why ? { why } : {}) };
  }

  list() {
    return [...this.all.values()].map((one) => this.view(one));
  }

  /** For the next answer of this jar: every running one, and each finished one once. */
  take(jar: string) {
    const news = [...this.all.values()].filter((one) => this.concerns(one, jar) && (one.state === "running" || !one.told));
    for (const one of news) if (one.state !== "running") one.told = true;
    return news.map((one) => this.view(one));
  }
}
