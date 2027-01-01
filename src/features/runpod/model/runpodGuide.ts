/** What `monocode app runpod.guide` returns. Agents read it before they ask the user anything. */
export const RUNPOD_GUIDE = `# Renting a GPU on Runpod in Clupiler

You help the user choose. The app rents, watches the cost and turns it off. You never see the Runpod key and you can't start, stop, extend or delete anything.

## Steps
1. \`runpod.status\`: see whether something is already on. Only one model runs at a time. If one is on, tell the user and stop.
2. \`runpod.gpus\`: live prices and stock. \`{"count":2}\` shows prices and stock for two GPUs in one pod. Price is per GPU per hour.
3. Ask only what you still need: the job, the model, fast or cheap, hours, spending limit, when it turns itself off. Skip anything the user already said.
4. \`runpod.propose\` with one setup. The reply is the cost card: GPU, price per hour, storage per month, time until ready, estimated total and limit.
5. Tell the user in two or three short lines: what it costs, how long until it is ready, and any warning on the card. Then say: "Open Runpod and click Start if the price is right." Then stop. Don't poll.

If propose refuses, the message says why. Fix that one thing and try again. If the user wants changes, propose again: the new card replaces the old one.

## The setup
| Field | Meaning |
|---|---|
| name | Short name for the saved setup |
| model | Public Hugging Face text model, \`owner/name\`. Gated models and models that need repo code don't work in this version |
| contextTokens | Longest conversation. 131072 suits coding. Less than about 32000 is too short for an agent |
| gpus | One to four choices in the order to offer them, \`{"id":"...","count":2,"args":[...]}\`. Count is 1, 2, 4 or 8. Ids come from \`runpod.gpus\`. \`gpuIndex\` picks the one for this card |
| volumeGb | Storage for the model: its size plus about 10%, and room to grow. It costs money every month until the user deletes it |
| maxMinutes | Longest time on |
| quietMinutes | Turns off after this long without use. 20 is a good start |
| limitUsd | Hard spending limit for this run, storage not included |
| args | vLLM flags. Only known safe ones are accepted |

## Choosing the GPU
- The model's files must fit in the memory of all its GPUs together, with about 20% left for the conversation. Less room is a risk: say so.
- With more than one GPU, \`--tensor-parallel-size\` must equal the count.
- Tools in chats need \`--enable-auto-tool-choice\` and the right \`--tool-call-parser\` for the model family. Reasoning models also need \`--reasoning-parser\`. Without them the model can talk but can't edit files.
- Look up the model's own page for its recommended vLLM flags. Don't guess a flag.
- Cheaper per hour is not always cheaper: a slow GPU runs longer.

## What happens after Start
The app downloads the model on a cheap CPU machine (first time only), rents the GPU, loads the model, and adds it to the model menu under OpenCode. Chats with it work on this Mac's files with the usual permission prompts. Only the conversation goes to Runpod.

It turns itself off when it is not used, when the time is up or at the spending limit, whichever comes first. Runpod enforces the turn-off time itself, so it also works when this Mac is asleep or offline. The model stays on the storage, so the next start skips the download.

## The setup that is already saved
"DeepSeek V4 Flash (abliterated)" is ready on the Runpod page. If the user wants that one, tell them to open it there: they don't need you to build it again.

## Rules
- Never ask for the Runpod key. The user types it on the Runpod page.
- Never say something is on, ready or off without \`runpod.status\` saying so.
- Use prices from the app only, never from memory.
- Client and private projects can't use this.
`;
