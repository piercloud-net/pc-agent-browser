# The passkey ceremony

A non-human agent signing in with a passkey. The laptop has done it since
2026-12-13 (its console login client, the piercloud console's usernameless
`/login`); the slice has never done it (`WebAuthn.*` appears nowhere in
`driver.mjs`, and Helium runs with `--password-store=basic`). This file is the
ceremony both obey; `conformance/cases.json` pins the option map and the
credential encoding (`kind: "webauthn-options"`, `kind: "webauthn-credential"`).

## A page that asks while there is no passkey: the hollow key

Every page session starts with an authenticator that holds nothing (`HOLLOW_KEY`, `src/webauthn.ts`). Without it Chromium
asks in a window of its own that no snapshot and no live view shows, and the page waits for ever. Measured 2026-12-28 with
Helium 0.23.1.1 / Chrome 159 on a page of our own, and on Google's sign-in:

| the page's session has | `get()` | make a passkey (kept on the device) | make a plain security key | the page is told it can hold passkeys |
| --- | --- | --- | --- | --- |
| nothing | waits | waits | waits | no |
| an empty platform authenticator | refused at once | **made, and lost with the browser** | **made, and lost** | **yes** |
| the hollow key | refused at once | refused at once | made with "someone was there" off, which a site must refuse | no |

Google then offers "Enter your password" behind "Try another way", which did nothing before.

**It answers first.** With a real authenticator in the same page session the hollow key still ends every request with
NotAllowedError (measured the same day: make, `get()` with and without a list). With the hollow key removed the same
passkey signs, and it signs again after the hollow key was there and gone. So a ceremony removes the hollow key before
step 1 and gives it back in its `finally`.

## The ceremony, in order

All of it happens **on the page's own CDP session** — never on the browser target:

```
Page.enable
Runtime.enable
WebAuthn.enable            { "enableUI": false }
WebAuthn.addVirtualAuthenticator { "options": <the option map below> }
   -> authenticatorId
WebAuthn.addCredential     { "authenticatorId": aid, "credential": <the credential below> }
… the page's own sign-in: the person's path, a real click on the page's button …
WebAuthn.getCredentials    { "authenticatorId": aid }   -> the new signCount
WebAuthn.removeVirtualAuthenticator { "authenticatorId": aid }   (in a finally)
```

The assertion is **page-driven**: nothing "pushes" a credential at the page. The
page asks, the virtual authenticator answers because `automaticPresenceSimulation`
is on, and the trigger is a real user gesture — a click dispatched into the page
(`Input.dispatchMouseEvent` / a real element click), not `Runtime.evaluate`'s
`click()` on a synthetic event inside a background tab.

## The option map (exact, and why each field matters)

```json
{
  "protocol": "ctap2",
  "transport": "internal",
  "hasResidentKey": true,
  "hasUserVerification": true,
  "isUserVerified": true,
  "automaticPresenceSimulation": true,
  "defaultBackupEligibility": true,
  "defaultBackupState": true
}
```

`protocol: ctap2` + `hasResidentKey` is what makes the console's **usernameless**
login possible (the site has no username to send). `isUserVerified` answers the
"is the human here" check; `automaticPresenceSimulation` answers the presence
check without a real finger. `defaultBackup*/BackupState` are what Chrome 159
reports for a synced passkey; without them a site that refuses non-backup-eligible
authenticators (many do, post-passkey-hygiene) refuses the credential.

## The credential (encoding is the trap)

| CDP field | value | note |
| --- | --- | --- |
| `credentialId` | **standard** base64 of the raw id | `base64.b64encode`, **not** base64url — a url-safe id is refused, the failure reads as "no credential" |
| `isResidentCredential` | `true` for a discoverable passkey | false turns a passkey into a second factor |
| `rpId` | the site's RP id | must match the page's origin, exactly |
| `privateKey` | base64 of **PKCS#8 DER** | a JWK or a raw SEC1 key is refused |
| `userHandle` | base64 of the raw bytes | the account's handle; empty only if the site never sent one |
| `signCount` | `max(stored, floor) + 1` | see the counter rule below |

## The counter, and the clone warning

The counter is read from the **authenticator**, not from the assertion:
`WebAuthn.getCredentials` → `credentials[0].signCount`. Then:

1. **Floor first, before the ceremony**: `seed = max(record.signCount,
   elsewhere)`; write the seed down before the ceremony starts, so a killed run
   leaves a floor rather than a hole.
2. **Read back before any verdict**, and write back again in the `finally`
   before the authenticator is removed. A write that does not land is said out
   loud ("NOT stored: …"); a silent no-op is how a stale counter is born.
3. **A stale counter is a clone flag.** MEASURED 2026-12-14: store said 10, the
   authenticator said 100002; the console answered "passkey sign-count
   regression" and "passkey clone warning" and refused. A counter that is not
   written back is a sign-in that works once.

## The four traps, all measured (Helium 0.23.1.1 / Chrome 159)

1. **`WebAuthn.*` is a page-target domain.** Enabled on the browser target it
   fails with `'WebAuthn.enable' wasn't found`.
2. **A virtual authenticator belongs to the session that made it.** A second
   session's `WebAuthn.getCredentials` answers "The Virtual Authenticator
   Environment has not been enabled for this session". So one process adds, signs
   and removes — and on the slice that one process is `driver.mjs`, whose page
   session (`Target.attachToTarget`, `flatten: true`) is already a single session
   for the tab's whole life. That is why the ceremony is cheap here and expensive
   on the laptop (which opens a socket per tab).
3. **A backgrounded ceremony never settles.** No error, no credential; the
   promise simply never resolves. The ceremony's page must be the active page,
   and it must not be demoted mid-flight. Since 2026-12-23 the slice HAS a window
   (spec/launch.md: headed on the driver's own X screen), so the invariant is the
   call's too: the page an op is about is activated (`showOnScreen`,
   `Target.activateTarget`) before the op runs, and the op refuses to run two
   ceremonies at once. The headless rollback shape keeps the old asymmetry.
4. **Cookies live in the context; a virtual authenticator does not.** `WebAuthn.enable`
   and `addCredential` work in **any** context, so a credential can be added to
   whichever page session you hold — but the cookie that says "you are signed in"
   belongs to the jar. A ceremony in the wrong jar signs in and leaves the cookie
   where the next read will not find it.

## On the slice: where the credentials live

The slice's agent holds **its own** credentials, never a copy of the person's:

* The store is one file per jar, in the profile directory
  (`<profile>/passkeys/<sha256(name)>.json`, mode 0600, owner the agent uid),
  holding the same fields the ceremony needs, with `privateKey` in PKCS#8 DER
  base64 and `signCount` last written.
* `passkey enroll` is the human path's other half: the site's own "create a
  passkey" flow runs in the jar's page with the virtual authenticator present,
  and the driver then reads the new credential back with
  `WebAuthn.getCredentials` and stores it. Nothing is imported from anywhere.
* `passkey remove` deletes the row **and** the site's side (a passkey deleted
  only here is a passkey the site still lists; the panel says so).
* The person's passkeys (Bitwarden, the laptop's own passkey store) never
  enter this machine. A passkey that can sign in to the person's accounts is not
  a thing the tenant's image may carry, and the slice's threat model (a decision
  recorded in the consumer's tree) is the reason this sentence is in the contract
  rather than in a comment.
