// What the driver reads from its environment, in one place: the binary, the profile,
// and the window it presents. A consumer that launches the browser for another process
// (the laptop session, a lane page) overrides these, not the code.

export const HELIUM = process.env.PC_BROWSER_BIN || "/opt/pc-browser/helium/chrome";
export const PROFILE = process.env.PC_BROWSER_PROFILE || `${process.env.HOME || "/var/lib/pc-browser"}/.pc-browser/profile`;

/**
 * THE PROFILE IS THE BROWSER'S MEMORY, AND A MEMORY IN A SWEPT ROOT IS NOT ONE.
 *
 * Cookies, sign-ins, storage and the jar ledger live in the profile. A profile under a
 * temporary root is emptied by whatever sweeps that root: the laptop's own scratch root
 * (/data/tmp) has deleted a lane's whole folder once (2026-12-23 07:38Z, recorded in
 * pc-host's user-walk RECIPE), and pc-reclaim-tmp.sh drops /data/tmp entries after 7 days,
 * or after 12 hours when the root filesystem is under 20 GiB free — which it was all day on
 * 2026-12-23 (/data 17 GiB free at 16:17Z, 14 GiB at 17:46Z, so the valve stays open).
 * The default above is never in one of those roots; an OVERRIDE that
 * puts the memory there is refused by name, at launch, before a browser is started into it:
 * a sign-in that a sweep can delete is worse than no sign-in, because it looks kept.
 *
 * Refused roots: TMPDIR when it is set (it is what "the temp dir" means to this process),
 * and any path with a /tmp, /var/tmp or /dev/shm segment. A root that some other reaper
 * sweeps cannot be known here, so this is a floor, not a proof: the rule the consumer
 * keeps is that the profile lives on persistent storage and 0700.
 */
const TEMP_SEGMENTS = ["/tmp/", "/var/tmp/", "/dev/shm/"];

export function profileRefusal(profile = PROFILE, tmpdir = process.env.TMPDIR || ""): string | null {
  const withSlash = profile.endsWith("/") ? profile : profile + "/";
  const roots = new Set<string>();
  for (const seg of TEMP_SEGMENTS) roots.add(seg);
  if (tmpdir) {
    const t = tmpdir.endsWith("/") ? tmpdir : tmpdir + "/";
    if (t.length > 1) roots.add(t);
  }
  // The MOST SPECIFIC match names the refusal: this machine's TMPDIR is /data/tmp, which
  // contains /tmp/ as a substring, and "under /tmp/" would send an operator looking in the
  // wrong place. Longest root first.
  const matched = [...roots].filter((r) => withSlash.startsWith(r) || withSlash.includes(r)).sort((a, b) => b.length - a.length);
  // Say which of the two it is: a path that merely CONTAINS a temp segment (a scratch root
  // under /data/tmp) is not "under /tmp", and an operator reading the refusal has to be able
  // to find the segment we mean.
  for (const root of matched) {
    const where = withSlash.startsWith(root) ? `is under ${root}` : `contains ${root}`;
    return `the profile ${profile} ${where}, a temporary root: a swept profile is a browser that forgets its sign-ins, so this one is not started into. Point PC_BROWSER_PROFILE at persistent storage (mode 0700), one profile per machine — inside the piercloud, one per piercloud.`;
  }
  return null;
}
// The one folder the browser user and the agent share (slice_browser_share in
// the role): regular files only, opened with no symlink following. The agent
// can plant a symlink here that points into the profile; a browser-side open
// that followed it would read the profile as pc-browser and hand it to a page.
export const SHARE = process.env.PC_BROWSER_SHARE || "/srv/pc-browser-share";
export const WIDTH = 1280;
export const HEIGHT = 800;
export const NAV_TIMEOUT_MS = 20000;
// One request answers inside this: under the home front's 30 s cut and
// pc-agentd's 45 s link bound, so the caller gets the reason, not a bare timeout.
// THE CLOCK STARTS WHEN THE LINE ARRIVES, NOT WHEN ITS HANDLER IS DEQUEUED: the
// driver runs one request at a time, so a clock that started after the queue let a
// navigate behind a slow launch/status/screencast die at pc-agentd's 45 s bound with
// the last stderr line "the browser is up" and no cause.
export const OP_DEADLINE_MS = Math.max(200, Number(process.env.PC_BROWSER_OP_DEADLINE_MS) || 25000);
export const LAUNCH_TIMEOUT_MS = 15000;
// How long after an op's own budget the hard stop answers for it: enough for the
// op's own error (which names the address and the stage) to arrive first.
export const HARD_STOP_GRACE_MS = 800;
export const TEXT_MAX = 6000;
export const REFS_MAX = 150;
/** The bound an op is SLOW past, in milliseconds: measured, a healthy page op takes
 * 3-64 ms on this browser (snapshot 3-12 ms, screenshot 26-64 ms, navigate 512-728 ms
 * for a local page), so two seconds is already two hundred times the work. */
export const SLOW_OP_MS = 2000;
