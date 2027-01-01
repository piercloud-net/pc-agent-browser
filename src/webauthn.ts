// The passkey ceremony's pure half: the option map and the credential payload that
// the CDP `WebAuthn.*` calls take. spec/webauthn.md is the contract, and the
// conformance cases `webauthn.options` and `webauthn.credential` hold this file to it
// key for key: an extra field is drift, a missing one is a ceremony that fails on a
// site that checks it.
//
// The ceremony itself -- the authenticator added on the PAGE session, the page's own
// click, the counter read back and written down, and the `finally` that removes it --
// is issue #7 step 6. It needs a browser; this file deliberately does not.

/** The exact option map `WebAuthn.addVirtualAuthenticator` gets.
 *
 * `protocol: ctap2` with `hasResidentKey` is what makes a usernameless login
 * possible (the site has no username to send); `automaticPresenceSimulation` answers
 * the presence check without a finger; `defaultBackupEligibility`/`defaultBackupState`
 * are what Chrome 159 reports for a synced passkey, and a site that refuses
 * non-backup-eligible authenticators refuses the credential without them. */
export const WEBAUTHN_OPTIONS = {
  protocol: "ctap2",
  transport: "internal",
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: true,
  automaticPresenceSimulation: true,
  defaultBackupEligibility: true,
  defaultBackupState: true,
} as const;

/** THE KEY THAT HOLDS NOTHING (2026-12-28). This browser has no passkey of anybody's, and a page that
 * asks for one must hear that. Without an authenticator Chromium asks in a window of its own, which
 * neither the live view nor a snapshot shows, and the page waits for ever: Google stays on "Verifying
 * it's you..." and its "Try another way" does nothing. With this one the request ends at once with
 * NotAllowedError and Google offers the password.
 *
 * It is a plain USB key that keeps nothing and verifies nobody, so no site is told this machine can hold
 * a passkey, and a request to make one is refused. A site that asks for a plain security key gets an
 * answer whose "someone was there" bit is off (`isBadUP`), which a site must refuse: nobody may end up
 * with a second factor that exists only in this browser's memory. */
export const HOLLOW_KEY = {
  protocol: "ctap2",
  transport: "usb",
  hasResidentKey: false,
  hasUserVerification: false,
  isUserVerified: false,
  automaticPresenceSimulation: true,
} as const;

/** Give one page session the hollow key. `send` speaks on that session. A key that could not be told to
 * say "nobody was there" is taken away again: no answer is better than a false one. */
export async function giveHollowKey(send: (method: string, params?: Record<string, unknown>) => Promise<any>): Promise<void> {
  await send("WebAuthn.enable", { enableUI: false });
  try {
    const { authenticatorId } = await send("WebAuthn.addVirtualAuthenticator", { options: { ...HOLLOW_KEY } });
    await send("WebAuthn.setResponseOverrideBits", { authenticatorId, isBadUP: true });
  } catch (error) {
    await send("WebAuthn.disable").catch(() => undefined);
    throw error;
  }
}

export type CredentialInput = {
  credentialIdB64: string;
  rpId: string;
  privateKeyPkcs8B64: string;
  userHandleB64: string;
  discoverable?: boolean;
  signCountStored?: number;
  signCountFloor?: number;
};

/** The `WebAuthn.addCredential` payload, from a stored row.
 *
 * ENCODING IS THE TRAP (spec/webauthn.md): `credentialId` and `userHandle` are
 * STANDARD base64 -- a url-safe id is refused and the failure reads as "no
 * credential" -- and `privateKey` is PKCS#8 DER, base64: a JWK or a raw SEC1 key is
 * refused.
 *
 * `signCount` is `max(stored, floor) + 1` because the counter is read from the
 * authenticator, not from the assertion: a counter that goes backwards is a clone
 * warning the site answers with a refusal. */
export function toCredential(input: CredentialInput): Record<string, unknown> {
  const stored = Number(input.signCountStored) || 0;
  const floor = Number(input.signCountFloor) || 0;
  return {
    credentialId: String(input.credentialIdB64),
    isResidentCredential: input.discoverable === true,
    rpId: String(input.rpId),
    privateKey: String(input.privateKeyPkcs8B64),
    userHandle: String(input.userHandleB64),
    signCount: Math.max(stored, floor) + 1,
  };
}
