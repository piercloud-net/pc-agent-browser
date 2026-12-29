#!/usr/bin/env node
// tools/downloads-check.mjs -- src/downloads.ts against the events a browser sends, with no browser:
// names, places taken, links, limits, a file that stands still, and which jar hears of which file.
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = mkdtempSync(join(tmpdir(), "downloads-check-"));
process.on("exit", () => rmSync(base, { recursive: true, force: true }));
const share = join(base, "share");
mkdirSync(share);
Object.assign(process.env, { PC_BROWSER_PROFILE: join(base, "profile"), PC_BROWSER_SHARE: share, PC_BROWSER_DOWNLOAD_MAX_MIB: "2", PC_BROWSER_DOWNLOAD_MAX_FILES: "6", PC_BROWSER_DOWNLOAD_RESERVE_MIB: "1", PC_BROWSER_DOWNLOAD_STALL_S: "1" });
const { Downloads, downloadRefusal, hostOf, safeName } = await import("../src/downloads.ts");

// Names.
for (const [given, want] of [
  ["../../.bashrc", "bashrc"], ["a\\b\\c.txt", "c.txt"], ["...", "download"], ["", "download"], [undefined, "download"],
  ["one\u0085two\u2028three\u202e.txt", "onetwothree.txt"], ["\ud800x.pdf", "x.pdf"], ["Relazione è 👩‍💻.pdf", "Relazione è 👩‍💻.pdf"],
]) assert.equal(safeName(given), want);
const before = Date.now();
for (const long of ["x".repeat(4_000_000) + ".zip", "👩".repeat(1_000_000), "." + "y".repeat(4_000_000)]) assert.ok(Buffer.byteLength(safeName(long)) <= 200);
assert.ok(safeName("x".repeat(500) + ".zip").endsWith("x.zip"));
assert.ok(Date.now() - before < 2000, "a long name must not hold the driver up");
assert.deepEqual(["https://a.example:8443/x?y", "blob:https://a.example/1-2", "data:text/plain,x", "nonsense"].map(hostOf), ["a.example:8443", "a.example", "", ""]);

// Room: what other files on their way still need is taken off the free disk.
const limits = { files: 50, bytes: 1000, reserve: 100 };
assert.equal(downloadRefusal({ size: 100, files: 0, held: 0, free: 300 }, limits), "");
assert.match(downloadRefusal({ size: 100, files: 0, held: 0, free: 300, coming: 1 }, limits), /free disk space/);

// A browser that knows a download only in its own context, as Chromium does.
const where = new Map();
const asked = [];
const send = async (method, params) => {
  if (method !== "Browser.cancelDownload") return {};
  asked.push(params);
  if (!where.has(params.guid) || where.get(params.guid) !== params.browserContextId) throw new Error("No download item found for the given GUID");
  where.delete(params.guid);
  return {};
};
const downloads = new Downloads(send, () => ["ctx-a", "ctx-b"]);
downloads.reset();
await downloads.allow();
const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const begin = (guid, name, jar, context) => {
  where.set(guid, context);
  downloads.onEvent("Browser.downloadWillBegin", { guid, url: "https://a.example/f", suggestedFilename: name }, jar);
};
const progress = (guid, state, receivedBytes, totalBytes) => downloads.onEvent("Browser.downloadProgress", { guid, state, receivedBytes, totalBytes });
const whole = async (guid, name, jar) => {
  begin(guid, name, jar);
  writeFileSync(join(downloads.incoming, guid), guid);
  progress(guid, "completed", guid.length, guid.length);
  await tick();
};

// Taken names and planted links: the next number, and nothing under them is touched.
writeFileSync(join(share, "taken.txt"), "mine");
writeFileSync(join(base, "secret"), "secret");
symlinkSync(join(base, "secret"), join(share, "link.txt"));
await whole("g1", "taken.txt", "a");
await whole("g2", "link.txt", "b");
assert.equal(readFileSync(join(share, "taken.txt"), "utf8") + readFileSync(join(base, "secret"), "utf8"), "minesecret");
assert.equal(readFileSync(join(share, "taken (2).txt"), "utf8") + readFileSync(join(share, "link (2).txt"), "utf8"), "g1g2");
assert.equal(lstatSync(join(share, "link (2).txt")).mode & 0o111, 0);
assert.deepEqual(readdirSync(downloads.incoming), []);

