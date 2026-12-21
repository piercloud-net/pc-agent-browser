#!/usr/bin/env node
// The reference SUBJECT for `run.mjs --subject`: JSON lines in, JSON lines out,
// one answer per request, answering from conformance/reference.mjs.
//
// usage: node conformance/subject.mjs [--break <kind|case id>] [--exit-early]
//
// Why it exists: a runner that has only ever graded its own in-process reference
// has never proven it can grade anything else. This subject rides the same wire a
// consumer's does, so `tools/check.sh` runs the cases THROUGH the protocol -- and
// then runs this file again with one kind deliberately answered wrong and
// requires a red. A harness that cannot see a mutant is a harness that says "ok"
// to everything.
import { createInterface } from "node:readline";
import { answer } from "./reference.mjs";

const breakIndex = process.argv.indexOf("--break");
const broken = breakIndex === -1 ? "" : String(process.argv[breakIndex + 1] ?? "");
const exitEarly = process.argv.includes("--exit-early");

/** The mutation: one kind answered by a plausible-looking wrong rule. Each arm is
 * the mistake the case exists to catch, not a random corruption. */
function mutate(kind, value) {
  switch (kind) {
    case "lru":
      // by NAME order instead of by use: the bug the tie-break and use-not-name cases exist for.
      return { ...value, dispose: [...value.dispose].sort() };
    case "ledger-row":
      // used without the born fallback.
      return { ...value, used: value.used === value.born ? 0 : value.used };
    case "webauthn-options":
      // the one field a naive builder forgets.
      { const { defaultBackupState, ...rest } = value; return rest; }
    case "webauthn-credential":
      // url-safe base64: the alphabet swap AND no padding, which is what a naive
      // implementation produces and what a site's RP refuses.
      return { ...value, credentialId: String(value.credentialId).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") };
    case "url-scheme":
      // javascript: allowed, which is the scheme the case pins as refused.
      return value.map((row, index) => (index === 6 ? { ok: true, url: "javascript:alert(1)" } : row));
    case "reply-shape":
      // the not-JSON line silently accepted.
      return value.map((row, index) => (index === 0 ? { ok: true } : row));
    case "memory-gate":
      // a missing reading refused, which the case says must never happen.
      return value.map((row, index) => (index === 3 ? "refused" : row));
    case "ops-table":
      // an op nobody wrote down: drift the case must catch.
      return { ops: { ...value.ops, "not-in-the-schema": [] } };
    default:
      return value;
  }
}

const out = (object) => process.stdout.write(`${JSON.stringify(object)}\n`);
const lines = createInterface({ input: process.stdin });

lines.on("line", (line) => {
  if (line.trim() === "") return;
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    // the protocol's own refusal: a subject that cannot read the line says so
    // instead of dropping it, exactly as ops/1's not-JSON arm does.
    out({ id: null, ok: false, error: "not JSON" });
    return;
  }
  if (exitEarly) process.exit(0);
  try {
    const value = answer(request);
    const answerValue = broken === "" ? value : request.kind === broken || request.id === broken ? mutate(request.kind, value) : value;
    out({ id: request.id, ok: true, answer: answerValue });
  } catch (error) {
    out({ id: request.id, ok: false, error: String(error?.message ?? error) });
  }
});
