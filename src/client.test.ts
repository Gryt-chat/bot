import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { calculateJwkThumbprint, decodeJwt, exportJWK, generateKeyPair, SignJWT } from "jose";
import type { Socket } from "socket.io-client";

import { GrytBot, type GrytBotOptions } from "./client.ts";
import { createIdentity } from "./identity.ts";

interface Internals {
  identity: unknown;
  identify(socket: Socket): void;
  settleIdentity(socket: Socket, proof: string | undefined): void;
  answerChallenge(socket: Socket, challenge: { nonce: string; serverHost: string; serverKey?: string }): Promise<void>;
}

async function harness(options: Partial<GrytBotOptions> = {}) {
  const bot = new GrytBot({ host: "chat.example.com", helpCommand: false, ...options });
  const inside = bot as unknown as Internals;
  inside.identity = (await createIdentity()).identity;
  const sent: [string, Record<string, string>][] = [];
  const errors: Error[] = [];
  bot.on("error", (e) => errors.push(e));
  const socket = { emit: (event: string, payload: Record<string, string>) => sent.push([event, payload]) } as unknown as Socket;
  const answer = async (serverHost: string, serverKey?: string) => {
    sent.length = 0;
    await inside.answerChallenge(socket, { nonce: "n1", serverHost, serverKey });
    const verify = sent.find(([e]) => e === "server:verify");
    return verify ? decodeJwt(verify[1].assertion) : undefined;
  };
  return { inside, socket, sent, errors, answer };
}

async function proofFor(nonce: string) {
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const jwk = await exportJWK(publicKey);
  const proof = await new SignJWT({ nonce }).setProtectedHeader({ alg: "ES256", jwk }).sign(privateKey);
  return { proof, keyId: await calculateJwkThumbprint(jwk, "sha256") };
}

describe("answering a join challenge", () => {
  it("signs for the host it dialled", async () => {
    const { answer, errors } = await harness();
    assert.equal((await answer("CHAT.example.com."))?.aud, "CHAT.example.com.");
    assert.equal(errors.length, 0);
  });

  it("refuses a challenge naming another host", async () => {
    const { answer, errors } = await harness();
    assert.equal(await answer("other.example.com"), undefined);
    assert.match(errors[0].message, /other\.example\.com/);
  });

  it("signs for the expected host instead when one is set", async () => {
    const { answer } = await harness({ host: "http://gryt-server:5000", expectedHost: "chat.example.com" });
    assert.equal((await answer("chat.example.com"))?.aud, "chat.example.com");
    assert.equal(await answer("gryt-server:5000"), undefined);
  });

  it("signs the key this connection proved, and refuses a challenge naming another", async () => {
    const { inside, socket, sent, answer } = await harness();
    inside.identify(socket);
    const { proof, keyId } = await proofFor(sent[0][1].clientNonce);
    inside.settleIdentity(socket, proof);
    assert.equal(sent.at(-1)?.[0], "server:join");
    assert.equal((await answer("chat.example.com", keyId))?.server_key, keyId);
    assert.equal(await answer("chat.example.com", "key-of-another-server"), undefined);
  });

  it("joins an old server that proves nothing, with a plain assertion", async () => {
    const { inside, socket, sent, answer } = await harness();
    inside.identify(socket);
    inside.settleIdentity(socket, undefined);
    assert.equal(sent.at(-1)?.[0], "server:join");
    assert.equal((await answer("chat.example.com"))?.server_key, undefined);
  });

  it("stops before joining when the proof answers another nonce", async () => {
    const { inside, socket, sent, errors } = await harness();
    inside.identify(socket);
    inside.settleIdentity(socket, (await proofFor("replayed")).proof);
    assert.ok(!sent.some(([e]) => e === "server:join"));
    assert.match(errors[0].message, /did not prove its identity/);
  });
});

describe("paging back", () => {
  it("sends the oldest message's id next to its time, for a channel and a thread", async () => {
    const bot = new GrytBot({ host: "chat.example.com", helpCommand: false });
    const sent: [string, Record<string, unknown>][] = [];
    const listeners = new Map<string, (raw: unknown) => void>();
    const reply: Record<string, string> = { "chat:fetch": "chat:history", "thread:fetch": "thread:history" };
    const socket = {
      on: (event: string, cb: (raw: unknown) => void) => listeners.set(event, cb),
      off: (event: string) => listeners.delete(event),
      emit: (event: string, payload: Record<string, unknown>) => {
        sent.push([event, payload]);
        listeners.get(reply[event])?.({ conversation_id: "c", thread: { thread_id: "t", root_message_id: "r0" }, before: payload.before, items: [] });
      },
    };
    Object.assign(bot, { connection: socket, require: () => {} });
    await bot.history("c", { before: "2026-01-01T00:00:01.000Z", beforeMessageId: "m2" });
    await bot.thread("c", "t", { before: "2026-01-01T00:00:01.000Z", beforeMessageId: "r2" });
    assert.deepEqual(sent.map(([event, payload]) => [event, payload.beforeMessageId]), [["chat:fetch", "m2"], ["thread:fetch", "r2"]]);
  });
});
