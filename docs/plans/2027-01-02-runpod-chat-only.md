# Runpod: only a chat

The owner, 2 Jan 2027: "I wanted it to just be a chat where I describe stuff and the agent asks back, nothing more."

So there is no Runpod page, no form and no settings. You describe what you want in a chat, the agent asks back,
and the app draws one small card when something needs your click. This replaces the page in
`2027-01-01-runpod.md` and the page parts of `2027-01-02-runpod-agents.md`. The money rules there still hold.

## What you see
1. **Runpod** in the sidebar opens a new chat with `/runpod` in the message box. `/runpod` works in any chat too.
2. You say what you want. The agent asks back in plain words.
3. Cards in that chat, above the message box. The app draws them from its own state, so an agent can't fake one:
   key, cost, more time, budget, total limit, delete storage, forget the key.
4. While a GPU is on: the line above the message box, the footer chip, and the pop-up with Stop.

Everything that was on the page is now said in the chat.

| Was on the page | Now |
|---|---|
| Key form, replace, forget | `runpod.key` shows a card. Only the card's field takes the key |
| Budget | `runpod.budget {"amountUsd":25}` shows a card; 0 turns it off at once |
| All GPUs together | `runpod.limit {"amountUsd":60}`: higher shows a card, lower is done at once |
| Delete storage | `runpod.delete {"storage":"<id>"}` shows a card |
| Setup form, saved setups | The agent makes the setup. `runpod.status` lists recent runs, so "same as yesterday" works |
| Past runs, bill, other pods | `runpod.status` and `runpod.bill` |

## Rules that stay
- Nothing that spends more, raises a limit, deletes or touches the key happens without a click, outside the budget.
- Turning the budget off or lowering the total limit needs no click: both only spend less.
- The key never passes through the chat, the agent or the CLI.
- Client and private projects can't use any of it.

## Contract between the app and Rust
`runpod_agent_ask(chat, kind, amountUsd?, volumeId?) -> { done, askId, why }`, `kind` is
`budget | together | delete | key | forget`.

- `key`: always a card, also without a saved key. Lasts 24 hours. All others need a key and last as long as a cost card.
- `budget`: 0 clears it now (`done: true`). Any other valid amount is a card.
- `together`: at or below today's limit it is set now (`done: true`). Above it is a card.
- `delete`: only storage Clupiler made, on this account, not in use. Checked again at the click.
- `forget`: refused while a run is on. Checked again at the click.
- A new ask of the same kind in the same chat replaces the old one (for `delete`: of the same storage).

`runpod_answer_ask(askId, yes)` carries the click for every kind but `key`. A `key` card is answered by
`runpod_save_key(key)`, or dropped with `yes: false`. Saving a key drops every `key` card.
If the work behind a Yes fails, the card stays so it can be tried again.

`Ask` is `{ id, chat, kind, madeAt, expiresAt, runId, addMinutes, limitUsd, volume }`. `kind` defaults to `extend`
for asks saved by older builds. `limitUsd` holds the amount for `budget` and `together`. `volume` is
`{ id, name, monthUsd, models }` for `delete`, otherwise null.

Removed commands, because nothing calls them any more: `runpod_set_budget`, `runpod_clear_budget`,
`runpod_together`, `runpod_extend`, `runpod_forget_key`, `runpod_delete_volume`, `runpod_save_setup`,
`runpod_remove_setup`, `runpod_model`.

After a click on key, budget, limit, delete or forget, the window writes one line into that chat so the agent carries on.
