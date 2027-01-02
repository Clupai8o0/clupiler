# Agent access with /operator

## Enable access

Ordinary desktop project chats have app access by default when the project's Operator switch is on. Sandboxed Codex chats need a message starting with `/operator` to enable access in that thread. For example, try `/operator set up a daily review of this project at 9 am`. The agent can use `monocode app --help` during its turn for the exact commands and JSON fields.

## CLI actions

Sessions started by an ordinary Operator remain visible in project history.
Monos use the same project actions, with their **Show started sessions** setting
controlling whether their launches appear in the user's history. This is
independent of navigation: `reveal` defaults to `false`, so a background launch
can stay visible in history without switching the user's current conversation.

- `models.list` shows providers, accounts, models, settings and permission modes. `routing.settings` holds the global usage rules. `routing.notes` lists each plan to use first or keep in reserve.
  - Each account reports `signIn` as `in`, `out` or `unknown`, plus `signInEndsAt` in Unix milliseconds when known.
  - `health` lists sign-in and setup issues, including muted ones (`muted: true`). Severity 2 blocks work and severity 1 is a warning.
    A missing `health` means "not checked yet" (a window that just opened, an old snapshot); an empty list means "checked, nothing wrong".
  - Each harness reports `routing.state` as `burn` (use first), `reserve` (skip), `normal` or `unknown`. When available, `left` is the percent remaining, `resetsAt` is Unix time in milliseconds, `pace` scales the model weight and `note` explains the decision.
  - Accounts can report `resetsAt` and `burn`. To use the role lists, call `sessions.start` with `role` set to `frontend`, `backend` or `tests` and omit `harness` and `model`. The reply's `note` explains skips and changes in priority.
