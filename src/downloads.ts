// What happens to a file a page hands over: the browser saves it in a folder of its own inside
// the profile, and when it is whole this process copies it into the one folder the browser user
// and the agent share (SHARE). Chromium never writes into SHARE itself, because the agent can
// plant a symlink there; the copy goes through openShareFile and always makes a NEW file, so an
// existing one is never overwritten.
//
// The limits are about the machine's disk: SHARE holds at most DOWNLOAD_MAX_FILES files and
// DOWNLOAD_MAX_MIB together (deleting files there makes room again), and DOWNLOAD_RESERVE_MIB stays
// free. A size the site did not announce is checked while it arrives.
import { closeSync, createReadStream, createWriteStream, lstatSync, mkdirSync, readdirSync, rmSync, statfsSync, constants as fsConstants } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { DOWNLOAD_MAX_FILES, DOWNLOAD_MAX_MIB, DOWNLOAD_RESERVE_MIB, PROFILE, SHARE } from "./config.ts";
import { openShareFile } from "./share.ts";

const MIB = 1048576;
/** How many finished downloads are remembered for the next answer. */
const TOLD_MAX = 20;

/** A site's file name as one plain name: no path, no control characters, no leading dot, and short
 * enough for any filesystem with its ending kept. */
export function safeName(suggested) {
  const last = String(suggested ?? "").split(/[\/\\]/).pop() ?? "";
  const clean = last.replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim().replace(/^\.+/, "");
  if (clean === "") return "download";
  const dot = clean.lastIndexOf(".");
  const ending = dot > 0 && clean.length - dot <= 12 ? clean.slice(dot) : "";
  let stem = ending === "" ? clean : clean.slice(0, dot);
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
 * file twice, because the copy into SHARE exists beside the saved file for a moment. */
export function downloadRefusal({ size, received = 0, files, held, free }, limits = { files: DOWNLOAD_MAX_FILES, bytes: DOWNLOAD_MAX_MIB * MIB, reserve: DOWNLOAD_RESERVE_MIB * MIB }) {
  const whole = Math.max(Number(size) || 0, Number(received) || 0);
  if (files >= limits.files) return `the folder for downloads already holds ${files} files; delete the ones you no longer need`;
  if (held + whole > limits.bytes) return `the folder for downloads holds at most ${Math.round(limits.bytes / MIB)} MiB and this would go over it; delete what you no longer need`;
  if (free - (whole - (Number(received) || 0)) - whole < limits.reserve) return "there is not enough free disk space on this machine for it";
  return "";
}

type Download = { guid: string; name: string; from: string; state: "running" | "done" | "failed"; received: number; total: number; path?: string; why?: string; told: boolean };

export class Downloads {
  incoming = join(PROFILE, "incoming-files");
  all = new Map<string, Download>();
  waiters: Array<() => void> = [];
  send;

  constructor(send) {
    this.send = send;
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
      const disk = statfsSync(SHARE);
      return downloadRefusal({ size: one.total, received: one.received, files: files - 1, held: held - Math.max(one.total, one.received), free: disk.bavail * disk.bsize });
    } catch (error) {
      return `the folder for downloads could not be read: ${error.message}`;
    }
  }

  onEvent(method, params) {
    if (method === "Browser.downloadWillBegin") {
      let from = "";
      try {
        from = new URL(params.url).host;
      } catch {
        // a blob: or data: address has no host to name
      }
      const one: Download = { guid: String(params.guid), name: safeName(params.suggestedFilename), from, state: "running", received: 0, total: 0, told: false };
      this.all.set(one.guid, one);
      const why = this.refusal(one);
      if (why !== "") this.cancel(one, why);
      this.wake();
      return true;
    }
    if (method !== "Browser.downloadProgress") return false;
    const one = this.all.get(String(params.guid));
    if (!one || one.state !== "running") return true;
    one.received = Number(params.receivedBytes) || 0;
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
    Promise.resolve(this.send("Browser.cancelDownload", { guid: one.guid })).catch(() => undefined).then(() => this.drop(one));
  }

  drop(one: Download) {
    rmSync(join(this.incoming, one.guid), { force: true });
  }

  async deliver(one: Download) {
    const saved = join(this.incoming, one.guid);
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
    const over = [...this.all.values()].filter((entry) => entry.state !== "running");
    for (const old of over.slice(0, Math.max(0, over.length - TOLD_MAX))) this.all.delete(old.guid);
    this.wake();
  }

  wake() {
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }

  /** The next thing that happens to a download: one begins, or one ends. */
  next(): Promise<void> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  /** Most files are whole in a moment: wait for the running ones, never longer than ms. */
  async brief(ms: number) {
    const until = Date.now() + ms;
    while ([...this.all.values()].some((one) => one.state === "running") && Date.now() < until) {
      let timer;
      await Promise.race([this.next(), new Promise((resolve) => (timer = setTimeout(resolve, until - Date.now())))]);
      clearTimeout(timer);
    }
  }

  view(one: Download) {
    const { name, from, state, received, total, path, why } = one;
    return { name, from, state, received, total, ...(path ? { path } : {}), ...(why ? { why } : {}) };
  }

  list() {
    return [...this.all.values()].map((one) => this.view(one));
  }

  /** For the next answer: every running one, and each finished one once. */
  take() {
    const news = [...this.all.values()].filter((one) => one.state === "running" || !one.told);
    for (const one of news) if (one.state !== "running") one.told = true;
    return news.map((one) => this.view(one));
  }
}
