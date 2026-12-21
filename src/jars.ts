// The jar ledger: the rows, the LRU rule, and the file they live in.
//
// pc-agent-browser spec/contexts.md is the contract these functions implement, and the
// conformance cases hold them to it (lru.*, ledger.row).
import { readFileSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { PROFILE } from "./config.ts";
import { log } from "./log.ts";
// exported because a case must call THIS implementation, not a copy of it.
export const CONTEXTS_FILE = () => `${PROFILE}/contexts.json`;
/** How many jars the ledger may hold, and how much of the cgroup's high watermark a
 * new jar must leave behind. MEASURED (spec/contexts.md): on a 450M-high slice the
 * browser sits at the knob before anything is asked of it, so a jar's affordability
 * is the headroom at the moment of creation, not a count. */
export const MAX_CONTEXTS = Math.max(1, Number(process.env.PC_BROWSER_MAX_CONTEXTS) || 2);
export const CONTEXT_HEADROOM_MIB = Math.max(0, Number(process.env.PC_BROWSER_CONTEXT_HEADROOM_MIB) || 96);

export const nowSeconds = () => Math.floor(Date.now() / 1000);

/** The row the ledger writes: `used` falls back to `born`, and `orderKey` is what the
 * LRU rule sorts by. `browserContextId` is per-process and never an identity. */
export function normaliseRow(row) {
  const born = Number(row?.born) || 0;
  const used = Number(row?.used) || born;
  return { name: String(row?.name ?? ""), agent: String(row?.agent ?? ""), born, used, hold: row?.hold === true, orderKey: used };
}

/** Which jars a bound spends: the page-less, unheld ones, oldest USE first (birth only
 * when the row was never touched again), the name breaking a tie. Disposing the last
 * jar is refused: over a pipe the last target going away can end the process. */
export function selectDisposals({ rows = [], maxContexts = 0, lastContext = false } = {}) {
  const spare = rows.filter((row) => (row.pages ?? 0) === 0 && row.hold !== true);
  const excess = spare.length - Math.max(0, Number(maxContexts) || 0);
  if (excess <= 0) return { dispose: [], refused: "" };
  if (lastContext && spare.length === rows.length) return { dispose: [], refused: "last-context" };
  const ordered = [...spare].sort((a, b) => {
    const byUse = (a.used ?? a.born ?? 0) - (b.used ?? b.born ?? 0);
    if (byUse !== 0) return byUse;
    return String(a.name) < String(b.name) ? -1 : String(a.name) > String(b.name) ? 1 : 0;
  });
  return { dispose: ordered.slice(0, excess).map((row) => row.name), refused: "" };
}


/** The ledger file: one read, one rewrite, no partial line. A ledger nobody can read is
 * an empty ledger and says so -- the jars it named are gone with the browser anyway. */
export function readLedger() {
  try {
    const parsed = JSON.parse(readFileSync(CONTEXTS_FILE(), "utf8"));
    return Array.isArray(parsed?.contexts) ? parsed.contexts.filter((row) => row && typeof row.name === "string" && row.name !== "") : [];
  } catch {
    return [];
  }
}

export function writeLedger(rows) {
  try {
    mkdirSync(PROFILE, { recursive: true, mode: 0o700 });
    const tmp = `${CONTEXTS_FILE()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, contexts: rows }, null, 0)}\n`, { mode: 0o600 });
    renameSync(tmp, CONTEXTS_FILE());
  } catch (error) {
    log(`the jar ledger could not be written (${error.message}); this browser's jars are not recorded`);
  }
}
