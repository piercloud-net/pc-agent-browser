// What the driver reads from its environment, in one place: the binary, the profile,
// and the window it presents. A consumer that launches the browser for another process
// (the laptop session, a lane page) overrides these, not the code.

export const HELIUM = process.env.PC_BROWSER_BIN || "/opt/pc-browser/helium/chrome";
export const PROFILE = process.env.PC_BROWSER_PROFILE || `${process.env.HOME || "/home/agent"}/.pc-browser/profile`;
export const WIDTH = 1280;
export const HEIGHT = 800;
export const NAV_TIMEOUT_MS = 20000;
export const TEXT_MAX = 6000;
export const REFS_MAX = 150;
