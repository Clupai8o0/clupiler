# Any agent, any provider (spec, 30 Dec 2026)

**Goal:** before the public release, a person can use whatever agent, model or provider they already have, without
waiting for us to add it.

Two words used below:

- **Provider**: who serves the model (Anthropic, OpenRouter, Groq, Ollama on your own computer).
- **Agent**: the program that does the work with the model (Claude Code, Codex, Goose, Gemini CLI).

## Where we are

| | Today | Reach |
|---|---|---|
| Agents | 11, each written by hand. Adding one touches 60 to 80 files. | 46 in the public ACP registry (ACP: a shared language agents speak) |
| Providers | Only what the user already set up in OpenCode's own terminal command. No page for it in the app. | 330 providers, about 10,900 models in models.dev, the list OpenCode uses |

## The idea: two open doors

1. **Any provider, through OpenCode.** OpenCode already speaks to these providers. We add the page: search, paste a
   key, sign in, or type your own address.
2. **Any agent, through ACP.** One shared adapter for every agent that speaks it. An agent becomes a row of data, not
   new code.

The hand-built agents stay as they are. They do more (plan usage, continue at a limit), and nothing about them changes.

## Tried on 30 Dec 2026

- One small ACP client opened Cursor, Grok, OpenCode and Antigravity, and read their models. Kimi Code answered and
  asked for a sign-in, which is what a signed-out agent should do. No prompts were sent.
- OpenCode 1.19.6, in throwaway folders: a made-up endpoint answered a prompt with no config file of the user touched;
  a key added over its local API connected Groq; removing the key was accepted.
- Not tried: OpenCode 2, a real key, a real local model, a made-up endpoint whose key sits in OpenCode's store, a full
  chat through the shared ACP client.
- Codex checked this page against the code. Its points are in the phases and rules below.

## What a user gets, honestly

| | Hand-built agents | Any other agent |
|---|---|---|
| Chat, tools, approvals, stop | Yes | Yes |
| Code rewind (our own snapshots) | Yes | Yes |
| Model and effort menu, resume, images, context meter | Yes | When the agent reports it |
| Message during a turn | Joins the turn where supported | Waits in the queue |
| Plan usage bars, continue at a limit | Yes, where reported | No: "This agent doesn't report usage" |

## Phases, in order

### 1. Any provider (first: most reach, least risk)

- First piece, a gap that exists today: the engine checks the client wall only for chats that agents run or start. A
  chat a person starts there is not checked (`host/orchestration.ts`, `client = (orchestrate || lead) && …`). Check every chat.

- Settings, Providers: search, connected ones on top, paste a key, browser sign-in, disconnect.
- "Your own endpoint": name, address, key, models (read from the address, or typed).
- Ollama and LM Studio found on this computer when the page opens.
- The model menu shows connected providers only, grouped by provider.

Done when:

- [x] Key pasted, model picked and a reply received, with no terminal
- [x] Key removed: its models leave the menu
- [x] A made-up endpoint and a real Ollama model each finish a turn that edits a file
- [x] The key is in no log, crash report, sync file or phone message of ours. Today's masking knows only the engine's own
      secrets, so keys added through OpenCode need it too
- [x] In a client project, the engine refuses OpenCode for a chat a person starts
- [x] All of it on OpenCode 1 and OpenCode 2

### 2. Open the agent list (no visible change)

- Agent ids stop being a fixed list in the window, engine, Mac shell and phones.
- First piece: a saved chat with an unknown agent opens as a Cursor chat today (`asHarness` in `sessionStore.ts`). Keep
  the real name instead.

Done when:

- [x] A fake agent no code names runs a chat in the window and in the engine, and shows on both phones
- [x] An older desktop, phone or engine keeps working and leaves the new agent out. Today a desktop refuses a whole engine
      that lists one unknown agent, so new agents go in a separate field
- [x] Saved chats of the 11 agents open unchanged

### 3. Any agent

- Settings, More agents: found on this computer, the registry list, and "Add your own command".
- One shared ACP adapter.

Done when:

- [x] One test set passes against fake agents with parts missing: no models, no modes, no resume, signed out,
      text request ids (today's client turns them into a broken number), a crash mid-turn
- [x] Three real agents we never coded for finish a chat with an approval, a stop and a resume
- [x] An agent whose protocol version we don't know gets a plain message, not a hang
- [x] After Remove or Change, the next message never reaches the old command, in the window and in the engine
- [x] A built-in agent can hand work to an added one, and gets the result back

### 4. Release pass

- Pi, omp, fx, Hermes and Devin show when installed. They were off by default.
- The owner's own settings leave the defaults: Cursor was held back at 50% for everyone (`routingPolicy.ts`). Now no plan is
  held back until a person asks for it, in Models and roles.
- Setup guide and `docs/providers.md` cover both doors.

**After the release:** Claude Code and Codex pointed at a company gateway, Bedrock or Vertex, as an account type. Until
then those models are reachable through OpenCode. Anthropic supports Claude Code through a gateway for Claude models only.

## Rules for the builder

- **Client wall:** new agents and providers are never allowed in client projects. The wall stays an allowlist
  (`CLIENT_HARNESSES`), so an unknown id is refused by default, in the window and in the engine. Antigravity joined
  Claude Code and Codex on it on 30 Dec 2026, by the owner's choice.
- **Running programs:** the Mac shell and the engine each keep a list of approved commands and check every launch
  against it. The engine has no such check today. Only a person can add one, in Settings, after seeing the exact
  command. Agents using the app's CLI cannot. Approved commands never sync: each computer asks again.
- **Installing:** exact version only. Downloads are checked against the registry's checksum, and one without a checksum
  is not installed. npm and Python packages are fixed to one version and fetched by npx or uvx, which do their own
  checks. Nothing updates by itself.
- **Keys:** every provider key, "your own endpoint" included, goes to OpenCode's own store through its local API. We keep
  no copy. Only the endpoint's name, address and models are ours.
- **What a new agent can see:** it starts with a short list of safe environment variables. Today the engine passes most
  of its own, plus all configured secrets, to every agent it starts.
- **Local network:** only fixed local addresses are looked up, and only while the page is open. A plain `http` address
  that isn't on this computer or private network shows a warning before a key is sent.
- **Ids:** `HarnessId` becomes the built-in names or `acp-<slug>`. A dash, not a colon: model ids and routes read
  `agent:model`, so a colon in the agent's name would split in the wrong place. Replace `HARNESSES.includes` with one `isKnownHarness`,
  and the 27 `Record<HarnessId, …>` tables with a lookup that has a fallback. An uninstalled agent's chats still open,
  read-only.
- **Never guess a feature.** Show a control only when the agent reports it at start-up.

## Main risks

- **OpenCode 2 runs one shared background service.** Settings passed at launch don't reach it, so "your own endpoint"
  probably needs an entry in the user's OpenCode config, in a different format. Test this first in phase 1.
- **Agents vary.** Two agents can speak ACP and still behave differently, so the list marks which ones we have tested.
- **A long model list is slow and hard to scan.** Keep the menu to connected providers; measure it with 1,000 models.
