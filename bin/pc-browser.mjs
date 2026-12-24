#!/usr/bin/env node
// pc-browser -- the agent browser, one entry point.
//
//   pc-browser driver     the browser itself: the JSON-lines wire schema/ops.json
//                         describes (ops/1), on stdin/stdout. This is what the
//                         slice's agent daemon speaks over a pipe, and what the
//                         laptop's own session launches.
//   pc-browser subject    answer the shared contract's conformance cases about THIS
//                         build (conformance/README.md, "Subjects"). Nothing is
//                         launched and no browser is needed: it is how a release is
//                         proved before it is published, and how a consumer proves the
//                         copy it vendored.
//
// Anything else is a usage error and says so, because a browser that starts when you
// asked it a question is a browser you did not mean to start.
import { createInterface } from "node:readline";
import { main } from "../src/browser.ts";
import { answer } from "../src/conformance.ts";

const mode = process.argv[2] ?? "";

if (mode === "driver") {
  main();
} else if (mode === "subject") {
  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    if (line.trim() === "") return;
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      process.stdout.write(JSON.stringify({ id: null, ok: false, error: "not JSON" }) + "\n");
      return;
    }
    try {
      const value = answer(request);
      process.stdout.write(JSON.stringify({ id: request.id, ok: true, answer: value }) + "\n");
    } catch (error) {
      process.stdout.write(JSON.stringify({ id: request.id, ok: false, error: String(error?.message ?? error) }) + "\n");
    }
  });
} else {
  process.stderr.write("usage: pc-browser driver | subject\n");
  process.exitCode = 2;
}
