#!/usr/bin/env node
// Two builds, one wire: the SAME lines to an old and a new `pc-browser driver`, and the
// replies must match. No browser is started -- every op below is refused before one
// would be, which is exactly the surface a port can silently change.
//
// usage: node tools/wire-parity.mjs "<old command>" "<new command>"
//
// Written for the port into this repo (issue #7, step 2), kept for the two moves that
// follow it: the consumer switching its vendored driver to a release (step 5) and the
// laptop adopting the same artifact (step 7). Both are "same behaviour, new bytes",
// and this is how that claim stops being a claim.
//
// Normalised: the ready event's pid (a different process) and memory.current (a
// process's own reading). Everything else is compared byte for byte.
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";

const OLD = process.argv[2];
const NEW = process.argv[3];

const lines = [
  JSON.stringify({ id: 1, op: "status" }),
  JSON.stringify({ id: 2, op: "context", args: { name: "" } }),
  JSON.stringify({ id: 3, op: "navigate", args: { url: "file:///etc/passwd" } }),
  JSON.stringify({ id: 4, op: "navigate", args: { url: "javascript:alert(1)" } }),
  JSON.stringify({ id: 5, op: "navigate", args: { url: "about:blank?x" } }),
  JSON.stringify({ id: 6, op: "navigate", args: { url: "https://" } }),
  JSON.stringify({ id: 7, op: "navigate", args: {} }),
  "not json at all",
  JSON.stringify({ id: 8, op: "no-such-op" }),
  JSON.stringify({ id: 9, op: "back" }),
  JSON.stringify({ id: 10, op: "screenshot" }),
  JSON.stringify({ id: 11, op: "type", args: {} }),
  JSON.stringify({ id: 12, op: "click", args: {} }),
  JSON.stringify({ id: 13, op: "scroll", args: {} }),
  JSON.stringify({ id: 14, op: "mouse", args: {} }),
  JSON.stringify({ id: 15, op: "insert", args: {} }),
  JSON.stringify({ id: 16, op: "key", args: {} }),
  JSON.stringify({ id: 17, op: "snapshot", args: { context: "ghost" } }),
  JSON.stringify({ id: 18, op: "navigate", args: { url: "https://example.com", context: "ghost" } }),
  JSON.stringify({ id: 19, op: "stop" }),
  JSON.stringify({ id: 20, op: "screencast", args: { on: true } }),
];

function run(command, env) {
  return new Promise((resolve) => {
    const child = spawn(command, { stdio: ["pipe", "pipe", "pipe"], env, shell: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));
    child.once("exit", () => resolve({ stdout, stderr }));
    child.stdin.end(lines.join("\n") + "\n");
  });
}

const env = { ...process.env, PC_BROWSER_BIN: "/nonexistent/pc-browser-helium", PC_BROWSER_PROFILE: `${tmpdir()}/pc-agent-browser-parity/parity-profile` };
const [a, b] = await Promise.all([run(OLD, env), run(NEW, env)]);
const normal = (text) =>
  text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => line.replace(/"pid":\s*\d+/g, '"pid":0'))
    // the process's OWN readings: memory.current is this process, and memory.pressure's
    // avg/total move with the wall clock. These are the only fields that must differ.
    .map((line) => line.replace(/"current":"\d+"/g, '"current":"0"'))
    .map((line) => line.replace(/"pressure":"[^"]*"/g, '"pressure":"-"'))
    .join("\n");

const left = normal(a.stdout);
const right = normal(b.stdout);
if (left !== right) {
  console.error("THE WIRE DIFFERS");
  const ls = left.split("\n");
  const rs = right.split("\n");
  for (let i = 0; i < Math.max(ls.length, rs.length); i += 1) {
    if (ls[i] !== rs[i]) console.error("- " + (ls[i] ?? "(nothing)") + "\n+ " + (rs[i] ?? "(nothing)"));
  }
  process.exit(1);
}
const count = left.split("\n").length;
console.error("ok: " + count + " reply line(s) identical (stderr ignored; pids normalised)");
process.exit(0);
