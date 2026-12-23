# Contexts and the jar ledger

A **context** is a CDP browser context (`Target.createBrowserContext`): its own
cookies, its own storage, its own virtual authenticators — a **jar**. This file is
the semantics both implementations obey; the cases in `conformance/cases.json`
(`kind: "lru"`, `kind: "ledger-row"`) are its executable half.

## Why the thing exists, in one paragraph each side has paid for

The laptop's version (pc-host #4560, merged 2026-12-21T01:53Z): one persistent
agent profile, five lanes, one jar. A second sign-in to the same site overwrote
the first, and a read then answered about *the account that was signed in* rather
than about the product. The slice's version (`driver.mjs`, today): one profile,
one tab, and `forget` — the only session verb — deletes every jar at once, so
there is no way to say whose session an answer used either.

## Identity

* A context is named by the **caller**: `name` is vocabulary, never a domain, and
  never parsed by the implementation. The implementation stores it so a later
  call can find the same row again.
* `agent` (optional) records *whose* jar it is when more than one agent shares the
  browser. Empty means "the one agent this browser has".
* Names in use, by convention:
  `console:<account>` (the piercloud console as `memdiet8`, `test`, `tutto`…),
  `site:<host>:<account>` (any other site), `agent:<agent>` (an agent's own
  browsing jar). The convention is the reader's; the implementation never
  depends on it.

## The ledger

One JSON file, one read-modify-write under `flock`, one atomic rewrite
(`<file>.tmp` then rename). Rows:

```
{ "name": "console:memdiet8", "agent": "", "born": <unix>, "used": <unix>,
  "hold": false, "browserContextId": "<cdp id>" }
```

* **Use, not birth, is what a bound may spend.** Every lookup that finds a live
  row rewrites `used`. LRU order is `used`, falling back to `born` for a row that
  was created and never touched again.
* `hold` is a caller's promise that the row survives an empty moment (a ceremony
  about to start, a page about to be re-opened). It is not a refcount, and it
  does not protect a jar from the memory gate (below) for ever: a held jar that
  cannot be afforded is refused, not silently dropped.
* **A context dies with the browser.** Unlike a profile, a context exists only in
  the browser process that made it: there is no directory to find again after a
  restart. The ledger therefore records *what a name means*, and a name whose row
  the new process did not vouch for is gone. Both sides name that state in their
  status ("`forgotten`: every jar this browser held"), and neither pretends a
  jar survived a restart.
* **A SIGN-IN THAT MUST LAST LIVES IN THE PROFILE, NOT IN A JAR** (measured
  2026-12-23). The line above is the whole reason: a jar is per-process, so the
  browser dying — a crash, the laptop's own watchdog replacing a browser that
  stopped answering, `systemd-oomd` picking the biggest leaf, a reboot — takes
  every jar with it and the next run starts as a stranger to every site. The
  default context is the only memory that outlives the process, because it is the
  profile on disk. So: a jar is for a borrowed identity that must be kept apart
  (a tenant's console, a second account); a step whose *value* is being a browser
  the site has seen before runs in the default context. On the laptop that is
  `cdp.py --shared` / `CDP_SHARED_CONTEXT=1`; `soft_authn.py signin --context
  default` and `pc_update_approve.py` (whose default is `default`) already do it,
  and **`console_login.py` is the deliberate counter-example**: a tenant's console
  session lives in `console:<alias>`, and the default context is never read for a
  tenant and never written (`console_login.py:83-84`). The rule is "the identity the
  step's value depends on": the machine's own standing sign-in goes in the profile,
  a borrowed one does not.
* **A profile in a swept root is not a memory.** `src/config.ts` carries the
  measured version of this (an override under `/tmp`, `/var/tmp`, `/dev/shm` or
  `$TMPDIR` is refused at launch, by name), and the rule the consumer keeps is:
  the profile lives on persistent storage, mode 0700, one per machine — inside a
  piercloud, one per piercloud — and never in a backup or a log that leaves the
  machine without saying so. It is the tenant's sign-ins, not a cache.
* `browserContextId` is per-process and is never a stable identity across
  processes. Only `name` is.

## One page per jar, on the slice

The laptop runs many pages per context; the slice runs **one**, because the
slice's browser is a memory decision and every page is a renderer (see
`spec/launch.md`). The rule: a context on the slice holds exactly one page, and
the default context keeps the one tab the driver already maintains. A second
`navigate` inside a context navigates that context's page.

