// The bound: what this process cgroup says, and whether one more jar fits under it.
// MEASURED (spec/contexts.md): Chromium sizes its heaps from the limit it can see, so a
// jar affordability is the headroom at the moment of creation -- a count is the wrong bound.
import { readFileSync } from "node:fs";
/** "May a new jar be created?" A reading the driver does not have never refuses work
 * it cannot measure, and an unbounded cgroup is not a full one: both answer allowed,
 * and `status` says the reading is missing. */
export function memoryGate({ high, current, headroom } = {}) {
  if (high === null || high === undefined || high === "max") return "allowed";
  if (current === null || current === undefined) return "allowed";
  const limit = Number(high);
  if (!Number.isFinite(limit)) return "allowed";
  return limit - Number(current) >= Number(headroom) ? "allowed" : "refused";
}

export function readCgroup() {
  try {
    const line = readFileSync("/proc/self/cgroup", "utf8").split("\n").find((entry) => entry.startsWith("0::"));
    if (!line) return null;
    const base = `/sys/fs/cgroup${line.slice(3)}`;
    const read = (name) => {
      try {
        return readFileSync(`${base}/${name}`, "utf8").trim();
      } catch {
        return null;
      }
    };
    return { path: line.slice(3), current: read("memory.current"), high: read("memory.high"), max: read("memory.max"), events: read("memory.events") };
  } catch {
    return null;
  }
}


export function memoryCurrent() {
  try {
    const line = readFileSync("/proc/self/cgroup", "utf8").split("\n").find((entry) => entry.startsWith("0::"));
    if (!line) return null;
    const base = `/sys/fs/cgroup${line.slice(3)}`;
    const read = (name) => {
      try {
        return readFileSync(`${base}/${name}`, "utf8").trim();
      } catch {
        return null;
      }
    };
    return { cgroup: line.slice(3), current: read("memory.current"), high: read("memory.high"), max: read("memory.max"), events: read("memory.events"), pressure: read("memory.pressure") };
  } catch {
    return null;
  }
}

/** The cgroup reading, for the log line of an op that was slow.
 *
 * WHY IT IS HERE (lane agent-browser-pier, 2026-12-22). pier's guest console carried
 * NO memory line at all -- no MemAvailable, no OOM, no memory.high -- so the only
 * place its browser's memory could have been read was this process's own stdout, and
 * on a 45 s silence it printed nothing. Now the slow op says what the scope was
 * charged with, which is also what the pid that froze was inside. */
export function memoryNote() {
  const memory = memoryCurrent();
  if (!memory) return "";
  const mib = (value) => (value === null || value === undefined || value === "max" ? String(value ?? "?") : `${Math.round(Number(value) / 1048576)} MiB`);
  const events = String(memory.events ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !/ 0$/.test(line))
    .join(" ");
  const pressure = String(memory.pressure ?? "").split("\n")[0];
  return ` (cgroup ${mib(memory.current)} of ${mib(memory.high)} high / ${mib(memory.max)} max${events === "" ? "" : `; events ${events}`}${pressure === "" ? "" : `; ${pressure}`})`;
}
