// What the driver reads from its environment, in one place: the binary, the profile,
// and the window it presents. A consumer that launches the browser for another process
// (the laptop session, a lane page) overrides these, not the code.
import { dirname } from "node:path";

export const HELIUM = process.env.PC_BROWSER_BIN || "/opt/pc-browser/helium/chrome";
export const PROFILE = process.env.PC_BROWSER_PROFILE || `${process.env.HOME || "/var/lib/pc-browser"}/.pc-browser/profile`;

/**
 * THE PROFILE IS THE BROWSER'S MEMORY, AND A MEMORY IN A SWEPT ROOT IS NOT ONE.
 *
 * Cookies, sign-ins, storage and the jar ledger live in the profile. A profile under a
 * temporary root is emptied by whatever sweeps that root: the laptop's scratch root reaps
 * entries after 7 days, or after 12 hours when the root filesystem is under 20 GiB free.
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
  // The MOST SPECIFIC match names the refusal: a TMPDIR of /srv/scratch/tmp contains
  // /tmp/ as a substring, and "under /tmp/" would send an operator looking in the wrong
  // place. Longest root first.
  const matched = [...roots].filter((r) => withSlash.startsWith(r) || withSlash.includes(r)).sort((a, b) => b.length - a.length);
  // Say which of the two it is: a path that merely CONTAINS a temp segment (a scratch root
  // named in TMPDIR) is not "under /tmp", and an operator reading the refusal has to be
  // able to find the segment we mean.
  for (const root of matched) {
    const where = withSlash.startsWith(root) ? `is under ${root}` : `contains ${root}`;
    return `the profile ${profile} ${where}, a temporary root: a swept profile is a browser that forgets its sign-ins, so this one is not started into. Point PC_BROWSER_PROFILE at persistent storage (mode 0700), one profile per machine — inside the piercloud, one per piercloud.`;
  }
  return null;
}
// The one folder the browser user and the agent share (the share the consumer's
// browser role creates): regular files only, opened with no symlink following. The agent
// can plant a symlink here that points into the profile; a browser-side open
// that followed it would read the profile as pc-browser and hand it to a page.
export const SHARE = process.env.PC_BROWSER_SHARE || "/srv/pc-browser-share";
// How much of the machine's disk downloads may take (src/downloads.ts): files and MiB in SHARE
// together, and the MiB that stay free whatever a site sends.
export const DOWNLOAD_MAX_FILES = Number(process.env.PC_BROWSER_DOWNLOAD_MAX_FILES) || 50;
export const DOWNLOAD_MAX_MIB = Number(process.env.PC_BROWSER_DOWNLOAD_MAX_MIB) || 2048;
export const DOWNLOAD_RESERVE_MIB = Number(process.env.PC_BROWSER_DOWNLOAD_RESERVE_MIB) || 2048;
// How long a download may stand still before it is given up.
export const DOWNLOAD_STALL_S = Number(process.env.PC_BROWSER_DOWNLOAD_STALL_S) || 60;
export const WIDTH = 1280;
export const HEIGHT = 800;
// THE SCREEN THE BROWSER HAS TO ITSELF (2026-12-23, the headed launch shape). The window
// is WIDTHxHEIGHT and the screen is larger, the way a window sits on a laptop's screen; a
// screen the size of the window would be a maximized browser on a machine with no desktop,
// which is nobody's laptop. This is the DISPLAY SERVER'S OWN declaration (src/browser.ts,
// Screen.start): a page's screen.* answers are what the X server was told and what the
// window really sits on, so nothing here is emulated. 1920x1080 is the laptop's own output
// and a 3 GiB piercloud's plausible panel; the window is the same size on both.
// A floor is applied: a screen smaller than the window is the flaw v0.1.2 fixed for the
// headless argv (screen 800x600 under a 1280x800 window), and no override may bring it back.
export const SCREEN_WIDTH = Math.max(WIDTH + 320, Number(process.env.PC_BROWSER_SCREEN_WIDTH) || 1920);
export const SCREEN_HEIGHT = Math.max(HEIGHT + 100, Number(process.env.PC_BROWSER_SCREEN_HEIGHT) || 1080);
// The X server of the browser's own tree (the consumer's image carries it, and the pin's
// release notes say which packages; PC_BROWSER_XVFB names it).
// Default: the tree the BROWSER was named from — <its dirname>/../lib/usr/bin/Xvfb, i.e.
// /opt/pc-browser/lib/usr/bin/Xvfb for the slice's tree and the same layout for any other —
// so a consumer that places the archive and its screen in one prefix states one path, not two.
export const XVFB = process.env.PC_BROWSER_XVFB || `${dirname(dirname(HELIUM))}/lib/usr/bin/Xvfb`;
// The keymap data the server compiles from, when it is not beside the server: default
// <the server's prefix>/share/X11/xkb (that is <XVFB's prefix>/share/X11/xkb, i.e.
// /opt/pc-browser/lib/usr/share/X11/xkb for the slice's tree). Named, it wins.
export const XKB_DIR = String(process.env.PC_BROWSER_XKB_DIR || "").trim();
// HOW THE BROWSER GETS ITS SCREEN. One launch shape, two consumers (piercloud-net/pc-agent-browser#7):
//   screen   (default) this driver starts a private X server and runs Helium HEADED on it. No
//                     --headless, so no HeadlessChrome; a screen of a stated size; a window on
//                     it; and the X server's own core pointer, which is what a page's
//                     (pointer: fine) and (hover: hover) answer — the truth about the seat,
//                     not a media-query override. The laptop runs this too, once it adopts the
//                     engine (steps 7-8 of #7).
//   existing          runs headed on the DISPLAY/WAYLAND_DISPLAY it was started with: a launcher
//                     that owns its own seat (a private compositor output until it adopts the
//                     engine) hands the browser that seat, and the driver does not start one.
//   headless          --headless=new, the shape before 2026-12-23. ROLLBACK ONLY: it reports
//                     HeadlessChrome in the UA and no pointer, i.e. it says "robot" out loud,
//                     which is exactly what this change removes. Kept so a releasable artifact
//                     can be taken back without a new release, and nothing else.
export const DISPLAY_MODE = String(process.env.PC_BROWSER_DISPLAY || "screen").trim().toLowerCase();
export const NAV_TIMEOUT_MS = 20000;
// One request answers inside this: under the home front's 30 s cut and the
// agent daemon's 45 s link bound, so the caller gets the reason, not a bare timeout.
// THE CLOCK STARTS WHEN THE LINE ARRIVES, NOT WHEN ITS HANDLER IS DEQUEUED: the
// driver runs one request at a time, so a clock that started after the queue let a
// navigate behind a slow launch/status/screencast die at the agent daemon's 45 s bound with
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
