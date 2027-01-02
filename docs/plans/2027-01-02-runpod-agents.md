# Runpod: let agents do more

> **The page is gone since 2 Jan 2027.** Everything happens in a chat: see `2027-01-02-runpod-chat-only.md`.
> The money rules and the engine below still hold.

**In one line:** agents see the balance, start and stop rented GPUs, make pictures with ComfyUI, and use several GPUs at
once. The app keeps the key and the money rules. Builds on `2027-01-01-runpod.md`; where they differ, this one counts.

## What Sam decided (2 Jan 2027)

- Spending: **both** ways. A budget set up front, inside which agents rent without asking. Outside it, a Start button in
  the chat with the exact cost.
- All four parts, in order, each tested before the next.
- Images run in **ComfyUI**: Sam can open its page, agents use it through the app, and an agent can start it by itself.

## Rules that stay

Key in the app only. `stopAt` on every pod. A hard limit per run. Unknown pods never touched. Storage deleted only by
Sam's click. Client projects refused. The app picks images and allowed flags. No open port but SSH.

## New rules

1. **Budget.** One amount, set, changed and removed only by a window click. It belongs to one Runpod account: another key
   removes it. What is left = amount - used. A run that is on uses the whole part of its limit that the budget granted
   (`agentUsd`); a run that is over uses `max(0, spent - (limit - agentUsd))`, at most what was granted plus what really
   went over. A run dropped from `past` is added to `settledUsd` first.
2. **An agent may start alone** only when a budget is set, the card's limit fits in what is left, the card is not
   expired, and it starts **no new monthly cost**: temporary, or storage that is already there. Else the card waits in
   the chat for a click. All of `runpod_start`'s own checks stay (live price, balance, storage, one at a time).
3. **Checked in Rust, inside the store lock**, with the run written in the same change. Two starts at once can't both fit.
4. **More time or a higher limit** follows the same rule: the raise must fit in what is left, else it waits for a click.
5. **Any chat may turn off a run Clupiler made.** Stopping only saves money. The guide says: only your own, or when asked.
6. **Cards belong to a chat.** One card per chat and one for the page. A chat's card shows above its message box, drawn
   by the app from the app's own state, so an agent can't fake or change it. It is also on the Runpod page.
7. **The chat is told once** when its run is ready, failed or turned off before it was ready. `runpod_told` decides which
   window does it.

## Progress you can always see (built first; Sam, 2 Jan 2027)

Sam started a run from a chat and could not see how it was going: the page said only "Starting", and the chat showed nothing.

- **In the chat that started it:** a strip above the message box with the step, how far, about how long is left, the cost and the
  turn-off time. A click opens the same in a **modal** over the chat, with Stop and Add time. Minimise (or Escape) goes back to the strip.
- **Everywhere else:** the footer chip opens that modal too, not the page. Where there is no footer (Inbox, settings, a Mono in
  full view), a small pill floats bottom right. So a run that is on can be seen, opened and turned off from every screen.
- **Real progress:** one segment per step, with the time each took. Measured where there is something to measure (the
  download, loading the weights), else by the usual time and marked "about". A step over its usual time says so.
- A run that failed stays in its chat's strip until it is closed, a run that ended for an hour.

Rust (`types.rs`), all `#[serde(default)]`:

```rust
Quote += chat: Option<String>      // the session that asked; None = the page. runpod_quote gets `chat: Option<String>`
Run   += chat: Option<String>      // copied from the quote at the start
Run   += steps: Vec<StepAt>        // struct StepAt { step: Step, at: i64 }, oldest first, only when the step changes
enum Step { Storage, Downloading, WaitingGpu, Queued, Starting, Loading, Ready, Stopping }   // camelCase
Run   += loaded: Option<f64>       // 0 to 1, the weights in GPU memory, read from the model's own log while loading
Run   += warming: bool             // the weights are in, the model is warming up
```

