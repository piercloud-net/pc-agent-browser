// The contract's PURE rules, in one place: the reference runner (run.mjs) and
// the reference SUBJECT (subject.mjs) both answer from here, so the harness that
// grades a consumer is itself graded by the same cases it grades with.
//
// Nothing in this file is imported by a consumer. It is the executable form of
// spec/*.md, and the subject protocol's reference subject is how the protocol
// proves it is answerable at all (tools/check.sh runs both arms).

// LRU selection, exactly as spec/contexts.md states it.
export function selectDisposals({ rows = [], maxContexts = 0, lastContext = false } = {}) {
  const spare = rows.filter((row) => (row.pages ?? 0) === 0 && row.hold !== true);
  const excess = spare.length - Math.max(0, Number(maxContexts) || 0);
  if (excess <= 0) return { dispose: [], refused: "" };
  // Never empty the browser: disposing the last context ends the process.
  if (lastContext && spare.length === rows.length) return { dispose: [], refused: "last-context" };
  const ordered = [...spare].sort((a, b) => {
    const used = (a.used ?? a.born ?? 0) - (b.used ?? b.born ?? 0);
    if (used !== 0) return used;
    return String(a.name) < String(b.name) ? -1 : String(a.name) > String(b.name) ? 1 : 0;
  });
  return { dispose: ordered.slice(0, excess).map((row) => row.name), refused: "" };
}

export function normaliseRow(row) {
  const born = Number(row.born) || 0;
  const used = Number(row.used) || born;
  return { name: String(row.name), agent: String(row.agent ?? ""), born, used, hold: row.hold === true, orderKey: used };
}

export const WEBAUTHN_OPTIONS = {
  protocol: "ctap2",
  transport: "internal",
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: true,
  automaticPresenceSimulation: true,
  defaultBackupEligibility: true,
  defaultBackupState: true,
};

export function toCredential(input) {
  const stored = Number(input.signCountStored) || 0;
  const floor = Number(input.signCountFloor) || 0;
  return {
    credentialId: String(input.credentialIdB64),
    isResidentCredential: input.discoverable === true,
    rpId: String(input.rpId),
    privateKey: String(input.privateKeyPkcs8B64),
    userHandle: String(input.userHandleB64),
    signCount: Math.max(stored, floor) + 1,
  };
}

const ALLOWED = new Set(["http:", "https:", "about:"]);
export function checkUrl(raw) {
  const text = String(raw ?? "").trim();
  if (text === "") return { why: "empty" };
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
  } catch {
    return { why: "parse" };
  }
  if (!ALLOWED.has(url.protocol)) return { why: "scheme" };
  if (url.protocol === "about:" && url.href !== "about:blank") return { why: "about" };
  return { url: url.href };
}

/** The reference op table: what schema/ops.json must agree with. */
export const OP_TABLE = {
  status: [], start: [], navigate: ["url"], back: [], snapshot: [], click: ["ref"], type: ["text"],
  key: ["key"], scroll: [], mouse: ["type", "x", "y"], insert: ["text"], screenshot: [], screencast: [], cdp: [],
  forget: [], stop: [], context: ["name"], passkey: ["action"],
};

/** One line in, the reply the contract's shape case asks about. A string is read
 * as the wire line it is, so "not JSON" is answered by the rule and never by the
 * harness's own parser. */
export function replyFor(line) {
  if (typeof line === "string") {
    try {
      JSON.parse(line);
    } catch {
      return { ok: false, kind: "not-json" };
    }
  }
  const request = typeof line === "string" ? JSON.parse(line) : line;
  const id = request?.id;
  if (!Object.hasOwn(OP_TABLE, String(request?.op))) return { id, ok: false, kind: "unknown-op" };
  return { id, ok: true };
}

export function gate({ high, current, headroom }) {
  // No reading, or an unbounded cgroup: never refuse work that cannot be measured.
  if (high === null || high === undefined || high === "max") return "allowed";
  if (current === null || current === undefined) return "allowed";
  return Number(high) - Number(current) >= Number(headroom) ? "allowed" : "refused";
}

/** The reference subject's answer to one request (the subject protocol in
 * conformance/README.md). Shape per kind, never the case's expectation. */
export function answer(request) {
  switch (request.kind) {
    case "ops-table":
      return { ops: OP_TABLE };
    case "lru":
      return selectDisposals(request.input);
    case "ledger-row":
      return normaliseRow(request.input);
    case "webauthn-options":
      return WEBAUTHN_OPTIONS;
    case "webauthn-credential":
      return toCredential(request.input);
    case "url-scheme":
      return request.cases.map((row) => {
        const got = checkUrl(row.in);
        return got.url === undefined ? { ok: false, why: got.why } : { ok: true, url: got.url };
      });
    case "reply-shape":
      return request.cases.map((row) => replyFor(row.in));
    case "memory-gate":
      return request.cases.map((row) => gate(row));
    default:
      throw new Error(`unknown kind ${JSON.stringify(request.kind)}: a subject that does not know a kind is behind the contract`);
  }
}
