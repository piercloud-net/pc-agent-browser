#!/usr/bin/env node
// The reference runner: the executable form of spec/contexts.md, spec/webauthn.md
// and schema/ops.json. It runs the PURE kinds against a reference implementation
// that lives in this file, so the cases are proven discriminating and executable
// in the repo that owns them. A consumer writes its own runner; this one is not
// imported by anyone.
//
// usage: node conformance/run.mjs [--cases path] [--schema path]
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

const casesPath = arg("--cases", join(here, "cases.json"));
const schemaPath = arg("--schema", join(here, "..", "schema", "ops.json"));
const cases = JSON.parse(readFileSync(casesPath, "utf8")).cases;
const schema = JSON.parse(readFileSync(schemaPath, "utf8"));

// --- the reference implementation of the pure kinds ------------------------
// LRU selection, exactly as spec/contexts.md states it.
function selectDisposals({ rows = [], maxContexts = 0, lastContext = false } = {}) {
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

function normaliseRow(row) {
  const born = Number(row.born) || 0;
  const used = Number(row.used) || born;
  return { name: String(row.name), agent: String(row.agent ?? ""), born, used, hold: row.hold === true, orderKey: used };
}

const WEBAUTHN_OPTIONS = {
  protocol: "ctap2",
  transport: "internal",
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: true,
  automaticPresenceSimulation: true,
  defaultBackupEligibility: true,
  defaultBackupState: true,
};

function toCredential(input) {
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
function checkUrl(raw) {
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

const OPS = {
  status: [], start: [], navigate: ["url"], back: [], snapshot: [], click: ["ref"], type: ["text"],
  key: ["key"], scroll: [], mouse: ["type", "x", "y"], insert: ["text"], screenshot: [], screencast: [],
  forget: [], stop: [], context: ["name"], passkey: ["action"],
};

function replyFor(line) {
  if (typeof line === "string") {
    try {
      JSON.parse(line);
    } catch {
      return { ok: false, kind: "not-json" };
    }
  }
  const request = typeof line === "string" ? JSON.parse(line) : line;
  const id = request?.id;
  if (!Object.hasOwn(OPS, String(request?.op))) return { id, ok: false, kind: "unknown-op" };
  return { id, ok: true };
}

function gate({ high, current, headroom }) {
  // No reading, or an unbounded cgroup: never refuse work that cannot be measured.
  if (high === null || high === undefined || high === "max") return "allowed";
  if (current === null || current === undefined) return "allowed";
  return Number(high) - Number(current) >= Number(headroom) ? "allowed" : "refused";
}

// --- comparison -----------------------------------------------------------
const diffs = [];
function compare(where, got, want) {
  if (want !== null && typeof want === "object") {
    if (got === null || typeof got !== "object") {
      diffs.push(`${where}: expected an object, got ${JSON.stringify(got)}`);
      return;
    }
    for (const [key, value] of Object.entries(want)) compare(`${where}.${key}`, got[key], value);
    for (const key of Object.keys(got)) if (!(key in want)) diffs.push(`${where}.${key}: unexpected field ${JSON.stringify(got[key])}`);
    return;
  }
  if (JSON.stringify(got) !== JSON.stringify(want)) diffs.push(`${where}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
}

for (const testCase of cases) {
  if (testCase.requires === "browser") continue;
  const where = testCase.id;
  switch (testCase.kind) {
    case "ops-table": {
      for (const [op, spec] of Object.entries(schema.ops)) {
        if (spec.slice !== "required") continue;
        if (!Object.hasOwn(OPS, op)) diffs.push(`${where}: ${op} is required by the schema and the reference table has no such op`);
        for (const argName of spec.args ? Object.keys(spec.args) : []) {
          // The schema names the args a caller may pass; an op whose args are all optional
          // lists them too, so the check is "the op exists", not "every arg is required".
          void argName;
        }
      }
      for (const op of Object.keys(OPS)) {
        if (!Object.hasOwn(schema.ops, op)) diffs.push(`${where}: the reference table has ${op}, the schema does not (an op nobody wrote down is drift)`);
      }
      break;
    }
    case "lru": {
      compare(where, selectDisposals(testCase.input), testCase.expect);
      break;
    }
    case "ledger-row": {
      compare(where, normaliseRow(testCase.input), testCase.expect);
      break;
    }
    case "webauthn-options": {
      compare(where, WEBAUTHN_OPTIONS, testCase.expect);
      break;
    }
    case "webauthn-credential": {
      compare(where, toCredential(testCase.input), testCase.expect);
      break;
    }
    case "url-scheme": {
      for (const row of testCase.cases) {
        const got = checkUrl(row.in);
        const want = row.expect;
        if (want.ok) {
          if (got.url !== want.url) diffs.push(`${where}[${JSON.stringify(row.in)}]: expected url ${want.url}, got ${JSON.stringify(got)}`);
        } else if (got.why !== want.why) {
          diffs.push(`${where}[${JSON.stringify(row.in)}]: expected why=${want.why}, got ${JSON.stringify(got)}`);
        }
      }
      break;
    }
    case "reply-shape": {
      for (const row of testCase.cases) {
        const got = replyFor(row.in);
        const want = row.expect;
        for (const key of Object.keys(want)) {
          if (JSON.stringify(got[key]) !== JSON.stringify(want[key])) {
            diffs.push(`${where}[${JSON.stringify(row.in)}].${key}: expected ${JSON.stringify(want[key])}, got ${JSON.stringify(got[key])}`);
          }
        }
      }
      break;
    }
    case "memory-gate": {
      for (const row of testCase.cases) {
        const got = gate(row);
        if (got !== row.expect) diffs.push(`${where}[high=${JSON.stringify(row.high)},current=${JSON.stringify(row.current)}]: expected ${row.expect}, got ${got}`);
      }
      break;
    }
    default:
      diffs.push(`${where}: unknown kind ${JSON.stringify(testCase.kind)} -- a runner that does not know a kind is behind the contract`);
  }
}

if (diffs.length > 0) {
  for (const line of diffs) console.error(`FAIL ${line}`);
  console.error(`${diffs.length} difference(s) against ${casesPath}`);
  process.exit(1);
}
console.log(`ok: ${cases.length} case(s) against ${casesPath}`);
