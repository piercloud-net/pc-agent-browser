# Launch: the flags, and what each one cost

Both sides run the same binary (see `pin/helium.json`) and disagree about almost
every flag, because they are two different jobs: a headed browser on the
operator's laptop with `MemoryHigh=6G`, and a headless browser inside a tenant's
slice with `MemoryHigh=450M/600M` (pc-tenant's role default has since moved to
700M/900M by slice size — this line is the 2026-12-21 measurement, and the number a
consumer sets is theirs). What must agree is what the flags are *for*.

## The slice (`driver.mjs`)

```
--headless=new                 no window; nothing can attach to a display
--remote-debugging-pipe        CDP on fds 3/4; no port exists, on loopback or anywhere
--user-data-dir=<profile>      one persistent profile, mode 0700
--screen-info={1600x900}       MEASURED 2026-12-23: without it --headless=new states an
                               800x600 screen, so --window-size=1280,800 gave a page
                               innerWidth 1272 against screen.width 800 — a value no real
                               machine reports. Derived from WIDTH/HEIGHT in config.ts
                               (+320, +100) so the screen is never smaller than the window.
--enable-unsafe-swiftshader    MEASURED 2026-12-23: --headless=new reports NO WebGL at all
                               (getContext('webgl') null, getContext('webgl2') null, 0
                               extensions) on a machine that has a GPU, with or without
                               --disable-gpu — so the flag is not what removed it. With this
                               one the same argv answers WebGL 1 and 2 through
                               ANGLE/SwiftShader: 35 extensions, maxTexture 8192, renderer
                               "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (LLVM 10.0.0)
                               (0x0000C0DE)), SwiftShader driver)". That report is true of a
                               machine with no usable GPU, which is what --disable-gpu above
                               DECLARES about a zone — a declaration this argv makes, not a
                               measurement of one: no slice was measured, and a zone that ever
                               has a usable GPU must drop --disable-gpu and this flag together,
                               or the browser would report software rendering for hardware it
                               has. The pin's Chromium 159 accepts this spelling (measured: the
                               flag is in that build and this argv answers WebGL 1 and 2).
                               THE COST IS REAL AND NOT MEASURED ON A SLICE: a page that asks
                               for WebGL now gets a real context, drawn by the CPU inside
                               whatever memory bound the consumer sets, where before it got
                               null and cost nothing. Nothing here claims that fits a small
                               slice — the memory gate (spec/contexts.md) is where that has to
                               show up.
--renderer-process-limit=2     MEASURED: the cap that keeps a page from becoming a site's
                               whole renderer farm on a 450M budget
--disable-component-extensions-with-background-pages
                               Helium ships uBlock Origin as a component extension; its
                               background page is a renderer of ~110 MB that a capped
                               browser cannot afford (the laptop measured eleven of them
                               holding 105% of a 2G MemoryHigh)
--disable-dev-shm-usage        the zone's /dev/shm is small
--password-store=basic         no keyring in the zone; the password manager is not the
                               mechanism (passkeys are, see spec/webauthn.md)
--disable-gpu --disable-sync --disable-background-networking --disable-component-update
--no-first-run --no-default-browser-check --mute-audio --lang=en-US
```

Environment the zone provides because the library tree is not at the system paths:
`LD_LIBRARY_PATH`, `FONTCONFIG_PATH`, `XDG_DATA_DIRS` (see the role's
`slice_browser_argv`), plus `PC_BROWSER_BIN` (the unpacked `helium/chrome`).

`--no-sandbox` is a **fallback**, not a choice: the argv loads an AppArmor
profile compiled on the slice root into the zone's namespace, and a failed load
starts the browser with `--no-sandbox`. `status.sandbox` reports which happened,
and the panel shows it — the dev zone is the boundary when it is off.

**What this shape IS, measured 2026-12-23 on a machine that has a GPU** (so that the
numbers below are the launch's and not the hardware's). Reproduced locally with the exact
argv above, the page asked itself and POSTed its own answer to a local collector, so nothing
was read through the CDP connection under test:

| value | the slice's shape | the laptop's shape (headed, on a headless sway) |
|---|---|---|
| WebGL 1 / 2 | **absent** before `--enable-unsafe-swiftshader`, then present, 35 extensions, maxTexture 8192 | present, 37 extensions, maxTexture 16384, `ANGLE (Mesa, Apple M1 Pro …, OpenGL ES 3.2)` |
| screen vs window | **800x600 under a 1280x800 window** before `--screen-info` (innerWidth 1272 > screen.width 800) | 1920x1080 screen, window 1940x1100 outer / 1900-1912x988-1010 inner, inner ≤ screen |
| `document.visibilityState` | `visible`, `hasFocus` true, while nothing is displayed | `visible` only once a page is activated; a lane's background page is `hidden` with `outerWidth` 0 |
| `(pointer: fine)`, `(hover: hover)` | **false** | **false** — the headless sway seat (`WLR_LIBINPUT_NO_DEVICES=1`) has no pointer at all |
| prefers-color-scheme | `light` (the headless default) | `dark`, following the desktop |
| **user agent string** | `… Gecko) **HeadlessChrome**/159.0.0.0 Safari/537.36` | `… Gecko) Chrome/159.0.0.0 Safari/537.36` |
| UA-CH brands | Google Chrome 159 / Chromium 159 / "Not/A)Brand 8", `mobile` false, platform Linux, architecture **arm**, bitness 64 — **so the string and the hints disagree** ("HeadlessChrome" vs a "Google Chrome" brand) | identical hints, agreeing with the string |
| `navigator.webdriver` | false | false |
| fonts, timezone, locale | 9 of 29 families probed, Europe/Rome, en-US | identical |
| WebAuthn platform authenticator | `isUVPAA()` **false** | `isUVPAA()` **false** |

**THE USER AGENT STRING IS THE ONE A BOT WALL READS FIRST, AND `--headless=new` PUTS THE
WORD "HeadlessChrome" IN IT** (measured 2026-12-23: the engine's own `navigate` reply and a page
asking itself both answer `HeadlessChrome/159.0.0.0`, while `navigator.userAgentData.brands` says
"Google Chrome 159" — the two disagree, which is a second signal on top of the first). There are
three ways to meet that, and only one of them is this file's kind of change:

1. **leave it and say so** — what this file does today, and why the laptop has no such row;
2. **stop being headless**: the laptop's shape, a headed Helium on a `WLR_BACKENDS=headless` sway
   output, whose UA says `Chrome/159.0.0.0` because it is not headless (measured the same day).
   This is the honest fix, and it is a **memory and process decision for the slice**, not a flag:
   a compositor plus a headed browser on a `700M/900M` bound is a number nobody has measured yet;
3. **override the UA** (`--user-agent`) — a faked user agent, refused here by rule. A browser that
   lies about what it is is the thing this file exists to keep us out of.

Two rows are the honest floor and stay: **no pointer on the seat** and **no platform
authenticator**. Neither is a flag's doing (a plain Helium with no flag of ours on the same
compositor reports the same two), and neither has an honest flag: the pointer arrives with a
real input device on the seat — the same thing any remote desktop needs, and the way the
owner's own session answers (his seat has one Mouse) — and a platform authenticator arrives
with real hardware. Faking either is out of scope by rule: a media query answered `true` on a
machine with no mouse is a lie, and the point of this file is that the browser says only true
things about itself.

**The sandbox-and-scope interaction nobody had written down** (measured
2026-12-21): Chromium refuses to run with its sandbox when the kernel has
unprivileged user namespaces off, and *separately*, with a reachable user manager,
it moves itself into `app-org.chromium.Chromium-<pid>.scope` — out of the
`systemd-run --scope` that carries the memory bound. See `spec/contexts.md`,
"The bound that does not bind".

## The laptop (`agent-browser.sh`)

Headed, on a private `WLR_BACKENDS=headless` sway output, `systemd-run --user`
unit `pc-agent-browser-<port>`, CDP on `127.0.0.1:9333` (lanes 9334..9400),
`MemoryHigh=6G MemoryMax=8G CPUQuota=200%`, `CDP_MAX_TABS=8`,
`CDP_MAX_CONTEXTS=3`, a reaper, and `view`/`screenshot`/`unview`.

Headed is **load-bearing, not cosmetic**: the passkey ceremony needs a focused
page (`spec/webauthn.md`, trap 3), and `Target.activateTarget` is a no-op in a
headless browser.

## What the two must not copy from each other

* The slice must not take the laptop's tab count: 8 pages is ~11 renderers, which
  is a 2G fact, not a 450M one.
* The laptop must not take the slice's one-tab rule: lanes need their own pages,
  and it has the memory to give them.
* Neither may keep `MemoryHigh` as a *declaration* only: both must read the
  browser's own cgroup back, because the browser may have left it.