`NoStock` counts as `WaitingGpu`. A temporary run's download happens in phase `Loading` with `progress` set: that is step
`Downloading`, and `Loading` starts when the download is over.

## Part 1 and 2 contract

Rust (`types.rs`), camelCase in TypeScript:

```rust
Run   += agent_usd: f64, budget_id: Option<String>, told: bool   // all #[serde(default)]
struct Budget { id: String, account: String, amount_usd: f64, set_at: i64, settled_usd: f64 }   // in Store: Option
struct BudgetView { amount_usd: f64, used_usd: f64, left_usd: f64, set_at: i64 }                // in Snapshot: Option
struct Ask { id: String, chat: String, made_at: i64, expires_at: i64, run_id: String, add_minutes: u32, limit_usd: f64 }
Store: quote -> quotes: Vec<Quote>;  += asks: Vec<Ask>, budget: Option<Budget>
Snapshot: quote -> quotes: Vec<Quote>;  += asks: Vec<Ask>, budget: Option<BudgetView>
struct StartAnswer { started: bool, run_id: Option<String>, why: Option<String> }   // why it waits for a click
struct ExtendAnswer { done: bool, ask_id: Option<String>, why: Option<String> }
```

An old file's `quote` is ignored (cards live 30 minutes). Old `run` and `past` must load.

| Command | Who | Does |
|---|---|---|
| `runpod_quote(setup, gpuIndex, chat?)` | window, agents | as before; replaces only the card of the same chat (or of the page) |
| `runpod_drop_quote(quoteId)` | window click | drops that card |
| `runpod_start(quoteId)` | **window click** | as before |
| `runpod_agent_start(quoteId, chat) -> StartAnswer` | agents | rule 2. The card must belong to that chat. A refusal because of budget or storage is an answer (`started: false`, `why`), not an error. Price, balance and "already on" stay errors |
| `runpod_agent_extend(runId, addMinutes, limitUsd, chat) -> ExtendAnswer` | agents | rule 4. Else an `Ask` (one per run, newest counts, 30 minutes) |
| `runpod_answer_ask(askId, yes)` | **window click** | does it or drops it |
| `runpod_set_budget(amountUsd)` | **window click** | 1 to 500 dollars and cents, new id, `settledUsd` 0. Runs of the old budget that are on keep their limit, and count as used in the new one |
| `runpod_clear_budget()` | **window click** | agents can't start alone any more; runs that are on go on |
| `runpod_balance() -> number` | window, agents (read) | asks Runpod now |
| `runpod_told(runId) -> bool` | window | true once per run, for the first window that asks |

Agent actions (all refuse unknown fields, all refused in client projects):

