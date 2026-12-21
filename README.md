# pc-agent-browser

The agent browser's shared contract: one Helium pin, one ops vocabulary, one set of
context (jar) semantics, one passkey ceremony — `pin/`, `schema/`, `spec/`,
`conformance/` — for **two implementations that stay two**.

> **This is changing, on purpose.** Owner ruling 2026-12-21T02:41Z (*"why no code in
> pc-agent-browser? why not publish both there and let them share their primitives
> and checks?"*) makes this repo the ONE implementation, published as signed tagged
> releases and installed by both consumers. Issue #7 carries the ten-step migration
> and the threat-model line that keeps the laptop's auth surface out of the tenant's
> image; the sections below describe the contract as it stands until each step lands.
> Today's state: **step 2 landed.** The engine lives here — `src/` + `bin/pc-browser.mjs`
> — ported line for line from the slice's `driver.mjs` and graded by the cases; nothing
> consumes it yet, because pc-tenant keeps running its own copy of the driver until step
> 5 switches it to a release.

Owner ruling (2026-12-21 02:02Z, B): one shared agent-browser **core**, used by both

| side | where | what it is |
| --- | --- | --- |
| the laptop | `pc-host/tools/verification-browser` (`cdp.py`, `console_login.py`) | the operator's tooling: a headed Helium on `:9333` behind a private sway output, per-lane pages and per-tenant jars, the passkey ceremonies, ~40 files of provider logins |
| the slice | `pc-tenant` `ansible/roles/slice_browser` (`driver.mjs`) + `pc-agentd` (`src/browser.ts`) | the tenant's own browser inside the dev zone: a pinned Helium driven over a **CDP pipe** (no port anywhere), one tab, a `MemoryHigh`/`MemoryMax` bound, no `evaluate` verb |

## What "shared core" means here, and what it does not

This repository holds **no runtime code**. It holds the four things the two
implementations must agree on, in the only form both can consume, plus the cases
that prove they do:

| shared as | file | why this form |
| --- | --- | --- |
| **data** (a pin) | `pin/helium.json` | one Helium version and per-arch sha256. The drift it kills is already in the tree: `agent-browser.sh` defaults `HELIUM_VERSION=0.22.7.1` while the slice pins `0.23.1.1`, and `console_login.py`'s measured mechanics say "Live-verified, Helium 0.23.1.1 / Chrome 159" — three answers in two repos. |
| **data** (a schema) | `schema/ops.json` | the slice's JSON-lines vocabulary, producer `driver.mjs`, consumer `pc-agentd`. A schema is data; both sides already speak it. |
| **spec + conformance** | `spec/contexts.md`, `spec/webauthn.md`, `spec/launch.md`, `conformance/cases.json` | the parts that are an *algorithm* rather than a format: LRU disposal, the ledger row, the WebAuthn option map and credential encoding, the launch flags and what each one costs. Both sides implement it in their own language and both run the same cases. |
| **a runner contract** (not a runner) | `conformance/README.md` | each side ships `conformance/runner.{mjs,py}` that maps each case `kind` to its own implementation. This repo ships the reference runner (`conformance/run.mjs`) as the executable form of the spec — not as something either side imports. |

Evidence for "spec, not one implementation", from the two trees:

* The **transports are opposites by design**: a port on the laptop (so lanes can
  share one browser) and a pipe on the slice (so nothing else can attach). The
  laptop's whole client is built on `/json/list` and one WebSocket per page;
  neither exists over `--remote-debugging-pipe`.
* The **runtimes are chosen, not accidental**: the slice runs `node` builtins
  only, on the zone's own pinned `/opt/bb-sdk/bin/node`, with no dependency tree
  inside the tenant's image; the laptop runs Python with a 205 KB `cdp.py`.
* The **auth surface is laptop-only and must stay there**: per-provider console
  logins, Bitwarden write-back, unlock/approve ceremonies. Shipping that into
  the tenant's image is a threat-model change, not a refactor.
* What genuinely overlaps is small and *is* worth one home: the pin, the ops
  vocabulary, the jar semantics, the WebAuthn mechanics.

A merge into one implementation would force one language on a tree that is
deliberately split, to serve an audience of two, and would put the operator's
provider logins on the tenant's disk. So: **contract + conformance**, and each
side pins *this repo* by version and sha256 (see "Pinning" below).

## Pinning

A consumer vendors two things, byte for byte, and runs the cases:

```
pin/helium.json          -> <consumer>/…/pc-agent-browser/helium.json
schema/ops.json          -> <consumer>/…/pc-agent-browser/ops.json
conformance/cases.json   -> <consumer>/…/pc-agent-browser/cases.json
VENDORED                 -> sha256 of each file above + the commit this repo was at
```

`VENDORED` is the whole discipline: a consumer's test recomputes the sha256 of
each vendored file and compares it with the `VENDORED` line, so an edit to a
vendored copy without a re-vendor is a red, and a bump is one commit in one
place. Vendoring beats a fetch at build time for the same reason the slice's
Helium is pinned by sha256: a network read at converge time is a decision nobody
recorded.

## Conformance: what both sides run

`conformance/cases.json` holds cases both sides can apply without a browser
(`kind` names the local function each runner provides) and, separately, the
cases that need one (`"requires": "browser"`, run by hand, never in hosted CI).
`conformance/README.md` spells out the contract of a runner and lists each
`kind`, its input and its expected output.

## The code (steps 2 onward)

```
bin/pc-browser.mjs   the one entry point. Two modes:
                       driver   the JSON-lines wire schema/ops.json describes (ops/1);
                                what a slice's pc-agentd speaks over a pipe
                       subject  answer the conformance cases about THIS build
                                (conformance/README.md, "Subjects")
src/browser.ts       the engine: launching the pinned Helium, the CDP pipe, the one
                     page/tab rule, jars and their pages, the ops
src/config.ts        what comes from the environment (binary, profile, window)
src/log.ts           one JSON line per answer on stdout; diagnostics on stderr
src/url.ts           checkUrl — the one place an address is judged, and the refusal tag
src/jars.ts          the ledger rows, the LRU rule, the file they live in
src/memory.ts        the cgroup reading, and whether one more jar fits under it
src/ops.ts           the op table (names + args) the schema is held against
src/webauthn.ts      the option map and the credential payload — the ceremony's pure half
src/conformance.ts   this build AS a subject, answering from the modules above
```

Node runs the `.ts` sources directly (`engines`: `>=22.18`): type stripping, no build
step, no dependency tree — the same shape the slice runs in the dev zone. Step 4 turns
this into a single bundled `driver.mjs` for consumers to install; until then the
sources ARE the artifact.

## What is in here because it was measured, not assumed

* `spec/launch.md` — the flags, each with the measurement that put it there.
* `spec/contexts.md` — the `MemoryHigh`/`MemoryMax` measurement that made the
  slice's context count a **runtime gate** rather than a constant, and the
  measured fact that **Helium moves itself into its own systemd scope** (`app-\$1-\$2.scope`,
  `MemoryMax=infinity`) whenever a user manager answers on DBus, so a
  `systemd-run --scope -p MemoryHigh=` bound stops binding the browser the moment
  that call succeeds.
* `spec/webauthn.md` — the ceremony and the four traps `console_login.py` paid for.

## Working on this repo

```sh
tools/check.sh          # the reference runner (both arms), the mutant proof, and the
                        # pin/schema cross-checks -- all offline

node conformance/run.mjs --subject "<command>"   # grade ANY implementation over the
                                                 # subject protocol (conformance/README.md)

node bin/pc-browser.mjs subject < requests.jsonl  # this build, as a subject (what check.sh
                                                 # proves before anything ships)

node tools/wire-parity.mjs "<old>" "<new>"       # two builds, one wire: the same lines,
                                                 # the same replies (the migration proof)
```

Work lands on `dev`; `main` is the stable snapshot, as in `pc-tenant` and
`pc-host`. Neither consumer imports this repo at run time.

Written 2026-12-21 by the lane that merged the two browsers' contract
(`pc-tenant` day/agent-browser-share). Design note:
`Goldmine personal/github/pc-tenant/features/2026-12-21-agent-browser-share.md`.