**Never dispose the last page of the browser.** On the laptop a window closed is
the session stopped (`cdp.py`'s `room = max(0, len(remaining) - 1)`); over a pipe
the last target going away can end the process, so eviction that would empty the
browser is a refusal, not a disposal.

## Least-recently-used disposal — the exact rule

Given the ledger's rows, `maxContexts` and the pages the browser reports:

1. `spare` = rows that **hold no page** and are **not held**.
2. If `len(spare) <= maxContexts`: dispose nothing.
3. Otherwise dispose the oldest `len(spare) - maxContexts` rows, ordered by
   `(used or born)` ascending.
4. Before disposing, re-read the browser's own page list in the same breath and
   refuse if any page still names the context (`Target.disposeBrowserContext`
   takes the pages with it, which is only safe when there are none).
5. Prove it: the context id is absent from `Target.getBrowserContexts`
   afterwards, and the event is logged with `reason=context-disposed`,
   `context=`, `name=`.

Rule 3's tie-break is the name, so the order is total and the same on both sides
(it is what `conformance/cases.json` asserts).

## The memory gate — the slice's addition, and why it is not a constant

`maxContexts` alone is the wrong bound on the slice, and the measurement says
so. MEASURED 2026-12-21, on the real pinned Helium (0.23.1.1 / Chrome 159), with
`driver.mjs`'s exact flags, inside the slice's own cgroup bounds:

| bound | after start (about:blank) | one real page | a second page, same jar | a second **jar**, one page | peak |
| --- | --- | --- | --- | --- | --- |
| `MemoryHigh=450M MemoryMax=700M` | 353 MiB | 481 MiB | 487 MiB | 485 MiB (3 renderers, 9 procs) | 536 MiB |
| `MemoryHigh=600M MemoryMax=900M` | 612 MiB | 637 MiB | 637 MiB | 658 MiB (3 renderers, 9 procs) | 674 MiB |

Read the first column again: **the browser sizes itself to the knob.** At 450M
high it sits at ~353–461 MiB before anything is asked of it; at 600M it sits at
~612. The second jar adds one renderer process (a new storage partition cannot
share one) and 0–20 MiB on top of that, *while the cap has already been reached*.
So a context count is not what protects the slice: the headroom at the moment of
creation is. Hence:

* The driver reads **its own cgroup** (`memory.current`, `memory.high`,
  `memory.max`, `memory.events`) — the same reading that `status` reports.
* A `context` op is **refused** when creating one would leave less than
  `contextHeadroomMiB` (config, default 96) of the `memory.high` budget: the
  refusal names the numbers, and the caller's answer is "dispose a jar" or "use
  the default tab".
* `maxContexts` (config, default **2** on the slice, 3 on the laptop) is the
  upper bound the LRU rule enforces; the gate is the lower one. Both are needed:
  the LRU rule keeps a bounded ledger, the gate keeps the slice alive.

A jar's cost on the slice is therefore **one renderer process plus whatever the
page in it holds**, and the number to plan with is the renderer count, not a
per-context constant.

## The bound that does not bind, measured

**Helium moves itself out of the scope you started it in.** Like Chromium, the
binary creates a transient unit named `app-\$1-\$2.scope` (the literal string is in
the binary: `app-$1-$2.scope`) through the **user manager** as soon as one answers
on the session bus, and that unit carries `MemoryHigh=infinity`,
`MemoryMax=infinity`, `TasksMax=19218`. MEASURED 2026-12-21 on a laptop:

```
systemd-run --user --scope -p MemoryMax=700M … helium … (headed, on the driver's own X screen: spec/launch.md)
  → /proc/<helium>/cgroup = …/app-org.chromium.Chromium-<pid>.scope
  → systemctl --user show app-org.chromium.Chromium-<pid>.scope -p MemoryMax
      MemoryMax=infinity
  (the browser reached 1.07 GiB inside a 700M bound, no OOM)
```

With `DBUS_SESSION_BUS_ADDRESS` pointed at a dead socket the same command stays
in the scope and the bound binds (measured: the browser sat at the high watermark
and the unit's own peak agreed with `memory.current`).

Consequences the slice must keep true, and nothing in it asserts today:

1. The browser's own cgroup must be the driver's cgroup. `status` reports both
   (`memory.cgroup` and `memory.escaped` — the children found outside it), so a
   bound that stopped binding is visible in the panel instead of in an OOM.
2. The zone's start path must make the user-manager route unavailable (the agent
   uid inside the dev zone has no session bus), or re-apply the bound to the
   escaped unit. The measured way to check is the `status` reading above, not the
   unit's declaration.
3. A slice whose browser escapes its `MemoryMax` is the slice that takes its
   neighbours down with it — which is exactly what the role's memory numbers
   exist to prevent.

## Traps, both paid for

* **The laptop's:** `/json/list`'s `browserContextId` answers `null` for every
  page, including a lane's own context. A reader that took that `null` for "the
  default jar" concluded the opposite of the truth. The fix is a rule: ask
  `Target.getTargets` (`target_contexts()`), one browser call, one instant.
* **The slice's, the same trap from the other side:** `Target.getTargets` reports
  the *profile's own* context id for a default-context page, not `null` as the
  CDP docs describe (measured 2026-12-14). So the default context is **computed**:
  the context ids seen on pages minus the ids `Target.getBrowserContexts` lists.
  With the subtraction unavailable, the answer is `{none}`, never a guess.
* **A tab id is not a context id.** The laptop's `Tab.id` is the socket's message
  counter; reading it as a context answered "no such context" for every tab.
* **A jar is not a privacy boundary against the person.** Contexts separate
  cookies and storage between *accounts*; they do not separate the agent from the
  person sharing the browser, and they are not a memory boundary at all.

* **A jar's page arrives before its reply (issue #16, 2026-12-23).** `Target.createTarget`
  answers *after* the browser has announced the target, so a jar's own page reached the
  one-tab rule's arm first, was not yet in `pages`, and was closed as "some other second
  page": the jar opened, `status.contexts` said `pages: 0`, and every page op in it
  answered *Session with given id not found*. The rule now spares the page of a context
  this process is opening at that moment. A consumer sees only the fixed behaviour, but
  the fact is worth writing down: **the tab rule is decided against what the driver
  knows, and an event is not knowledge until the driver has recorded it.**
