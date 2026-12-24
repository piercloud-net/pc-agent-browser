# pc-agent-browser

The agent browser: **one implementation**, published as a tagged release and installed by
both consumers — the engine in `src/`, the artifact in `dist/driver.mjs`, one Helium pin,
one ops vocabulary, one set of context (jar) semantics, one passkey ceremony, and the
cases that grade every build (`pin/`, `schema/`, `spec/`, `conformance/`).

> **Where this is, 2026-12-23.** Owner ruling 2026-12-21T02:41Z (*"why no code in
> pc-agent-browser? why not publish both there and let them share their primitives and
> checks?"*); issue #7 carries the ten-step migration and the threat-model line.
> **v0.1.0 is the first release.** It carries today's engine — the 2026-12-21 port plus
> every change the slice's driver took after it, so the artifact is not a snapshot of the
> port but of the driver as it stands — and pc-tenant vendors it byte for byte in place of
> its own `driver.mjs`. The laptop is **not** converted yet: it still runs its Python on
> `:9333` and reaches nothing here (steps 7 and 8). The threat-model line holds: no
> provider login, no keychain, no unlock/approve ceremony enters the artifact.

Owner ruling (2026-12-21 02:02Z, B): one shared agent-browser **core**, used by both

| side | where | what it is |
| --- | --- | --- |
| the laptop | `pc-host/tools/verification-browser` (`cdp.py`, `console_login.py`) | the operator's tooling: a headed Helium on `:9333` behind a private sway output, per-lane pages and per-tenant jars, the passkey ceremonies, ~40 files of provider logins |
| the slice | `pc-tenant` `ansible/roles/slice_browser` (`driver.mjs`) + `pc-agentd` (`src/browser.ts`) | the tenant's own browser inside the dev zone: a pinned Helium driven over a **CDP pipe** (no port anywhere), one tab, a `MemoryHigh`/`MemoryMax` bound, no `evaluate` verb |

## What is shared, and in which form

The engine is here, and so are the four things both sides must agree on. The forms
differ on purpose — code where one binary is the point, data where two sides read the
same bytes:

| shared as | file | why this form |
| --- | --- | --- |
| **code** (the engine) | `src/*.ts` → `dist/driver.mjs` | one implementation, one file, node builtins only. `tools/bundle.mjs` strips the types with node's own stripper, so publishing needs no dependency tree either. |
| **data** (a pin) | `pin/helium.json` | one Helium version and per-arch sha256. The drift it kills is already in the tree: `agent-browser.sh` defaults `HELIUM_VERSION=0.22.7.1` while the slice pins `0.23.1.1`, and `console_login.py`'s measured mechanics say "Live-verified, Helium 0.23.1.1 / Chrome 159" — three answers in two repos. |
| **data** (a schema) | `schema/ops.json` | the slice's JSON-lines vocabulary, producer `driver.mjs`, consumer `pc-agentd`. A schema is data; both sides already speak it. |
| **spec** | `spec/contexts.md`, `spec/webauthn.md`, `spec/launch.md` | the parts that are an *algorithm* rather than a format, written down where the code is: LRU disposal, the ledger row, the WebAuthn option map and credential encoding, the launch flags and what each one costs. A fix to any of them lands in `src/` once and reaches every consumer with the next release. |
| **the cases** | `conformance/cases.json` + `conformance/run.mjs` | the executable form of the spec, and the one thing that grades a build before it ships: `--subject "<cmd>"` grades ANY implementation over the subject protocol, and pc-tenant's own runner holds its vendored copy to the same rows. |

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

That last bullet is the line that survives the ruling unchanged, and it is why the
artifact is a **driver**, not "the laptop's browser": what ships is the engine, the pin,
the wire, the jar semantics and the passkey mechanics. The provider logins, the
Bitwarden write-back and the unlock/approve ceremonies stay in pc-host, in Python, and
reach the engine as a subprocess. A consumer pins *this repo* by tag, commit and sha256
(see "Releases" below).

## Releases: what is published, and what a consumer pins

`tools/release.sh` builds the artifact and the sums for it; a tag points at the result.

```
dist/driver.mjs          the engine, one file, plain ESM, node builtins only
conformance/cases.json   the cases    \  unchanged by a release: a consumer's
schema/ops.json          the wire     /  existing VENDORED lines stay valid
pin/helium.json          the browser's pin
pin/xvfb.json            the screen's pin (the X server a consumer's tree carries, spec/launch.md)
SHA256SUMS               the sha256 of the five above (path + digest, in that order)
```

A consumer vendors the bytes — no fetch at converge time, for the reason the slice's
Helium is pinned by sha256: a network read during a converge is a decision nobody
recorded — and pins them the way pc-tenant pins every archive it carries:

```
tag          v0.1.0
commit       the tag's own commit on dev
driver.mjs   sha256 of dist/driver.mjs   (pc-tenant ships it as the role's files/pc-browser/driver.mjs)
```

**It is not signed, and that is a decision with a reason.** The platform's signer is
pc-mint, and what pc-mint's `sign` verb signs is a pc-tenant release *manifest*: the object
every slice's reader verifies against `image/trust/release.pub.pem` and an initrd gate,
reachable only from the cut host with a caller certificate pinned inside the guest. A
browser archive is not that object, and a second key story invented here would be a
worse answer than the pin above. When pc-mint grows an archive verb, `tools/release.sh` is
the one place that changes.

The discipline is the consumer's own check: pc-tenant recomputes the digest of the file
it ships and carries it in its invariant test, so a copy edited without a re-vendor is a
red on the side that drifted.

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

src/share.ts         the one folder a browser user and an agent share: plain file names,
                     no symlink followed, O_NOFOLLOW at the open (the profile is next
                     door, and this user's files ARE the sign-ins)

Node runs the `.ts` sources directly (`engines`: `>=22.18`): type stripping, no build step,
no dependency tree — the same shape the slice runs in the dev zone. The artifact is
the bundle: `tools/bundle.mjs` concatenates the modules in dependency order, strips the
types with node's own `stripTypeScriptTypes`, and writes `dist/driver.mjs` — one plain-ESM
file, node builtins only, no bundler dependency either. The bundle keeps the driver's
argv: `node driver.mjs` is the driver, `node driver.mjs subject` answers the cases, so a role
that has always run a driver keeps running it unchanged.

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
`tools/check.sh`          # the reference runner (both arms), the mutant proof, and the
                        # pin/schema cross-checks -- all offline

`node conformance/run.mjs --subject "<command>"`   # grade ANY implementation over the
                                                 # subject protocol (conformance/README.md)

`node bin/pc-browser.mjs subject < requests.jsonl`  # this build, as a subject (what check.sh
                                                 # proves before anything ships)

`node tools/wire-parity.mjs "<old>" "<new>"`       # two builds, one wire: the same lines,
                                                 # the same replies (the migration proof)

`tools/release.sh`        # what a tag points at: the bundle, the grade of the bundle
                        # itself, SHA256SUMS. Deterministic: same tree, same bytes.
```

Work lands on `dev`; `main` is the stable snapshot, as in `pc-tenant` and
`pc-host`. Neither consumer imports this repo at run time: pc-tenant vendors
`dist/driver.mjs` as its own `driver.mjs`, and the laptop reaches the same engine as a
subprocess over the ops wire when it adopts it (pc-host #4560's neighbourhood, steps
7 and 8 of issue #7).

Written 2026-12-21 by the lane that merged the two browsers' contract
(`pc-tenant` day/agent-browser-share). Design note:
`Goldmine personal/github/pc-tenant/features/2026-12-21-agent-browser-share.md`.