| Action | Input | Answer |
|---|---|---|
| `runpod.status` | | as before, plus `run` (id), `runModelName` (what to pick or call), `balanceUsd`, `coversHours` (balance / what is on now per hour, null when nothing is on), `budget` (`amountUsd`, `usedUsd`, `leftUsd` or null), `setups` (`id`, `name`, `model`, `temporary`, `limitUsd`), `storedModels`, `waiting` (this chat's card or ask, or null), `unknownPods` |
| `runpod.propose` | `setup` or `setupId`, `gpuIndex` | `card`, `balanceUsd`, `coversHours`, `fitsBudget`, `next` |
| `runpod.start` | `card` (id), or `setup` / `setupId` + `gpuIndex` | makes the card when needed, then `runpod_agent_start`. `started`, `run`, `card`, `next` |
| `runpod.extend` | `run`, `addMinutes`, `limitUsd` (optional, default: as it is) | `done`, `next` |
| `runpod.stop` | `run` | `stopping: true`. The id is required, so a stop can't hit another run by surprise |
| `runpod.bill` | `run` | Runpod's real bill beside our estimate |

## What Sam sees (part 2)

- **Chat card**, above the message box: "Start <model> for up to $4.00?", GPU and price an hour, ready in, turns off,
  warnings. Buttons: Start for up to $4.00, Not now, Open Runpod. Same for more time: "Give <model> 1 h more, up to $6.00?"
- **Runpod page:** "Let agents spend" with an amount. When set: a bar with used and left, Change and Turn off. Cards
  from chats show here too, each with the chat's name when it is open.

## Part 3: pictures

- `Setup.kind`: `text` (default) or `image`. An image setup names a model from the app's own list, one GPU with 16 GB or more, no
  flags, `contextTokens` 0. First in the list: Z-Image-Turbo. The list (`pictures.rs`) fixes version, files and workflow.
- Files: `Comfy-Org/Z-Image-Turbo` at `6fc90a3b1b653e935a0d175e260736de25b84df5` (Apache 2.0, ungated), only these three, 20.7 GB:
  `split_files/diffusion_models/z_image_turbo_bf16.safetensors` (12309866400 bytes),
  `split_files/text_encoders/qwen_3_4b.safetensors` (8044982048), `split_files/vae/ae.safetensors` (335304388).
  The downloader gets the list as `CL_FILES` (JSON) and checks the sizes as for any model.
- Image: `runpod/comfyui:4.3.0-rc.362-comfyuiv0.49.0-cuda13.0@sha256:99f447bbc7e093075b301c6a37f13140306d6edf349ebad5b58ad7f61ec86703`,
  Runpod's own signed one (4.8 GB). Our script replaces its start command: no Jupyter, file browser, manager or custom nodes.
  `/usr/bin/python3.12 /opt/comfyui-baked/main.py --listen 127.0.0.1 --port 8000 --base-directory /clupiler/comfy
  --extra-model-paths-config /clupiler/models.yaml --disable-all-custom-nodes --disable-api-nodes`, same restricted SSH tunnel.
  `models.yaml` points `diffusion_models`, `text_encoders` and `vae` at `$CL_DIR/split_files`.
- Workflow (ComfyUI's own template): UNETLoader (default dtype), CLIPLoader `lumina2`, VAELoader, ModelSamplingAuraFlow shift 3,
  CLIPTextEncode, ConditioningZeroOut as the negative, EmptySD3LatentImage, KSampler 8 steps, cfg 1, `res_multistep`, `simple`,
  denoise 1, VAEDecode, SaveImage.
- Healthy = `/system_stats` answers. In use = something in `/queue`, or another newest entry in `/history`.
- A ready setup on the page: "Z-Image-Turbo (pictures)", temporary, 1 h, off after 10 min without use, $1.50, on an RTX 4090 or near.
- **Agents:** `runpod.image {run?, prompt, width?, height?, count?, seed?, folder?, name?}` (1024x1024, one picture, folder `pictures`).
  Waits up to 25 s, then answers `{job, state}`; `runpod.image.result {job}` waits again. Done = `{files: [path]}`, PNG, inside the
  chat's own folder, never over an existing file. Rust checks the folder and talks to ComfyUI; the agent never gets the address.
  No picture GPU on: the answer says so and how to start one (`runpod.start {"setupId": ...}`), which the budget may cover.
- **Sam:** "Open ComfyUI" opens the local address in the browser. Pictures made there go away with the pod: the page says so.
  An image run never goes into the OpenCode model menu.

## Part 4: several at once

- `Store.run` becomes `runs`; every run has its own link, local port, model key, readings and limit. At most 4 on.
- One **together limit** for everything that is on ($40 to start, changed by a click): a start or a raise is refused when the
  limits of all runs add up to more.
- The same model can't be on twice. Each text model is its own entry under OpenCode.
- A text model in an OpenCode chat calls `monocode app runpod.image`, like any other agent.

## Tests

Each part: Rust tests against the fake world, window tests, then a real-app smoke against the fake Runpod. No real pod and no
money until Sam has approved the exact cost in chat, or has set a budget on the page himself.
