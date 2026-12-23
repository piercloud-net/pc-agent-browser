// What the driver reads from its environment, in one place: the binary, the profile,
// and the window it presents. A consumer that launches the browser for another process
// (the laptop session, a lane page) overrides these, not the code.

export const HELIUM = process.env.PC_BROWSER_BIN || "/opt/pc-browser/helium/chrome";
export const PROFILE = process.env.PC_BROWSER_PROFILE || `${process.env.HOME || "/var/lib/pc-browser"}/.pc-browser/profile`;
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
