// The two channels: one JSON line per answer on stdout (the wire schema/ops.json
// describes), and diagnostics on stderr, where they never corrupt a reply.

/** U+2028 and U+2029 end a line for Node's readline, which reads this, and JSON leaves them as they are: a page
 * with one in its title would break the line in two. */
export function out(object) {
  const line = JSON.stringify(object).replace(/[\u2028\u2029]/g, (end) => (end === "\u2028" ? "\\u2028" : "\\u2029"));
  process.stdout.write(`${line}\n`);
}

export function log(message) {
  process.stderr.write(`pc-browser: ${message}\n`);
}
