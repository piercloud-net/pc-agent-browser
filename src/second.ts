// A SECOND PROGRAM IN THE SAME BROWSER: a browser-level CDP session of its own, for the engine behind a
// live view (the `cdp` op). The pipe stays this driver's: what the engine says arrives as
// {"cdp": <message>} on stdin, and what the browser answers it leaves as {"event":"cdp"}.
//
// The two don't see each other's tabs. A page of the driver's is never shown to the engine, and the
// driver's one-tab rule leaves the engine's tabs alone (src/browser.ts). They share the profile, so
// they share the sign-ins. Whoever holds this channel can read those too: the consumer decides who may
// open it, and an agent may not.
import { checkUrl } from "./url.ts";

/** Calls that would change the browser for both. They are answered as done and not passed on: a download
 * setting of the engine's own would put files past the limits of src/downloads.ts. */
const KEPT_BACK = new Set(["Browser.setDownloadBehavior", "Browser.close", "Browser.crash"]);

export class SecondClient {
  cdp;
  isOurs;
  emit;
  /** The engine's browser-level session. It believes it has the pipe to itself, so this is never named to it. */
  root = "";
  /** The sessions that hang from it. */
  sessions = new Set<string>();
  /** Those on a page of the driver's: attached by the browser, left at once, never spoken of. */
  hidden = new Set<string>();
  /** The engine's own tabs, by their session, closed when it goes. */
  tabs = new Map<string, string>();

  constructor(cdp, isOurs: (info) => boolean, emit: (message) => void) {
    this.cdp = cdp;
    this.isOurs = isOurs;
    this.emit = emit;
  }

  async open(timeoutMs) {
    const { sessionId } = await this.cdp.send("Target.attachToBrowserTarget", {}, undefined, timeoutMs);
    this.root = sessionId;
    this.cdp.second = this;
  }

  /** What the engine says. */
  take({ id, method, params = {}, sessionId }) {
    if (this.root === "" || typeof method !== "string") return;
    const answer = (rest) => this.emit({ id, ...rest, ...(sessionId ? { sessionId } : {}) });
    if (sessionId && !this.sessions.has(sessionId)) return answer({ error: { code: -32001, message: "Session with given id not found." } });
    if (KEPT_BACK.has(method)) return answer({ result: {} });
    if (method === "Page.navigate" || method === "Target.createTarget") {
      const checked = checkUrl(params.url || "about:blank");
      if (!checked.url) return answer({ error: { code: -32000, message: checked.error } });
    }
    // A window of its own: a tab in the driver's window would hide its page, and resize it.
    const given = method === "Target.createTarget" ? { ...params, newWindow: true } : params;
    this.cdp.pass(method, given, sessionId || this.root, answer);
  }

  /** What the browser says. True when it was the engine's. */
  onEvent({ method, params, sessionId }) {
    if (this.hidden.has(sessionId)) return true;
    if (sessionId !== this.root && !this.sessions.has(sessionId)) return false;
    if (method === "Target.attachedToTarget") {
      if (this.isOurs(params.targetInfo)) {
        this.hidden.add(params.sessionId);
        if (params.waitingForDebugger) this.cdp.send("Runtime.runIfWaitingForDebugger", {}, params.sessionId, 5000).catch(() => undefined);
        this.cdp.send("Target.detachFromTarget", { sessionId: params.sessionId }, sessionId, 5000).catch(() => undefined);
        return true;
      }
      this.sessions.add(params.sessionId);
      if (params.targetInfo.type === "page") this.tabs.set(params.sessionId, params.targetInfo.targetId);
    } else if (method === "Target.detachedFromTarget") {
      if (this.hidden.delete(params.sessionId)) return true;
      this.sessions.delete(params.sessionId);
      this.tabs.delete(params.sessionId);
    }
    this.emit({ method, params, ...(sessionId === this.root ? {} : { sessionId }) });
    return true;
  }

  /** The engine went: its tabs go with it. */
  async close() {
    const root = this.root;
    this.root = "";
    if (this.cdp.second === this) this.cdp.second = null;
    if (root === "") return;
    await Promise.allSettled([...new Set(this.tabs.values())].map((targetId) => this.cdp.send("Target.closeTarget", { targetId }, undefined, 5000)));
    await this.cdp.send("Target.detachFromTarget", { sessionId: root }, undefined, 5000).catch(() => undefined);
  }
}