- `learn.status` lists the local date, scheduled steps for today, courses, progress, cards due and this week's steps. All three Learn actions are unavailable in client projects.
- `learn.pack.read` takes `{"pack":"slug"}` and returns days, steps, links and progress. Add `"cards":true` for full cards.
- `learn.roadmap.save` takes `{"pack":{"slug":"demo","title":"Demo","units":[]}}`. It merges units, steps and cards by ID. Supply the full list of links to replace it, or `[]` to clear it. Set `"mode":"create"` to refuse an existing pack. Leave out notes, tutor prompts, exercise files, commands and earned XP.
- `runpod.guide` returns how to rent a GPU with the user in a chat. Every Runpod action is unavailable in client projects. There is no Runpod page: the user talks to an agent, and the app shows a card in that chat when something needs a click.
- `runpod.status` returns the live runs, `hasKey`, balance, budget, the limit for all GPUs together, saved setups, the last five runs, storage, pods started elsewhere, and what this chat is waiting for. It never returns the key or the model's local key.
- `runpod.gpus` takes an optional `{"count":1}` and returns live GPU prices and stock.
- `runpod.propose` takes `{"setup":{...},"gpuIndex":0}` or `{"setupId":"..."}`, checks it and puts a cost card in the chat. `runpod.start` starts it inside the user's budget, or leaves it for a click on **Start**.
- `runpod.extend` takes `{"run":"id","addMinutes":60,"limitUsd":6}`. Outside the budget it puts a card in the chat.
- `runpod.stop` and `runpod.bill` take `{"run":"id"}`.
- `runpod.key` shows a card whose field takes the Runpod key. The key goes straight to the Keychain and never through the chat. `{"forget":true}` asks to remove it. Without a key, the actions that need one show this card by themselves.
- `runpod.budget` and `runpod.limit` take `{"amountUsd":25}`. They show a card to click. A budget of 0 and a lower limit are set at once, because both only spend less.
- `runpod.delete` takes `{"storage":"id"}` and shows a card. Only storage Clupiler made can be deleted, and only by that click.
- `runpod.image` and `runpod.image.result` make pictures on a picture GPU that is on.
- `runs.report` shows an outside model in **Running in background** for the calling desktop session only. Send `{"action":"start","id":"r1","route":"codex:gpt-6.3-astra","task":"review"}` and then `{"action":"end","id":"r1"}`. A valid session token works between turns and with Operator off while the window is open. Runs expire after 30 minutes by default and disappear on restart.
- `bugs.report` reports a bug in Clupiler itself from a session in any project. Send `{"title":"...","happened":"..."}`, with optional `expected` and `steps`. The report goes on **Ready to start** in the project that holds Clupiler's source, which must be open in the app. It starts unticked, and the fix runs with that project's own model and permissions (in a new worktree, unless that project turned them off) once the user starts it. An open report with the same title is returned instead of a second one. Text that looks like a credential is masked. Client projects can report too: it is the only thing that leaves them. The report says "a client project" instead of naming the project or chat, the project's name and folder are masked in the text, and the session is told to leave client details out. Text the agent writes can still hold one. Background sessions cannot report yet.
- `bugs.list` shows reported bugs; add an `id` for the full report. Sessions in the Clupiler project, and Monos that work on it, see every report; others, and anyone who also works on a client project, see only their own. `bugs.take` marks a report as being fixed by the calling session, and works only in the Clupiler project.
- `monos.list` shows only Monos assigned exclusively to the chat's local project, including their instructions, `soulHash` and habits.
- `monos.configure` creates a Mono by name or reuses a matching one. Pass an `id` from `monos.list` to edit or rename it. Set `job` to say in one line what it does, and `asks` to up to four suggestions shown as bubbles above its input. Changing standing `instructions` requires Full access and, for an existing file, its current `soulHash` as `expectedSoulHash`.
- A `habit` can be updated by name or ID. New habits need a name, instructions and a schedule. They start paused unless the user requests scheduling and the agent passes `enabled: true`. Runs keep the stricter of the saved and calling permissions and use provider allowance while Clupiler is open.
- Only ordinary chats can use these actions. Shared and starter Monos stay out of scope. Agents cannot change project assignments, delete a Mono or turn on Monos in Settings. A suggestion alone never authorizes setup.
- `sessions.start` creates a session in the current project with a prompt. Set `reveal: true` to open its tab, or `placement: "right"` / `placement: "down"` to split the calling session's pane; `besideSessionId` selects another visible session pane in the project. Reuse the returned session ID as the next `besideSessionId` to build nested layouts. By default it submits the prompt; set `draft: true` to save it unsent without starting an agent turn. It accepts a provider, model, effort or other model settings, permission mode, and current checkout or new worktree choice. Set `worktreeCwd` to a path from `worktrees.list` for a specific existing checkout. Use `worktrees.create` to create a worktree on a named new or existing local branch, then pass its path as `worktreeCwd`. Omit `runtimeMode` to inherit the calling session's permission mode, or set it explicitly to override. It returns the new session ID as soon as the pane and prompt are accepted, so the agent can move it into a folder immediately.
- `sessions.list` shows project sessions and their archived status. Use `sessions.list --json '{"workingOnly":true}'` and skip `self` to find parallel work. `busy` means a turn is running. `working` includes those turns across desktop windows plus jobs, model runs and worker activity known to this window. `sessions.read` returns up to three recent user/assistant exchanges, with a cursor for older exchanges and a per-message character cap. `sessions.send` submits a follow-up to an idle session, while `sessions.draft` saves an unsent message for the user to review. `folders.list` and `folders.move` organize project sessions in sidebar folders, including a new folder.
- `sessions.stop`, `sessions.archive` and `sessions.delete` take a `sessionId` to manage another session in the project. Monos can select an assigned project with `project`. Stop cancels the current turn and pauses queued messages; archive stops and saves the conversation for later restoration; delete stops and permanently removes the conversation. Open files, terminals and worktrees are kept. These actions cannot target the caller, Mono chats, habit runs or orchestration workers. Reuse the same request ID when retrying a call.
- When a Mono successfully stops, archives or deletes a session it is monitoring, its pending completion report for that session is dismissed, including any queued report. The Mono confirms the action in its current reply. Reports for other sessions and other Monos are kept. Rejected launches or follow-ups return a CLI error without a later completion report.
- `notes.list` returns titles and short previews; `notes.read` returns one full note by ID.
- `notes.list` accepts `limit` and `offset`. `notes.write` creates a note from its
  `body`, with optional title and tags; pass an existing note `id` to update just
  its title, body or tags while preserving the other fields.

