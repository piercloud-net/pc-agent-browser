# Launch: the flags, and what each one cost

Both sides run the same binary (see `pin/helium.json`) and disagree about almost
every flag, because they are two different jobs: a headed browser on the
operator's laptop with `MemoryHigh=6G`, and a headless browser inside a tenant's
slice with `MemoryHigh=450M/600M`. What must agree is what the flags are *for*.

## The slice (`driver.mjs`)

```
--headless=new                 no window; nothing can attach to a display
--remote-debugging-pipe        CDP on fds 3/4; no port exists, on loopback or anywhere
--user-data-dir=<profile>      one persistent profile, mode 0700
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
