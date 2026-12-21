#!/usr/bin/env node
// The reference runner: the executable form of spec/contexts.md, spec/webauthn.md
// and schema/ops.json.
//
// usage: node conformance/run.mjs [--cases path] [--schema path]
//                                  [--subject "<command>"] [--timeout ms]
//
// TWO ARMS, ONE SET OF CASES:
//   * no --subject: the pure kinds run against the reference implementation in
//     conformance/reference.mjs, in this process. That proves the cases are
//     executable and discriminating inside the repo that owns them.
//   * --subject "<command>": the same cases are asked over the subject protocol
//     (conformance/README.md, "Subjects") of an ARBITRARY implementation --
//     a consumer's, or this repo's own bundle. A subject never sees a case's
//     expectation, only its input.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { answer as referenceAnswer } from "./reference.mjs";

const here = dirname(fileURLToPath(import.meta.url));

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

const casesPath = arg("--cases", join(here, "cases.json"));
const schemaPath = arg("--schema", join(here, "..", "schema", "ops.json"));
const subject = arg("--subject", "");
const timeoutMs = Number(arg("--timeout", "60000")) || 60000;
const cases = JSON.parse(readFileSync(casesPath, "utf8")).cases;
const schema = JSON.parse(readFileSync(schemaPath, "utf8"));

/** What the runner ASKS, per case: the case's input and never its expectation.
 * A subject handed the answer proves nothing, so the expectation is stripped
 * here, once, rather than trusted to every subject. */
function requestFor(testCase) {
  const request = { kind: testCase.kind };
  if (testCase.kind === "ops-table") return { ...request, schema };
  if (Array.isArray(testCase.cases)) {
    return { ...request, cases: testCase.cases.map(({ expect: _expect, ...input }) => input) };
  }
  if (testCase.input !== undefined) return { ...request, input: testCase.input };
  return request;
}

/** The kinds this runner knows. Closed on purpose: a case whose kind is not here
 * is a runner behind the contract, and it must fail rather than fall through to
 * a comparison that happens to hold. */
const KINDS = new Set([
  "ops-table", "lru", "ledger-row", "webauthn-options", "webauthn-credential", "url-scheme", "reply-shape", "memory-gate",
]);

// --- judging one answer ----------------------------------------------------
const diffs = [];
function fail(where, message) {
  diffs.push(`${where}: ${message}`);
}

/** Field for field, a missing field as loudly as a wrong one, and an extra field
 * as drift (webauthn-options says why: a naive builder that adds a field is a
 * ceremony that fails on a site that checks the map). */
