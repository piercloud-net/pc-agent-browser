// THIS implementation as a conformance subject (conformance/README.md, "Subjects"):
// the answers the shared contract's cases ask for, taken from the code that runs --
// checkUrl, selectDisposals, normaliseRow, memoryGate, the option map, the credential
// payload and the engine's own OPS table.
//
// Why it exists: `conformance/run.mjs --subject "node bin/pc-browser.mjs subject"` is
// how a release is PROVED before it is published and how a consumer proves the copy it
// vendored. Nothing here re-implements a rule: every answer is a call into src/.
import { OPS } from "./browser.ts";
import { OP_ARGS } from "./ops.ts";
import { checkUrl } from "./url.ts";
import { selectDisposals, normaliseRow } from "./jars.ts";
import { memoryGate } from "./memory.ts";
import { WEBAUTHN_OPTIONS, toCredential } from "./webauthn.ts";

/** One wire line, the reply's shape. A string is read as the line it is, so "not JSON"
 * is answered by this implementation's rule and never by the harness's parser. */
function replyFor(line: any): Record<string, unknown> {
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

/** The ops table the schema is held against, or a refusal that names the drift: the
 * subject must not answer about a table the engine does not have. */
function opTable(): Record<string, string[]> {
  const missing = Object.keys(OPS).filter((op) => !Object.hasOwn(OP_ARGS, op));
  const extra = Object.keys(OP_ARGS).filter((op) => !Object.hasOwn(OPS, op));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(`src/ops.ts and the engine disagree: no args for [${missing.join(", ")}], no op for [${extra.join(", ")}]`);
  }
  return OP_ARGS;
}

/** The answer to one subject request. Shape per kind, never the case's expectation. */
export function answer(request: any): unknown {
  switch (request?.kind) {
    case "ops-table":
      return { ops: opTable() };
    case "lru":
      return selectDisposals(request.input);
    case "ledger-row":
      return normaliseRow(request.input);
    case "webauthn-options":
      return WEBAUTHN_OPTIONS;
    case "webauthn-credential":
      return toCredential(request.input);
    case "url-scheme":
      return request.cases.map((row: any) => {
        const got: any = checkUrl(row.in);
        return got.url === undefined ? { ok: false, why: got.why } : { ok: true, url: got.url };
      });
    case "reply-shape":
      return request.cases.map((row: any) => replyFor(row.in));
    case "memory-gate":
      return request.cases.map((row: any) => memoryGate(row));
    default:
      throw new Error(`unknown kind ${JSON.stringify(request?.kind)}: this implementation is behind the contract`);
  }
}
