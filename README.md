<h1 align="center">Clupiler</h1>

<p align="center">
  <strong>Your coding agents, working as one team.</strong>
</p>

<p align="center">
  <a href="https://clupiler.clupai.com">clupiler.clupai.com</a>
</p>

<p align="center">
  <img width="1360" alt="The Mac app with two chats side by side. Claude has fixed a bug and waits for permission to run the tests. Codex has reviewed the same branch." src="site/desktop.webp" />
</p>

Clupiler runs Claude Code, Codex and your other coding agents side by side on your Mac. When one stops to ask you something, you answer it there or from your phone. It uses the plans you already pay for and sells no tokens.

> [!NOTE]
> Clupiler is a personal fork of [MonoCode](https://github.com/hardbeat920/monocode) by Nick. MonoCode's own work has moved on to a new version 2; this fork carries on from version 1.

## What this fork adds

| | |
| --- | --- |
| **Phone apps** | Native apps for iPhone and Android. Answer questions, start chats, read changes, commit, push, open pull requests, use a terminal and open sites running on your computer. |
| **All your computers** | One list on the phone for every machine. Add one over SSH, or rent a Hetzner server from the app. |
| **A relay you host** | A small Cloudflare Worker that passes sealed messages between your phone and your machines, and can't read them. See [relay/](relay/README.md). |
| **Messages** | One chat can message another, even in a different project. A feed shows what they said. |
| **Models and roles** | Pick who builds and who reviews. A plan that is about to reset gets used up first. |
| **Cost** | An estimate for each project at API prices, from the tokens your agents used. |
| **Checklists** | When part of a job is yours, the agent lists the steps beside the chat. |
| **Learn and games** | Work through a course, or play chess, poker or solitaire while an agent works. |

Chats in tabs and split panes, worktrees, the editor, Monos and remote sessions come from MonoCode.

## Build it

There is no download yet. The links on MonoCode's page install Nick's app, not this one.

You need Node.js 20 or newer, a stable Rust toolchain, and at least one coding agent installed and signed in ([provider setup](docs/providers.md)).

```bash
git clone https://github.com/Clupai8o0/clupiler.git
cd clupiler
npm install
npm run tauri dev
```

[docs/building.md](docs/building.md) covers packages and what each platform needs. This fork is used and tested on a Mac. Linux and Windows builds come from MonoCode and may have broken here.

The phone apps are in [`phone/`](phone). `phone/dev.sh` runs the Android app and `phone/ios/run-on-iphone.sh` builds the iPhone app. Each script lists its commands at the top.

## Guides

- [Provider setup](docs/providers.md)
- [Remote sessions](docs/remote-access.md)
- [Agent access with /operator](docs/agent-access.md)
- [Linux installation](docs/install.md)

## Credit and licence

MonoCode is by Nick and its contributors. It is open source under the [MIT licence](LICENSE), and so is this fork. [NOTICE](NOTICE) lists the other code it includes.

If something breaks in this fork, please don't report it to MonoCode. It is this fork's problem.

Claude Code, Codex, Cursor and the other names belong to their owners. Clupiler isn't affiliated with them, or with MonoCode.
