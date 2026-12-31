import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";

import { bindChallengeToServer, challengeHostMatches, evaluateServerProof } from "@gryt/core";
import { base64url, decodeJwt } from "jose";
import { io, type Socket } from "socket.io-client";

import {
  buildHelpText,
  parseCommand,
  splitArgs,
  type CommandContext,
  type CommandOptions,
  type RegisteredCommand,
} from "./commands.ts";
import { loadIdentity, type BotIdentity } from "./identity.ts";
import { PERMISSIONS_BEFORE_CATALOGUE } from "./permissions.ts";
import type {
  Attachment,
  Channel,
  ServerRefusal,
  Member,
  Message,
  Permission,
  SearchHit,
  ServerInfo,
  ThreadSummary,
} from "./types.ts";

export interface GrytBotOptions {
  /** `chat.example.com`, or `localhost:5001`. Scheme optional. */
  host: string;
  /** What the member list will call it. */
  nickname?: string;
  /** Where the key lives. The file *is* the bot — see identity.ts. */
  identityPath?: string;
  /** An already-loaded identity, if you keep the key somewhere of your own. */
  identity?: BotIdentity;
  /**
   * Sent once, the first time it turns up, and shown to whoever approves it. Fixed from then
   * on: a later run declaring more gets the answer to the question the first one asked.
   */
  wants?: string[];
  /** One line, shown beside the ask. Say what the bot is for. */
  description?: string;
  /**
   * A token from a registration an operator set up in advance: no approval to wait for.
   * Single-use — the first bot to present it becomes that registration.
   */
  botToken?: string;
  /** The command prefix. Set to "" to turn the router off entirely. */
  prefix?: string;
  /** Whether to answer `help` with a listing. On by default. */
  helpCommand?: boolean;
  /** Force http/https rather than guessing from the host. */
  secure?: boolean;
  /** The host the server's join request has to name, if a proxy in between makes it name another than `host`. */
  expectedHost?: string;
}

export interface GrytBotEvents {
  ready: [ServerInfo];
  message: [Message];
  members: [Member[]];
  channels: [Channel[]];
  /** Something the server refused. Always worth logging; often a permission. */
  error: [Error];
  /** Turned away pending approval. Not an error — see the note in `wire`. */
  waiting: [string];
  disconnected: [string];
}

const DEFAULT_PREFIX = "!";
const DEFAULT_IDENTITY_PATH = "./gryt-bot-identity.json";

const REQUEST_TIMEOUT_MS = 10_000;

/** Refresh a little before the 15-minute access token actually expires. */
const TOKEN_REFRESH_MS = 10 * 60 * 1000;
const WAITING_REJOIN_MS = 15_000;
/** How long to wait for `server:identity` before treating the server as one that offers no proof. */
const IDENTITY_TIMEOUT_MS = 5000;