Retry an uncertain mutation with the same request ID and identical input.
Unknown fields and invalid options produce errors instead of being ignored.

## Outside agents over MCP

In **Settings > Tools (MCP)**, turn on **Allow outside agents**, add a client and copy its one-time config into the agent. Keep Clupiler open.

**Learning** starts at **Off**, including for existing clients. It is separate from session access. Choose **Read** or **Edit roadmaps** and leave projects empty for a learning-only agent. If any selected project is a client project, Clupiler hides and refuses all three learning tools.

| Tool | Learning | What to send |
|---|---|---|
| `monocode_learn_status` | Read or Edit roadmaps | Send `{}` for the local `date`, scheduled `today` list, packs, progress, due cards and this week's steps. |
| `monocode_learn_pack_read` | Read or Edit roadmaps | Send `{"pack":"demo"}` for `days`, steps and links. Add `"cards":true` for the full cards. |
| `monocode_learn_roadmap_save` | Edit roadmaps | Send `pack.slug` and any changes to `pack.days` or `pack.units[].steps`. Include titles for new items. |

A learning-only agent (no projects) sees these three tools and nothing else. It gets paths inside the Courses folder only, never where the folder sits on this Mac, and no machine names or file error text.

Learning limits these three tools. A client with Supervised or Full access can still ask a session it starts to use Learn, as it can ask that session to do anything else. Give a learning agent Read only and no projects.

These tools take no `project`. Saves merge by ID unless you set `mode` to `"create"` to require a new pack. Omitted fields stay unchanged. Use `links: []` to clear links. Keep each call within 256 KB, 60 units and 400 steps. For retries, reuse the same `requestId` and arguments.

Agents can update roadmaps, links and cards. They cannot mark steps done, change progress, read note text or set commands or tutor prompts.

### Plan a lesson with Grokbot

Give Grokbot **Read only** session access, no projects and **Edit roadmaps** for Learning. Ask it to check status and read the course before researching sources with its own tools. It can then call `monocode_learn_roadmap_save` with the date from status and include new steps in the same save.

```json
{
  "pack": {
    "slug": "demo", "title": "Demo",
    "units": [{"id": "u1", "title": "Basics", "steps": [
      {"id": "read", "title": "Estimate a total", "minutes": 10,
       "lesson": {
         "explanation": "Round each price to the nearest dollar, then add the rounded prices.",
         "example": "$4.95 and $2.10 round to $5 and $2. The estimate is $7.",
         "question": "What would you estimate for $3.80 and $6.10?",
         "answer": "$10. Round to $4 and $6, then add."
       },
       "links": [{"url": "https://example.org/guide"}]},
      {"id": "try", "title": "Practice", "minutes": 5, "exercise": {"title": "Explain one example from memory"}}
    ]}],
    "days": [{"date": "2026-12-30", "steps": ["read", "try"]}]
  }
}
```

Each listed date replaces that course's plan for the day. Use up to 40 distinct step IDs in study order. Send an empty step list to clear a date. Other dates, course order, reviews and Notion weeks stay intact. Check `today` in status for the result or read the pack for future dates.

Use plain text in `step.lesson`. Include an explanation and optionally an example and a question with its answer. Supplying a lesson replaces that whole lesson.

Choose a sync hub in Learn settings and connect the phone to that same machine. Open **More → Learn** on the phone and pull to refresh. Today follows the phone's local date. Courses lets you revisit any step. Typed practice answers stay on the phone. Marking a step done or undoing it syncs through the progress log.

## Orchestration workers

Orchestration workers keep their existing scoped `control` workflow and do not receive this app access.

Return to the [README](../README.md) for a quick start.