// Each jar hears of its own files, once.
assert.deepEqual(downloads.take("").map((one) => one.name), []);
assert.deepEqual(downloads.take("a").map((one) => [one.name, one.context, one.state]), [["taken.txt", "a", "done"]]);
assert.deepEqual(downloads.take("a"), []);
assert.deepEqual(downloads.take("b").map((one) => one.name), ["link.txt"]);

// Over the limit without a word of its size, in a jar: stopped in the context that has it, and asked
// again if it goes on.
begin("g3", "endless.bin", "b", "ctx-b");
progress("g3", "inProgress", 3 * 1048576, 0);
await tick();
assert.equal(where.has("g3"), false, "the jar's download was not stopped");
assert.match(downloads.take("b")[0].why, /at most 2 MiB/);
const count = asked.length;
progress("g3", "inProgress", 4 * 1048576, 0);
assert.ok(asked.length > count, "a download that goes on is not told again");

// One that stands still: one answer waits for it, the next does not, and its place comes back.
begin("g4", "slow.bin", "a", "ctx-a");
progress("g4", "inProgress", 1, 1048576);
let started = Date.now();
await downloads.brief(200, "a");
assert.ok(Date.now() - started >= 190);
started = Date.now();
await downloads.brief(200, "a");
await downloads.brief(200, "b");
assert.ok(Date.now() - started < 100, "every answer waits for a download that stands still");
assert.equal(downloads.waiters.length, 0, "whoever stopped waiting is still on the list");
progress("g4", "inProgress", 2, 1048576);
await tick(3100);
assert.match(downloads.take("a")[0].why, /less than 64 KiB of it arrived in 1 seconds/);
assert.equal(where.has("g4"), false);

// One the browser never spoke of (its frame was gone), and one that ends after it was given up: stopped
// and taken away, while a running one beside them stays.
begin("g7", "still-here.txt", "a", "ctx-a");
for (const name of ["g7.crdownload", "g8.crdownload", "g3"]) writeFileSync(join(downloads.incoming, name), "x");
where.set("g8", "ctx-b");
downloads.sweep();
assert.equal(readdirSync(downloads.incoming).length, 3, "a file may be a moment ahead of its event");
downloads.sweep();
await tick();
assert.deepEqual(readdirSync(downloads.incoming), ["g7.crdownload"]);
assert.equal(where.has("g8"), false);
// One no call stops stays in sight while it grows, and goes when it stands still.
writeFileSync(join(downloads.incoming, "g9.crdownload"), "x");
downloads.sweep();
writeFileSync(join(downloads.incoming, "g9.crdownload"), "xx");
downloads.sweep();
await tick();
assert.equal(readdirSync(downloads.incoming).length, 2, "a file still being written was put out of sight");
downloads.sweep();
await tick();
assert.deepEqual(readdirSync(downloads.incoming), ["g7.crdownload"]);
rmSync(join(downloads.incoming, "g7.crdownload"));
await downloads.stop("g7");
progress("g7", "canceled", 0, 0);
downloads.take("a");

// A full folder, and a jar that closes.
writeFileSync(join(share, "five"), "");
begin("g5", "six.txt", "a", "ctx-a");
begin("g6", "seven.txt", "a", "ctx-a");
assert.match(downloads.list().find((one) => one.name === "seven.txt").why, /already holds 6 files \(1 still on the way counted in\)/);
downloads.gone("a");
await tick();
assert.equal(where.has("g5"), false);
assert.deepEqual(downloads.take("a"), []);
downloads.reset();
assert.equal(existsSync(downloads.incoming), false);
process.stdout.write("ok: downloads (names, links, limits, standing still, jars)\n");