function httpBase(host: string, secure?: boolean): string {
  if (/^https?:\/\//.test(host)) return host.replace(/\/+$/, "");
  const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(host);
  const scheme = secure ?? !isLocal ? "https" : "http";
  return `${scheme}://${host.replace(/\/+$/, "")}`;
}

function toThread(raw: unknown): ThreadSummary | null {
  const t = raw as {
    thread_id?: string;
    conversation_id?: string;
    root_message_id?: string;
    title?: string | null;
    reply_count?: number;
    status?: string;
    last_message_at?: string;
  };
  if (!t?.thread_id || !t.root_message_id) return null;
  return {
    threadId: t.thread_id,
    conversationId: t.conversation_id ?? "",
    rootMessageId: t.root_message_id,
    title: t.title ?? null,
    replyCount: t.reply_count ?? 0,
    status: t.status ?? "open",
    lastMessageAt: toDate(t.last_message_at),
  };
}

function toDate(value: unknown): Date {
  const d = value instanceof Date ? value : new Date(String(value ?? ""));
  return Number.isFinite(d.getTime()) ? d : new Date(0);
}

/**
 * A bot on one Gryt server. It joins like any other client and is a member like any other:
 * no bot account type and no bypass, so what it may do is what its role says.
 */
export class GrytBot extends EventEmitter<GrytBotEvents> {
  readonly host: string;

  private readonly options: GrytBotOptions;
  private readonly commands = new Map<string, RegisteredCommand>();

  private identity: BotIdentity | null = null;
  private connection: Socket | null = null;
  private accessToken: string | null = null;
  private refreshToken: string | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  private rejoinTimer: NodeJS.Timeout | null = null;
  private identifyTimer: NodeJS.Timeout | null = null;
  private identifyNonce: string | null = null;
  private provedKey: string | undefined;

  private info: ServerInfo | null = null;
  private permissionSet = new Set<Permission>();
  private serverKnows = new Set<Permission>(PERMISSIONS_BEFORE_CATALOGUE);
  private serverUserId: string | null = null;
  private stopped = false;
  private memberList: Member[] = [];
  private channelList: Channel[] = [];
  private announcedWait = false;

  constructor(options: GrytBotOptions) {
    super();
    this.options = options;
    this.host = options.host;

    if (options.helpCommand !== false) {
      this.command(
        "help",
        async (ctx) => {
          ctx.reply(buildHelpText([...this.commands.values()], this.prefix, (p) => this.can(p)));
        },
        { description: "What I can do here", requires: ["send_messages"] },
      );
    }
  }

  get prefix(): string {
    return this.options.prefix ?? DEFAULT_PREFIX;
  }

  /** The raw socket, for anything this SDK does not wrap. Null until started. */
  get socket(): Socket | null {
    return this.connection;
  }

  /** What the server says this bot may do here. Empty until `ready`. */
  get permissions(): Permission[] {
    return [...this.permissionSet];
  }

  /** The last member list the server sent. Empty until it has. */
  get members(): Member[] {
    return this.memberList;
  }

  /** The channels this bot can see. Empty until `ready`. */
  get channels(): Channel[] {
    return this.channelList;
  }

  /** The server's own view of this bot. Null until `ready`. */
  get serverInfo(): ServerInfo | null {
    return this.info;
  }

  /**
   * False before `ready`. True for a permission the server's catalogue does not have — that
   * is a server older than the permission, not a refusal.
   */
  can(permission: Permission): boolean {
    if (this.info === null) return false;
    return this.permissionSet.has(permission) || !this.serverKnows.has(permission);
  }

  /** Register a command. Later registrations of the same name replace earlier. */
  command(
    name: string,
    handler: (ctx: CommandContext) => void | Promise<void>,
    options: CommandOptions = {},
  ): this {
    this.commands.set(name.toLowerCase(), { name: name.toLowerCase(), handler, ...options });
    return this;
  }

  // ── Lifecycle ─────────────────────────────────────────────────────

  /**
   * Connect, join, and resolve once the server has said who this bot is. On a first run it
   * does not resolve: the bot is waiting at the door. Listen for `waiting`, then `ready`.
   */
  async start(): Promise<ServerInfo> {
    this.identity =
      this.options.identity ??
      (await loadIdentity(this.options.identityPath ?? DEFAULT_IDENTITY_PATH));

    const socket = io(httpBase(this.host, this.options.secure), {
      transports: ["websocket"],
      // Reconnection is the socket's job. Rejoining after one is this class's,
      // and it happens on `connect` rather than being scheduled separately.
      reconnection: true,
      reconnectionDelay: 1_000,
      reconnectionDelayMax: 30_000,
    });
    this.connection = socket;

    this.wire(socket);

    return new Promise<ServerInfo>((resolve, reject) => {
      const onReady = (info: ServerInfo) => {
        cleanup();
        resolve(info);
      };
      const onFail = (err: Error) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        this.off("ready", onReady);
        this.off("error", onFail);
      };
      this.once("ready", onReady);
      this.once("error", onFail);
    });
  }

  /** Leave, and stop reconnecting. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    if (this.rejoinTimer) clearTimeout(this.rejoinTimer);
    this.rejoinTimer = null;
    this.connection?.disconnect();
    this.connection = null;
  }

  // ── Actions ───────────────────────────────────────────────────────

  /**
   * Post in a channel. Throws before sending if the bot lacks `send_messages`, naming the
   * permission, so the stack trace points at the call rather than a socket handler.
   */
  async send(
    conversationId: string,
    text: string,
    opts: { replyTo?: string; threadId?: string } = {},
  ): Promise<Message> {
    this.require("send_messages");
    const nonce = randomUUID();
    return this.request(
      () =>
        this.emitAuthed("chat:send", {
          conversationId,
          text,
          nonce,
          ...(opts.replyTo ? { replyToMessageId: opts.replyTo } : {}),
          ...(opts.threadId ? { threadId: opts.threadId } : {}),
        }),
      "chat:new",
      (raw: { nonce?: string }) => (raw?.nonce === nonce ? this.toMessage(raw) : undefined),
      ["chat:error", "thread:error"],
    );
  }

  async react(conversationId: string, messageId: string, reactionSrc: string): Promise<void> {
    this.require("add_reactions");
    this.emitAuthed("chat:react", { conversationId, messageId, reactionSrc });
  }

  /**
   * Delete a message. Its own is `delete_own_messages`; anybody else's is `manage_messages`,
   * and the caller says which, because the bot may not know who sent it.
   */
  async delete(
    conversationId: string,
    messageId: string,
    opts: { own?: boolean } = {},
  ): Promise<void> {
    this.require(opts.own ? "delete_own_messages" : "manage_messages");
    this.emitAuthed("chat:delete", { conversationId, messageId });
  }

  /** A page of a channel, oldest first. `before` is a message's ISO timestamp, and `beforeMessageId` its id. */
  async history(
    conversationId: string,
    opts: { limit?: number; before?: string; beforeMessageId?: string } = {},
  ): Promise<{ messages: Message[]; threads: ThreadSummary[]; hasMore: boolean }> {
    this.require("read_messages");
    return this.request(
      () => this.connection?.emit("chat:fetch", { conversationId, limit: opts.limit ?? 50, before: opts.before, beforeMessageId: opts.beforeMessageId }),
      "chat:history",
      (raw: { conversation_id?: string; before?: string; items?: unknown[]; threads?: unknown[]; hasMore?: boolean }) => {
        if (raw?.conversation_id !== conversationId || raw.before !== opts.before) return undefined;
        return {
          messages: this.toMessages(raw.items),
          threads: (raw.threads ?? []).map(toThread).filter((t): t is ThreadSummary => t !== null),
          hasMore: raw.hasMore === true,
        };
      },
      ["chat:error"],
    );
  }

  /** A thread's root and replies, oldest first. */
  async thread(
    conversationId: string,
    threadId: string,
    opts: { limit?: number; before?: string; beforeMessageId?: string } = {},
  ): Promise<{ thread: ThreadSummary | null; root: Message | null; replies: Message[]; hasMore: boolean }> {
    this.require("read_messages");
    return this.request(
      () => this.connection?.emit("thread:fetch", { conversationId, threadId, limit: opts.limit ?? 50, before: opts.before, beforeMessageId: opts.beforeMessageId }),
      "thread:history",
      (raw: { thread?: unknown; root?: unknown; items?: unknown[]; hasMore?: boolean; before?: string }) => {
        const thread = toThread(raw?.thread);
        if (thread?.threadId !== threadId || raw.before !== opts.before) return undefined;
        return {
          thread,
          root: raw.root ? this.toMessage(raw.root) : null,
          replies: this.toMessages(raw.items),
          hasMore: raw.hasMore === true,
        };
      },
      ["thread:error"],
    );
  }

  /** Text channels this bot can read. Something has to narrow it, or the server returns nothing. */
  async search(opts: {
    query?: string;
    conversationId?: string;
    senderServerUserId?: string;
    before?: string;
    after?: string;
    limit?: number;
  }): Promise<{ hits: SearchHit[]; total: number }> {
    this.require("read_messages");
    const requestId = randomUUID();
    return this.request(
      () =>
        this.connection?.emit("chat:search", {
          requestId,
          query: opts.query,
          conversationId: opts.conversationId,
          senderServerId: opts.senderServerUserId,
          before: opts.before,
          after: opts.after,
          limit: opts.limit,
        }),
      "chat:search:results",
      (raw: { requestId?: string; items?: Record<string, unknown>[]; total?: number; error?: string }) => {
        if (raw?.requestId !== requestId) return undefined;
        if (raw.error) throw new Error(`Search refused: ${raw.error}`);
        return {
          hits: (raw.items ?? []).map((h) => ({
            conversationId: String(h.conversation_id),
            messageId: String(h.message_id),
            threadId: (h.thread_id as string | null) ?? null,
            senderServerUserId: String(h.sender_server_id),
            senderNickname: (h.sender_display_name as string | null) ?? null,
            createdAt: toDate(h.created_at),
            snippet: String(h.snippet ?? ""),
          })),
          total: raw.total ?? 0,
        };
      },
    );
  }

  /** Start a thread on a message. Starting one that exists returns that one. */
  async startThread(conversationId: string, rootMessageId: string, title?: string): Promise<ThreadSummary> {
    this.require("send_messages");
    return this.request(
      () => this.emitAuthed("thread:create", { conversationId, rootMessageId, title }),
      "thread:created",
      (raw: unknown) => {
        const t = toThread(raw);
        return t?.rootMessageId === rootMessageId ? t : undefined;
      },
      ["thread:error"],
    );
  }

  /** Voice rooms, latency and SFU numbers. Needs `view_diagnostics`, which owners hold. */
  async diagnostics(): Promise<Record<string, unknown>> {
    this.require("view_diagnostics");
    return this.request(
      () => this.emitAuthed("server:diagnostics", {}),
      "server:diagnostics",
      (raw: Record<string, unknown>) => raw,
      ["server:error"],
    );
  }

  /** Shows "typing…" in a channel, or in a thread's composer, for about 8 seconds. Call again to keep it up. */
  typing(conversationId: string, threadId?: string): void {
    this.require("send_messages");
    this.connection?.emit("chat:typing", { conversationId, threadId: threadId ?? null });
  }

  /** Takes "typing…" down now rather than when the server's 8 seconds run out. */
  stopTyping(conversationId: string, threadId?: string): void {
    this.connection?.emit("chat:stop_typing", { conversationId, threadId: threadId ?? null });
  }

  /** The line under the bot's name in the member list. Null clears it. */
  setActivity(text: string | null): void {
    if (text !== null) this.require("set_activity");
    this.connection?.emit("presence:activity", { activity: text ?? "" });
  }

  /** Upload a picture as this bot's avatar, the way a person sets theirs. Resolves with its file id. */
  async setAvatar(image: Uint8Array, filename: string, mime: string): Promise<string> {
    this.require("upload_avatar_image");
    if (!this.accessToken) throw new Error(`Not joined to ${this.host} yet — await bot.start() first.`);
    const form = new FormData();
    form.append("file", new Blob([image], { type: mime }), filename);
    const res = await fetch(`${httpBase(this.host, this.options.secure)}/api/uploads/avatar`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.accessToken}` },
      body: form,
    });
    const body = (await res.json().catch(() => ({}))) as { avatarFileId?: string; message?: string; error?: string };
    if (!res.ok || !body.avatarFileId) {
      throw new Error(body.message ?? body.error ?? `${this.host} refused the avatar (${res.status}).`);
    }
    return body.avatarFileId;
  }

  /** Ask for the last N messages in a channel. Answered on the `message` event. */
  async fetch(conversationId: string, limit = 50): Promise<void> {
    this.require("read_messages");
    this.connection?.emit("chat:fetch", { conversationId, limit });
  }

  // ── Internals ─────────────────────────────────────────────────────

  private require(permission: Permission): void {
    if (this.permissionSet.has(permission)) return;
    throw new Error(
      `This bot does not have "${permission}" on ${this.host}. ` +
        `Give its role that permission in the server's role editor. ` +
        `It currently holds: ${this.permissions.join(", ") || "nothing"}.`,
    );
  }

  /**
   * Emit, then resolve with the first `reply` that `pick` turns into a value. Any of `errors`
   * rejects it: the server mostly does not say which call a refusal answers.
   */
  private request<T, R = never>(
    emit: () => void,
    reply: string,
    pick: (raw: R) => T | undefined | null,
    errors: string[] = [],
  ): Promise<T> {
    const socket = this.connection;
    if (!socket) return Promise.reject(new Error(`Not joined to ${this.host} yet — await bot.start() first.`));
    return new Promise<T>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        socket.off(reply, onReply);
        for (const e of errors) socket.off(e, onError);
      };
      const onReply = (raw: R) => {
        try {
          const value = pick(raw);
          if (value === undefined || value === null) return;
          done();
          resolve(value);
        } catch (err) {
          done();
          reject(err);
        }
      };
      const onError = (payload: ServerRefusal | string) => {
        done();
        reject(this.toError(payload));
      };
      const timer = setTimeout(() => {
        done();
        reject(new Error(`${this.host} did not answer ${reply} within ${REQUEST_TIMEOUT_MS / 1000}s.`));
      }, REQUEST_TIMEOUT_MS);
      socket.on(reply, onReply);
      for (const e of errors) socket.on(e, onError);
      try {
        emit();
      } catch (err) {
        done();
        reject(err);
      }
    });
  }

  private emitAuthed(event: string, payload: Record<string, unknown>): void {
    if (!this.connection || !this.accessToken) {
      throw new Error(`Not joined to ${this.host} yet — await bot.start() first.`);
    }
    this.connection.emit(event, { ...payload, accessToken: this.accessToken });
  }

  private wire(socket: Socket): void {
    socket.on("connect", () => {
      this.identify(socket);
    });

    socket.on("server:identity", (res: { proof?: string } | undefined) => {
      this.settleIdentity(socket, res?.proof);
    });

    socket.on("disconnect", (reason: string) => {
      this.identifyNonce = null;
      this.provedKey = undefined;
      if (this.identifyTimer) clearTimeout(this.identifyTimer);
      this.identifyTimer = null;
      // The reconnect joins on its own; a pending knock would make it two.
      if (this.rejoinTimer) clearTimeout(this.rejoinTimer);
      this.rejoinTimer = null;
      this.accessToken = null;
      this.emit("disconnected", reason);
    });

    socket.on("server:challenge", (challenge: { nonce: string; serverHost: string; serverKey?: string; identityTiers?: string[] }) => {
      void this.answerChallenge(socket, challenge);
    });

    socket.on("server:joined", (payload: { accessToken: string; refreshToken: string }) => {
      if (this.rejoinTimer) clearTimeout(this.rejoinTimer);
      this.rejoinTimer = null;
      this.accessToken = payload.accessToken;
      this.refreshToken = payload.refreshToken;
      this.rememberSelf(payload.accessToken);
      this.scheduleRefresh();
    });

    socket.on("token:refreshed", (payload: { accessToken: string }) => {
      this.accessToken = payload.accessToken;
      this.scheduleRefresh();
    });

    socket.on("server:details", (details: unknown) => {
      this.absorbDetails(details);
    });

    socket.on("members:list", (members: unknown) => {
      if (!Array.isArray(members)) return;
      this.memberList = members as Member[];
      this.emit("members", this.memberList);
    });

    socket.on("chat:new", (raw: unknown) => {
      const message = this.toMessage(raw);
      if (!message) return;
      // A bot answering its own messages is the first thing anybody writes by
      // accident, and it loops.
      if (message.isOwn) return;
      this.emit("message", message);
      void this.runCommands(message);
    });

    socket.on("server:error", (payload: ServerRefusal | string) => {
      const code = typeof payload === "string" ? "" : payload?.error ?? payload?.code;

      // Waiting to be let in is the ordinary first run, not a failure. The server does not
      // tell a waiting socket about the approval, so knock again every few seconds.
      if (code === "bot_not_approved") {
        if (this.rejoinTimer) clearTimeout(this.rejoinTimer);
        this.rejoinTimer = setTimeout(() => void this.join(socket), WAITING_REJOIN_MS);
        if (!this.announcedWait) {
          this.announcedWait = true;
          this.emit(
            "waiting",
            (typeof payload === "string" ? payload : payload.message) ??
              "Waiting to be approved by a server admin.",
          );
        }
        return;
      }

      this.emit("error", this.toError(payload));
    });

    socket.on("chat:error", (payload: ServerRefusal | string) => {
      this.emit("error", this.toError(payload));
    });
  }

  private toError(payload: ServerRefusal | string): Error {
    if (typeof payload === "string") return new Error(payload);
    const code = payload?.error ?? payload?.code;
    const err = new Error(payload?.message || code || "Server refused");
    (err as Error & { code?: string }).code = code;
    return err;
  }

  private identify(socket: Socket): void {
    this.provedKey = undefined;
    this.identifyNonce = base64url.encode(randomBytes(32));
    socket.emit("server:identify", { clientNonce: this.identifyNonce });
    if (this.identifyTimer) clearTimeout(this.identifyTimer);
    this.identifyTimer = setTimeout(() => this.settleIdentity(socket, undefined), IDENTITY_TIMEOUT_MS);
  }

  private settleIdentity(socket: Socket, proof: string | undefined): void {
    const nonce = this.identifyNonce;
    if (nonce === null) return;
    this.identifyNonce = null;
    if (this.identifyTimer) clearTimeout(this.identifyTimer);
    this.identifyTimer = null;
    // The bot keeps no pins, so this only checks the proof and names the key this connection proved.
    const decision = evaluateServerProof({ proof, sentNonce: nonce, pinned: null });
    if (decision.action === "block") {
      return this.refuse(new Error(`${this.host} did not prove its identity: ${decision.failure.detail}`));
    }
    this.provedKey = decision.action === "unauthenticated" ? undefined : decision.keyId;
    void this.join(socket);
  }

  private refuse(err: unknown): void {
    this.emit("error", err instanceof Error ? err : new Error(String(err)));
    void this.stop();
  }

  private async join(socket: Socket): Promise<void> {
    if (this.stopped) return;
    socket.emit("server:join", {
      nickname: this.options.nickname ?? "Bot",
      bot: {
        permissions: this.options.wants ?? [],
        description: this.options.description,
        claimToken: this.options.botToken,
      },
    });
  }

  private async answerChallenge(
    socket: Socket,
    challenge: { nonce: string; serverHost: string; serverKey?: string; identityTiers?: string[] },
  ): Promise<void> {
    const identity = this.identity;
    if (!identity) return;

    const expected = new URL(httpBase(this.options.expectedHost || this.host, this.options.secure)).host;
    if (!challengeHostMatches(expected, challenge.serverHost)) {
      return this.refuse(new Error(`The join request names "${challenge.serverHost}", not ${expected}. Not signing in.`));
    }
    const bound = bindChallengeToServer(challenge.serverKey, this.provedKey);
    if ("refuse" in bound) return this.refuse(new Error(bound.refuse));
    const serverKey = bound.claims.server_key;

    // No tier check: bots are admitted by an operator answering them, not by the server's
    // setting for anonymous people, which is why they have their own tier.

    try {
      const [certificate, assertion] = await Promise.all([
        identity.certificate(),
        identity.assertion(challenge.serverHost, challenge.nonce, serverKey),
      ]);
      socket.emit("server:verify", { certificate, assertion });
    } catch (err) {
      this.emit("error", err instanceof Error ? err : new Error(String(err)));
    }
  }

  private scheduleRefresh(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    if (this.stopped || !this.refreshToken) return;

    this.refreshTimer = setTimeout(() => {
      this.connection?.emit("token:refresh", { refreshToken: this.refreshToken });
    }, TOKEN_REFRESH_MS);
    // A pending refresh should not be the reason a process cannot exit.
    this.refreshTimer.unref?.();
  }

  private absorbDetails(details: unknown): void {
    const d = details as {
      server_info?: {
        server_id?: string;
        name?: string;
        description?: string;
        permissions?: string[];
        permission_catalogue?: string[];
        role?: string;
      };
      channels?: Channel[];
      error?: string;
    };
    if (!d?.server_info) return;

    const wasReady = this.info !== null;

    this.permissionSet = new Set(d.server_info.permissions ?? []);
    this.serverKnows = new Set(
      d.server_info.permission_catalogue ?? PERMISSIONS_BEFORE_CATALOGUE,
    );
    this.info = {
      serverId: d.server_info.server_id ?? "",
      name: d.server_info.name ?? this.host,
      description: d.server_info.description ?? "",
      permissions: [...this.permissionSet],
      role: d.server_info.role ?? "",
    };

    if (Array.isArray(d.channels)) {
      this.channelList = d.channels;
      this.emit("channels", d.channels);
    }

    // `server:details` is re-sent whenever anybody's role changes, so this is also how a bot
    // learns it has been promoted mid-run. Only the first one is `ready`.
    if (!wasReady) this.emit("ready", this.info);
  }

  private toMessage(raw: unknown): Message | null {
    const m = raw as {
      conversation_id?: string;
      message_id?: string;
      sender_server_id?: string;
      sender_nickname?: string | null;
      text?: string | null;
      created_at?: string;
      edited_at?: string | null;
      reply_to_message_id?: string | null;
      thread_id?: string | null;
      enriched_attachments?: Attachment[];
    };
    if (!m?.conversation_id || !m?.message_id) return null;

    const sender = m.sender_server_id ?? "";
    return {
      conversationId: m.conversation_id,
      messageId: m.message_id,
      senderServerUserId: sender,
      senderNickname: m.sender_nickname ?? null,
      text: m.text ?? null,
      attachments: m.enriched_attachments ?? [],
      createdAt: toDate(m.created_at),
      editedAt: m.edited_at ? toDate(m.edited_at) : null,
      replyToMessageId: m.reply_to_message_id ?? null,
      threadId: m.thread_id ?? null,
      isSystem: sender === "system",
      isOwn: sender !== "" && sender === this.serverUserId,
    };
  }

  private toMessages(items: unknown[] | undefined): Message[] {
    return (items ?? []).map((m) => this.toMessage(m)).filter((m): m is Message => m !== null);
  }

  private async runCommands(message: Message): Promise<void> {
    if (!this.prefix || !message.text || message.isSystem) return;

    const parsed = parseCommand(message.text, this.prefix);
    if (!parsed) return;

    const command = this.commands.get(parsed.name);
    if (!command) return;

    // Skipped rather than attempted. A command that needs `send_messages` where the bot may
    // not post would otherwise run, fail at the socket, and look like nothing happened.
    const missing = (command.requires ?? []).filter((p) => !this.can(p));
    if (missing.length > 0) {
      this.emit(
        "error",
        new Error(
          `Skipped "${parsed.name}": this bot is missing ${missing.join(", ")} on ${this.host}.`,
        ),
      );
      return;
    }

    const ctx: CommandContext = {
      message,
      rest: parsed.rest,
      args: splitArgs(parsed.rest),
      reply: async (text: string) => {
        await this.send(message.conversationId, text);
      },
      react: (emoji: string) => this.react(message.conversationId, message.messageId, emoji),
    };

    try {
      await command.handler(ctx);
    } catch (err) {
      // A throwing handler must not take the bot down. It is somebody else's
      // code and it is running on every message that matches.
      this.emit("error", err instanceof Error ? err : new Error(String(err)));
    }
  }

  /**
   * Read this bot's own id out of the token it was just handed. Not verified and it does not
   * need to be: nothing is authorised on it, and the id is not in `server:joined`.
   */
  private rememberSelf(accessToken: string): void {
    try {
      const claims = decodeJwt(accessToken) as { serverUserId?: string };
      if (claims.serverUserId) this.serverUserId = claims.serverUserId;
    } catch {
      // Leaves `isOwn` false, so the bot may answer itself. Better than
      // refusing to start over a field only used for that.
    }
  }
}
