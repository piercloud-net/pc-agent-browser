// The two channels: one JSON line per answer on stdout (the wire pc-agent/1 BrowserLink
// speaks), and diagnostics on stderr, where they never corrupt a reply.

export function out(object) {
  process.stdout.write(`${JSON.stringify(object)}\n`);
}

export function log(message) {
  process.stderr.write(`pc-browser: ${message}\n`);
}
