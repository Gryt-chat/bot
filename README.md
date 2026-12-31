<div align="center">
  <img src="https://raw.githubusercontent.com/Gryt-chat/client/main/public/logo.svg" width="80" alt="Gryt logo" />
  <h1>@gryt/bot</h1>
  <p>Write bots for <a href="https://github.com/Gryt-chat/gryt">Gryt</a> in TypeScript.<br />Identity, the join handshake, a typed event stream and a command router.</p>
  <p>
    <a href="https://github.com/Gryt-chat/bot/releases/latest"><img src="https://img.shields.io/github/v/release/Gryt-chat/bot?style=flat-square&label=release&color=968FF8&cacheSeconds=3600" alt="GitHub Release" /></a>
    <a href="https://www.npmjs.com/package/@gryt/bot"><img src="https://img.shields.io/npm/v/@gryt/bot?style=flat-square&label=npm&color=968FF8&cacheSeconds=3600" alt="npm" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-PolyForm%20Noncommercial-968FF8?style=flat-square" alt="License: PolyForm Noncommercial 1.0.0" /></a>
    <a href="https://docs.gryt.chat"><img src="https://img.shields.io/badge/docs-docs.gryt.chat-968FF8?style=flat-square" alt="Docs" /></a>
  </p>
</div>

<br />

```sh
npm install @gryt/bot
```

```ts
import { GrytBot } from "@gryt/bot";

const bot = new GrytBot({
  host: "chat.example.com",
  nickname: "Helper",
  wants: ["read_messages", "send_messages"],
  description: "Answers questions in #support",
});

bot.command("ping", async (ctx) => ctx.reply("pong"), {
  description: "Check I am alive",
  requires: ["send_messages"],
});

void bot.start();
```

There's a bot you can copy and run in
[`examples/support-bot`](examples/support-bot), with a Dockerfile and a compose
file, and the full guide is at
[docs.gryt.chat/docs/bot](https://docs.gryt.chat/docs/bot).

## A bot is a member, and can't pretend to be a person

A bot joins the way any other client does — a key it holds, a self-signed
certificate, and a challenge-response over P-256. There's no bot account type,
no bot token and no bot bypass. What a bot may do is what an admin agreed to let
it do, enforced by the checks that apply to everybody.

What it is *not* is a person, and the server goes to some trouble about it. Bot
identities live in their own namespace with a `BOT_` prefix, so a bot can never
hold an id a person could hold. Every surface that shows a member shows a **BOT**
tag beside the name — in the member list and on every message — derived from the
identity rather than from anything the bot sends. People can't take bot-shaped
names either.

## How a bot gets in

It knocks. The bot starts knowing only the server's address, says what it is
called and what it wants to be allowed to do, and waits. An admin opens **Server
settings → Bots**, unticks anything they would rather it didn't have, and lets
it in. The approval arrives without a restart.

Nothing to configure on the server, no invite, and no restart. For a compose
file or CI, where nobody is watching the first launch, an admin can write the
registration in advance and hand over a single-use token instead.

## Asking for more is a question, not a grant

A bot that's already in can declare more than it first asked for. It keeps
working with what it has, and the new ones wait in **Server settings → Bots**
as "wants new permissions", with what it already holds shown ticked. An admin
approves some, all or none. Anything turned down isn't asked again, and a bot
can't change its own name after approval.

That's about the run that is *not* yours, after a published image has been
taken over. A tampered bot can ask for the keys to the building as often as it
likes. It keeps holding exactly what an admin agreed to until one says yes.

## What it won't do for you

The SDK reports and the bot decides, which is the same split `@gryt/voice`
draws. It raises no toasts, retries no business logic, and has no opinion about
what a message means.

Where it does step in is permissions, because that's the failure that's
otherwise invisible. `bot.can()` answers from what the server said rather than
what you hoped. `bot.send()` throws naming the permission before it emits
anything, so the stack trace points at your call rather than at a socket
handler. Commands declare what they need and are skipped rather than attempted,
so nobody types a command and watches nothing happen.

## The key file is the bot

The identity is derived from a key, so `gryt-bot-identity.json` **is** the bot.
Keep it and the bot keeps its permissions, its name and its history across
restarts. Lose it and the server sees a stranger knocking, holding nothing.

In a container that means a volume. The example's compose file has one, and says
why in the place where leaving it out would be easy.

## It signs in only where you pointed it

When it connects, the bot asks the server to prove its identity key. Its sign-in
then names that key and the host it dialled, so it's no good anywhere else. A
server that asks it to sign for another host or key gets an `error`, and the bot
stops.

The server names the host the request came in on, which is normally whatever you
put in `host`. If a proxy in between rewrites that, set `expectedHost` to the
host the server names. The examples read it from `GRYT_EXPECTED_HOST`.

## Let an AI read your server

The package also ships `gryt-mcp`, an MCP server. Add it to Claude Code or
another MCP client, and your AI can read channels, threads, search and voice
diagnostics on your servers, and post when you approve it:

```sh
claude mcp add gryt -- npx -y -p @gryt/bot gryt-mcp --server home=chat.example.com
```

It knocks like any bot. Setup and what it asks for are on
[docs.gryt.chat/docs/build/mcp](https://docs.gryt.chat/docs/build/mcp).

## Issues

Please report bugs and request features in the
[main Gryt repository](https://github.com/Gryt-chat/gryt/issues).

## Sponsors

What sponsoring pays for, the tiers, and everyone who has sponsored:
[gryt.chat/sponsors](https://gryt.chat/sponsors). To sponsor:
[GitHub Sponsors](https://github.com/sponsors/Gryt-chat).

The list itself lives in the [Gryt README](https://github.com/Gryt-chat/gryt#sponsors),
in one place rather than ten, so it cannot fall out of step across repositories.

## License

[PolyForm Noncommercial 1.0.0](LICENSE) — Part of [Gryt](https://github.com/Gryt-chat/gryt)

Free for personal and other noncommercial use. Making money with it needs a commercial licence. See [licensing](https://docs.gryt.chat/docs/about/licensing).

[`@gryt/ui`](https://github.com/Gryt-chat/ui) is the exception in this org. It's MIT, because it's generic components with nothing of Gryt in them.
