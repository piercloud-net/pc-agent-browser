# Launch: the screen, the flags, and what each one cost

One launch shape, two consumers (issue #7): the engine starts the browser **headed on a
screen of its own** and, wherever it runs, says only true things about that machine. The
laptop runs the same shape (steps 7-8 of #7); until it does, a launcher that already owns a
seat can hand it over with `PC_BROWSER_DISPLAY=existing`, and nothing else differs.

## The shape (`PC_BROWSER_DISPLAY=screen`, the default)

```
Xvfb -auth <profile's dir>/xauthority-<pid> -displayfd 3 -screen 0 1920x1080x24 \
     -nolisten tcp -terminate [-xkbdir <tree>/usr/share/X11/xkb]   (src/browser.ts Screen)

    the two brackets are the two things a consumer can move: -xkbdir is passed when that
    directory exists (derived from the server's own path, or PC_BROWSER_XKB_DIR), and the
    authority file is one per driver process, mode 0600, in the profile's directory.
helium  --remote-debugging-pipe --user-data-dir=<profile> --window-size=1280,800
        --force-device-scale-factor=1 --renderer-process-limit=2 --disable-extensions
        --disable-component-extensions-with-background-pages
        --enable-unsafe-swiftshader --disable-gpu
        --disable-dev-shm-usage --disable-background-networking --disable-component-update
        --disable-sync --no-first-run --no-default-browser-check --mute-audio
        --password-store=basic --lang=en-US
```

* **The screen is real and it is the browser's own.** A headed browser needs a display; a
  piercloud slice has no desktop. So the display is the driver's child: an X server of a stated
  size, deleted with the browser (`-terminate` ends it when its last client does, and
  `close()` ends it either way). `-displayfd` is how the server says which display number it
  took: the number arrives on a pipe when the screen is ready, so the driver parses no log and
  guesses no number. (The server keeps its own `/tmp/.X<n>-lock` while it runs, as any X server
  does; the driver neither reads nor removes it. A server this driver still holds is stopped
  and `waited for` before the next launch asks for a number, so the relaunch after a browser
  death cannot inherit a display that is on its way out. The one path that does not wait is
  `close()`: the browser is already gone, `-terminate` ends the server with its last client,
  and the driver that signalled it is exiting itself.)
* **1920x1080, window 1280x800.** The screen is the laptop's own output and a 3 GiB piercloud's
  plausible panel; the window is not maximized on it. `--screen-info` is gone: with a real
  screen there is nothing to declare. (v0.1.2 had to declare it — see the table.)
* **The pointer is the X server's.** `(pointer: fine)`, `(any-pointer: fine)`,
  `(hover: hover)` answer **true** because the seat really has a pointer device: X's core
  pointer. It is a device a client can really move (the `mouse` op's CDP input events land
  on it), and it exists whether or
  not a hand is on it — the same thing a VM's emulated mouse is. No media query is overridden
  anywhere: this is the platform answering for its own device.
* **The page is visible and focused because it is on screen.** `Target.activateTarget` is
  called whenever an op changes page (`showOnScreen`), so the page an op is about is the page
  in the window: a jar's page is not a background tab. `Emulation.setFocusEmulationEnabled` is
  **not** used in this shape — on a screen, focus is a fact, not an emulation.
* **No overridden viewport.** `Emulation.setDeviceMetricsOverride` is only used in the
  headless rollback shape. A window has chrome, so `innerHeight` is smaller than
  `outerHeight` — as on every browser a person uses. `screenshot` and the first
  `screencast` frame report the **real viewport** (`Page.getLayoutMetrics`), not the window.
* **`--disable-gpu` only where there is no GPU**, i.e. here and in the rollback shape. On a
  seat this driver was handed ("existing") it is not said: that machine may have a GPU, and a
  flag that made its WebGL report SwiftShader would be a false description of hardware it has.
  `--enable-unsafe-swiftshader` is an allowance, not a claim: the software renderer reporting
  itself by name is what a machine with no usable GPU is.
* **`--no-sandbox` is a fallback, not a choice**: the argv loads an AppArmor profile compiled
  on the slice root into the zone's namespace, and a failed load starts the browser with
  `--no-sandbox`. `status.sandbox` reports which happened, and the panel shows it — the dev
  zone is the boundary when it is off.
* **The screen is private like the profile.** The tree, the profile and the CDP pipe belong to
  uid 3000 (the consumer's browser-own-user decision). A display server any uid in the zone
  could reach would put that back: any X client that can connect can read the screen's pixels
  and drive its input, which is the browser's session. So the server runs with an authority file
  of its own, mode 0600 (a MIT-MAGIC-COOKIE-1 record written by the driver), and a peer without
  the cookie is refused at the socket.
* **The X server's own tree.** An X server compiles its keymap with `xkbcomp` out of the xkb
  data (measured: without that data and compiler it answers "Failed to activate virtual core
  keyboard" and exits). Both are derived from the binary's path — `<prefix>/bin` and
  `<prefix>/share/X11/xkb` for a tree at `/opt/pc-browser/lib` and for a system
  `/usr/bin` alike; `PC_BROWSER_XKB_DIR` names the data instead when a consumer puts it
  elsewhere. `-xkbdir` is the only half an environment can move: the server runs its keymap
  compiler at an ABSOLUTE path compiled into it (`/usr/bin/xkbcomp`), not by `PATH`, so a
  consumer whose image has nothing there must put the tree's compiler at that path (the
  consumer's role makes it a symlink inside the zone). Measured: without both, the
  server exits with "Failed to activate virtual core keyboard".

## What the caller must provide

The engine is one file and starts both processes, but it carries neither: the consumer
provides the tree, and this is the whole list (its browser role is the worked example —
its `--setenv` block and its archive):

* `PC_BROWSER_BIN` — the pinned Helium binary (default `/opt/pc-browser/helium/chrome`).
* `PC_BROWSER_XVFB` — the X server. Default: `<PC_BROWSER_BIN's dirname>/../lib/usr/bin/Xvfb`,
  i.e. the tree that carries the browser carries the screen. Its libraries come from the same
  place, through the environment the consumer already sets for Helium: `LD_LIBRARY_PATH` (the
  tree's `lib/usr/lib/<multiarch>`, plus `…/nss`), `FONTCONFIG_PATH`, `XDG_DATA_DIRS`.
* `PC_BROWSER_PROFILE` — the profile directory (0700, persistent, not in a swept root).
* `PC_BROWSER_SHARE` — the one folder the browser user and the agent share. A file a page hands over ends up here: the
  browser saves it in `<profile>/incoming-files`, and the driver copies it over as a new file when it is whole
  (`src/downloads.ts`). An answer names each running download, and each finished one once, in `downloads`: those of its
  own jar only, and `context` says which. A file a person downloads while they drive the browser by hand ends up here
  too, where the agent can read it, so whoever offers a person that must say so.
* `PC_BROWSER_DOWNLOAD_MAX_FILES` (50), `PC_BROWSER_DOWNLOAD_MAX_MIB` (2048), `PC_BROWSER_DOWNLOAD_RESERVE_MIB` (2048)
  (optional) — how many files and how much `PC_BROWSER_SHARE` may hold, and the disk space that stays free.
* `PC_BROWSER_DOWNLOAD_STALL_S` (60, optional) — a download of which less than 64 KiB arrives in that time is given up.
* `PC_BROWSER_XKB_DIR` (optional) — the keymap data, when it is not at the server's
  `<prefix>/share/X11/xkb`.
* `PC_BROWSER_SCREEN_WIDTH` / `PC_BROWSER_SCREEN_HEIGHT` (optional) — the screen's size; the
  floors are `WIDTH+320` and `HEIGHT+100`, so no override can put the window outside the screen.
* `PC_BROWSER_DISPLAY` — `screen` (default), `existing`, `headless`. A value that is none of
  the three fails the launch and says so.

The driver sets what belongs to the screen it starts, in the browser's own environment:
`DISPLAY` and `XAUTHORITY`. Nothing else about the display is the caller's.

## What was measured, and where

2026-12-23, a **3 GiB / 2 vCPU unprivileged container** (no `/dev/uinput`, no GPU device — the
restrictions a piercloud's dev zone carries), Ubuntu 24.04 noble, the pinned Helium 0.23.1.1
arm64 tree and this engine. The page asked itself and POSTed its own JSON to a local
collector, so nothing was read through the CDP connection under test. `PSS` is the fair
per-process sum from `smaps_rollup`; one variant at a time, nothing else running.

**a. Choosing the display server.** The same Helium, the same page and the same argv apart
from the display, one variant at a time:

| shape | display PSS | browser PSS | UA | `(pointer: fine)` / hover | `hasFocus` | screen vs window |
|---|---|---|---|---|---|---|
| `--headless=new` + `--screen-info={1600x900}` (v0.1.2's argv) | 0 MiB | 447 MiB | **HeadlessChrome**/159 | false / false | true | 1600x900 declared, window 1280x800 (**the override**: `innerWidth` == `outerWidth`) |
| **Xvfb 1600x900 (this)** | 46 MiB | 474 MiB | Chrome/159 | **true / true** | true | 1600x900, window 1280x800 at (96,10) |
| **Xvfb 1920x1080 (this)** | 49 MiB | 454 MiB | Chrome/159 | **true / true** | true | 1920x1080, window 1280x800 at (192,60) |
| sway `WLR_BACKENDS=headless` 1600x900 | 21 MiB | 514 MiB | Chrome/159 | false / false | **false** | 1600x900, window **1616x893** (bigger than the screen) |
| weston `headless-backend` 1600x900 | 16 MiB | 496 MiB | Chrome/159 | false / false | **false** | 1600x900, window 1280x800 |

The X server's own PSS was read at two moments in this work: **46-49 MiB** with a freshly
painted page on it (this table, hand-run variants) and **19-20 MiB** through the engine between
variants (tables b and c). It is one process measured twice, not two claims, and the browser at
**about 500 MiB** dominates either way — a smaller compositor process does not make the total
smaller. It is also
the only one of the three that answers the pointer and focus honestly: a wlroots compositor
needs a device created for it (uinput, which an unprivileged zone has not), and both compositors
left the page unfocused, while sway put a window wider than its own output — the flaw v0.1.2
took off the laptop.

**b. Through the engine, with the tree built from the release's own `.deb` lock** (each `.deb`
verified against the lock's sha256 before it was extracted — the consumer's builder does
the same), so this is the shape a slice runs and not a hand-built one. Rollback shape vs the
shipped one:

| the engine, one navigate of the same page | display PSS | browser PSS | UA | pointer / hover | `hasFocus` | inner vs outer | screen |
|---|---|---|---|---|---|---|---|
| `PC_BROWSER_DISPLAY=headless` (rollback) | 0 MiB | 511 MiB | **HeadlessChrome**/159 | false / false | true | **1280x800 == 1280x800** (the override) | 1920x1080 |
| `PC_BROWSER_DISPLAY=screen` (shipped) | 19 MiB | 543 MiB | Chrome/159 | **true / true** | true | 1272x730 inside 1280x800 | 1920x1080 |

The headless row's `innerWidth` equals its `outerWidth` exactly: an override states the viewport
and a window that has chrome cannot. That is the one number a page can read to tell an emulated
viewport from a real window, and the shipped shape does not have it.

**c. A 3 GiB slice's whole working set** (the owner's check, same sandbox, one cgroup): the pinned
bb 0.51.1-nightly (the slices' own version) + the engine's driver + the headed browser with the
live view on. `memory.current` 1.73 GiB and **peak 1.79 GiB of 3 GiB**; PSS bb 0.95-1.05 GiB,
Helium 0.30 GiB idle and 0.51 GiB with the screencast running, X server 20 MiB, driver 16 MiB.
bb is the largest consumer, and the live view costs the browser about 200 MiB.

Everything else the page reported was identical between the two shapes: `navigator.webdriver`
false (it read true on a piercloud on 2026-12-29: *The mark*), UA-CH brands *Google Chrome 159 / Chromium 159 / "Not/A)Brand 8"* with `architecture`
arm and bitness 64, `hardwareConcurrency` 2 (affinity-bound), 12 of 29 font families,
en-US, no media devices, `isUVPAA()` false, WebGL 1 and 2 through ANGLE/SwiftShader
(35 and 30 extensions, maxTexture 8192, the same pixel hash).

## The mark

Chromium says `navigator.webdriver` true for a browser that is driven over a pipe (measured on a piercloud,
2026-12-29), and a site's robot check reads that one value. The launch turns it off with
`--disable-blink-features=AutomationControlled`.

A page may still have to know that an agent is driving, such as a feed the person answers in. For it, every
document gets `localStorage["home-updates.automated"] = "1"` before its first script: tabs, jars, frames in
a process of their own, and a second tab in the moment before the one-tab rule closes it. A document without storage of its own
(`data:`, a sandbox without `allow-same-origin`) can't carry it; it has no sign-in either. The two go together:

* The flag is never set without the mark.
* A browser that refuses the mark doesn't launch, and a jar that can't be marked isn't opened.
* Rendering a page ahead of the click is off (`--disable-features=Prerender2`): such a page would run before
  this driver has a session on it.

The mark is not a lock. It tells an honest page who is there; what must not happen without the person needs
the person's own sign-in or passkey.

## A second program in the same browser

A live view with tabs of its own needs more than the ops, and a second browser wouldn't have the sign-ins. So the
`cdp` op gives one other program a browser-level CDP session, over the driver's own stdio (`src/second.ts`):

* Neither sees the other's tabs, and the one-tab rule leaves the other's alone. Its tabs open in windows of their
  own and carry the mark above, frames and popups too.
* It can't change how downloads are kept, close the browser, or open an address the ops refuse. The `download` event
  tells it where a file of its own pages landed, and the ops don't speak of that file.
* When it goes, its tabs go. When the browser goes or is replaced, `cdp-ended` says so, and the second program asks
  again.
* A browser that isn't well is not replaced by itself while the second program has a tab open.
* It shares the profile, so it can read every sign-in in it. **Only the consumer's own program may hold it, never
  an agent's.**
* `--auto-accept-this-tab-capture` and `--auto-select-tab-capture-source-by-title=__pi_capture__` let it film a tab.
  No page has a `getDisplayMedia` that works, frames in a process of their own included, but the second program's own at
  `https://pi-capture.invalid`. Any page can put that marker in its title, so the second program checks that the tab it got
  is the one it meant (a capture handle).

## The rows that stay honest, and why

* **`(pointer: fine)` is true only where the seat has a pointer.** On this shape it does. On a
  compositor with `WLR_LIBINPUT_NO_DEVICES=1` — a private compositor today — it does not,
  and it will be true there the day the laptop runs this shape, not before.
* **No platform authenticator.** `PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()`
  is false in every shape above, and in a plain browser on the same machine without one of our
  flags: it follows real hardware (see `spec/webauthn.md`), not the launch.
* **No occlusion without a window manager.** The X server keeps one window per page context, and
  Chromium cannot be told which is on top, so a page in a second window reports `visible` while
  it is covered. Within a window the tab rule holds: the page an op is about is activated. That
  is the honest limit of a screen with no compositor, and it is the safer direction: nothing is
  hidden that is being driven.

## `PC_BROWSER_DISPLAY=existing` — a seat the launcher owns

Headed on the `DISPLAY`/`WAYLAND_DISPLAY` this process was started with (a private
compositor output until it adopts this launch). No screen is started, no authority file is
written, `--disable-gpu` is not passed, and the driver refuses to start if there is no
display at all. This is a compatibility arm with a date on it, not a second shape.

## `PC_BROWSER_DISPLAY=headless` — the rollback

`--headless=new --screen-info={1920x1080}`, i.e. the shape before 2026-12-23, declaring the
screen to the same number this engine really gives. It reports **HeadlessChrome** in the UA and
no pointer: it says "robot" out loud, which is exactly what the shipped shape removes. Kept so a
release can be taken back without another release, and for nothing else.

## What the two consumers must not copy from each other

* The slice must not take the laptop's tab count: 8 pages is ~11 renderers, which
  is a 2G fact, not a 500M one.
* The laptop must not take the slice's one-tab rule: lanes need their own pages,
  and it has the memory to give them.
* Neither may keep `MemoryHigh` as a *declaration* only: both must read the
  browser's own cgroup back, because the browser may have left it.

**The sandbox-and-scope interaction nobody had written down** (measured
2026-12-21): Chromium refuses to run with its sandbox when the kernel has
unprivileged user namespaces off, and *separately*, with a reachable user manager,
it moves itself into `app-org.chromium.Chromium-<pid>.scope` — out of the
`systemd-run --scope` that carries the memory bound. See `spec/contexts.md`,
"The bound that does not bind".

## The laptop, when it adopts this (steps 7-8 of #7)

Same binary, same engine, same shape; the difference is the account's own numbers
(`MemoryHigh=6G MemoryMax=8G CPUQuota=200%`, `CDP_MAX_TABS=8`, `CDP_MAX_CONTEXTS=3`, a reaper,
`view`/`screenshot`/`unview`), and the fact that its screen is this X server instead of the
private compositor output. Headed remains **load-bearing, not cosmetic**: the passkey
ceremony needs a focused page (`spec/webauthn.md`, trap 3), and `Target.activateTarget` is a
no-op in a headless browser — which is why the headless shape needed
`Emulation.setFocusEmulationEnabled` and this one does not.
