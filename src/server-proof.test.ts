import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { calculateJwkThumbprint, decodeJwt, exportJWK, generateKeyPair, SignJWT } from "jose";

import { createIdentity } from "./identity.ts";
import { bindChallengeToServer, createClientNonce, provedServerKey } from "./server-proof.ts";

async function proofFor(nonce: string): Promise<{ proof: string; keyId: string }> {
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const jwk = await exportJWK(publicKey);
  const proof = await new SignJWT({ nonce }).setProtectedHeader({ alg: "ES256", jwk }).sign(privateKey);
  return { proof, keyId: await calculateJwkThumbprint(jwk, "sha256") };
}

describe("checking the server's identity proof", () => {
  it("takes the key from a proof over the nonce it sent", async () => {
    const nonce = createClientNonce();
    const { proof, keyId } = await proofFor(nonce);
    assert.equal(await provedServerKey(proof, nonce), keyId);
  });

  it("refuses a proof over another nonce", async () => {
    const { proof } = await proofFor("replayed");
    await assert.rejects(() => provedServerKey(proof, createClientNonce()), /different request/);
  });

  it("treats no proof as an older server", async () => {
    assert.equal(await provedServerKey(undefined, createClientNonce()), undefined);
  });
});

describe("binding a challenge to the server", () => {
  it("signs for the proved key whether or not the challenge names it", () => {
    assert.equal(bindChallengeToServer("k1", "k1"), "k1");
    assert.equal(bindChallengeToServer(undefined, "k1"), "k1");
    assert.equal(bindChallengeToServer(undefined, undefined), undefined);
  });

  it("refuses a key this connection didn't prove", () => {
    assert.throws(() => bindChallengeToServer("k2", "k1"), /different server/);
    assert.throws(() => bindChallengeToServer("k2", undefined), /different server/);
  });

  it("puts the key into the assertion as server_key", async () => {
    const { identity } = await createIdentity();
    const bound = decodeJwt(await identity.assertion("chat.example.com", "n1", "k1"));
    assert.equal(bound.server_key, "k1");
    assert.equal("server_key" in decodeJwt(await identity.assertion("chat.example.com", "n1")), false);
  });
});