function walk(where, got, want) {
  if (Array.isArray(want)) {
    if (!Array.isArray(got) || got.length !== want.length) {
      fail(where, `expected ${want.length} item(s) ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
      return;
    }
    want.forEach((item, index) => walk(`${where}[${index}]`, got[index], item));
    return;
  }
  if (want !== null && typeof want === "object") {
    if (got === null || typeof got !== "object" || Array.isArray(got)) {
      fail(where, `expected an object, got ${JSON.stringify(got)}`);
      return;
    }
    for (const [key, value] of Object.entries(want)) walk(`${where}.${key}`, got[key], value);
    for (const key of Object.keys(got)) if (!(key in want)) fail(`${where}.${key}`, `unexpected field ${JSON.stringify(got[key])}`);
    return;
  }
  if (JSON.stringify(got) !== JSON.stringify(want)) fail(where, `expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
}

/** The one rule the ops-table case pins, applied to whichever table it is
 * handed: every op the schema marks required exists, and every op the table
 * carries is in the schema. A planned op may be absent -- that is how the
 * contract lands before the code. */
function judgeTable(where, ops) {
  if (ops === null || typeof ops !== "object" || Array.isArray(ops)) {
    fail(where, `expected an op table, got ${JSON.stringify(ops)}`);
    return;
  }
  for (const [op, spec] of Object.entries(schema.ops ?? {})) {
    if (spec.slice === "required" && !Object.hasOwn(ops, op)) fail(where, `${op} is required by schema/ops.json and the table has no such op`);
  }
  for (const op of Object.keys(ops)) {
    if (!Object.hasOwn(schema.ops ?? {}, op)) fail(where, `the table carries ${op}, which schema/ops.json does not name (an op nobody wrote down is drift)`);
  }
}

/** A case row, named the way its own fields name it: the four kinds shape their
 * rows differently and a failure line has to say which one it is. */
function rowLabel(row, index) {
  if (typeof row.in === "string" || typeof row.in === "number") return JSON.stringify(row.in);
  if (row.in !== undefined) return JSON.stringify(row.in);
  if (row.high !== undefined) return `high=${JSON.stringify(row.high)},current=${JSON.stringify(row.current)}`;
  return String(index);
}

/** One answer, judged against one case. */
function judge(testCase, got) {
  const where = testCase.id;
  if (!KINDS.has(testCase.kind)) {
    fail(where, `kind ${JSON.stringify(testCase.kind)} is not one this runner knows -- a runner behind the contract fails, it does not skip`);
    return;
  }
  if (testCase.kind === "ops-table") {
    judgeTable(where, got?.ops);
    return;
  }
  if (Array.isArray(testCase.cases)) {
    if (!Array.isArray(got) || got.length !== testCase.cases.length) {
      fail(where, `expected ${testCase.cases.length} row(s), got ${Array.isArray(got) ? `${got.length} row(s)` : JSON.stringify(got)}`);
      return;
    }
    testCase.cases.forEach((row, index) => {
      const at = `${where}[${rowLabel(row, index)}]`;
      // A row whose expectation is a scalar (memory-gate's "allowed"/"refused") is
      // compared whole; an object row is compared key by key, and the
      // implementation's own extra keys are its business (a reply may carry more
      // than the shape case asks about).
      if (row.expect === null || typeof row.expect !== "object") {
        walk(at, got[index], row.expect);
        return;
      }
      for (const [key, want] of Object.entries(row.expect)) walk(`${at}.${key}`, got[index]?.[key], want);
    });
    return;
  }
  walk(where, got, testCase.expect);
}

// --- the subject arm -------------------------------------------------------
/** Ask a whole case file's worth of requests of one subject process, over the
 * subject protocol: one JSON line out, one JSON line back, ids echoed. */
async function askSubject(requests) {
  const answers = new Map();
  const command = subject;
  const child = spawn(command, { shell: true, stdio: ["pipe", "pipe", "pipe"] });
  let stderrTail = "";
  child.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4000);
  });
  let buffer = "";
  const settled = new Promise((resolve) => {
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let at;
      while ((at = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        if (line.trim() === "") continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        answers.set(message.id, message);
      }
    });
    child.once("exit", resolve);
    child.once("error", resolve);
    setTimeout(resolve, timeoutMs).unref?.();
  });
  child.stdin.on("error", () => undefined);
  for (const request of requests) child.stdin.write(`${JSON.stringify(request)}\n`);
  child.stdin.end();
  await settled;
  // A subject still running past the bound is the harness's problem, not the
  // case's: end it, and say so rather than grading the answers that arrived.
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  if (child.exitCode !== 0 && answers.size < requests.length) {
    fail("subject", `${command} exited ${child.exitCode ?? child.signalCode} after ${answers.size}/${requests.length} answer(s)${stderrTail.trim() ? ": " + stderrTail.trim().split("\n").slice(-3).join(" | ") : ""}`);
  }
  return answers;
}

// --- the run ---------------------------------------------------------------
const graded = cases.filter((testCase) => testCase.requires !== "browser");
const skipped = cases.length - graded.length;

if (subject === "") {
  for (const testCase of graded) {
    let got;
    try {
      got = referenceAnswer(requestFor(testCase));
    } catch (error) {
      fail(testCase.id, `the reference implementation could not answer: ${String(error?.message ?? error)}`);
      continue;
    }
    judge(testCase, got);
  }
} else {
  const requests = graded.map((testCase) => ({ id: testCase.id, ...requestFor(testCase) }));
  const answers = await askSubject(requests);
  for (const testCase of graded) {
    const message = answers.get(testCase.id);
    if (!message) {
      fail(testCase.id, "the subject answered nothing");
      continue;
    }
    if (message.ok !== true) {
      fail(testCase.id, `the subject refused it: ${String(message.error ?? "no reason given")}`);
      continue;
    }
    judge(testCase, message.answer);
  }
}

if (diffs.length > 0) {
  for (const line of diffs) console.error(`FAIL ${line}`);
  console.error(`${diffs.length} difference(s) against ${casesPath}${subject === "" ? "" : ` (subject: ${subject})`}`);
  process.exit(1);
}
console.log(`ok: ${graded.length} case(s)${skipped > 0 ? `, ${skipped} skipped (needs a browser)` : ""} against ${casesPath}${subject === "" ? "" : ` (subject: ${subject})`}`);
