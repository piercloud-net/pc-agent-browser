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
