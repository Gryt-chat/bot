import { randomBytes } from "node:crypto";

import { base64url, calculateJwkThumbprint, compactVerify, decodeProtectedHeader, importJWK } from "jose";

/** How long to wait for `server:identity` before treating the server as one that offers no proof. */
export const IDENTITY_TIMEOUT_MS = 5000;

export function createClientNonce(): string {
  return base64url.encode(randomBytes(32));
}

/**
 * The key a `server:identity` proof was signed with, or undefined when the server sent none.
 * Throws on a proof that doesn't hold up, as the desktop client refuses one.
 */
export async function provedServerKey(proof: string | undefined, sentNonce: string): Promise<string | undefined> {
  if (!proof) return undefined;
  const refuse = (why: string) => new Error(`The server's identity proof was refused: ${why}.`);
  const header = decodeProtectedHeader(proof);
  if (header.alg !== "ES256" || !header.jwk) throw refuse("not an ES256 proof carrying its key");
  const keyId = await calculateJwkThumbprint(header.jwk, "sha256");
  const { payload } = await compactVerify(proof, await importJWK(header.jwk, "ES256"), { algorithms: ["ES256"] });
  const claims = JSON.parse(new TextDecoder().decode(payload)) as { nonce?: unknown; iss?: unknown; exp?: unknown };
  if (claims.nonce !== sentNonce) throw refuse("it answers a different request");
  if ((header.kid && header.kid !== keyId) || (claims.iss && claims.iss !== keyId)) throw refuse("it names a different key");
  if (typeof claims.exp === "number" && claims.exp * 1000 < Date.now()) throw refuse("it has expired");
  return keyId;
}

/** `bindChallengeToServer` from @gryt/core: a key the challenge names has to be the one this connection proved. */
export function bindChallengeToServer(challengeKey: string | undefined, proved: string | undefined): string | undefined {
  if (challengeKey && challengeKey !== proved) {
    throw new Error("This server's join request names a different server. Not signing in.");
  }
  return proved;
}
