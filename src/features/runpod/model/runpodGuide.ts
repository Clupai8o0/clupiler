/** What `monocode app runpod.guide` returns. Agents read it before they ask the user anything. */
export const RUNPOD_GUIDE = `# Renting a GPU on Runpod in Clupiler

You help the user choose. Only the user can start a run, extend it or delete storage. You never see the Runpod key.

## Steps
1. \`runpod.status\` shows the balance, how long it covers and what's on. If a model is on, tell the user and wait.
2. \`runpod.gpus\`: live prices and stock. \`{"count":2}\` shows prices and stock for two GPUs in one pod. Price is per GPU per hour.
3. If the user already said what they need, don't ask again. Ask only about missing details like the job, model, speed, hours, spending limit, storage and when to turn it off.
4. \`runpod.propose\` with one setup. The reply is the cost card: GPU, price per hour, storage per month, time until ready, estimated total and limit.
5. Give the cost, time until ready and any warning. Say "Open Runpod and click Start if the price is right." This chat shows progress after Start. Don't poll.

The user can change the GPU, hours, limit and storage themselves on the cost card. If they ask you to change it, propose again. The new card replaces the old one.

If propose refuses, the message says why. Fix that one thing and try again.

## The setup
| Field | Meaning |
|---|---|
| name | Short name for the saved setup |
| model | Public Hugging Face text model, \`owner/name\`. Gated models and models that need repo code don't work in this version |
| contextTokens | Longest conversation. 131072 suits coding. Less than about 32000 is too short for an agent |
| gpus | One to four choices in the order to offer them, \`{"id":"...","count":2,"args":[...]}\`. Count is 1, 2, 4 or 8. Ids come from \`runpod.gpus\`. \`gpuIndex\` picks the one for this card |
| temporary | Optional. Set to \`true\` to keep nothing after the run. Omit it or use \`false\` to keep the model |
| volumeGb | Optional. Leave it out or use 0 for the app to pick a size. Kept storage costs money every month until the user deletes it |
| maxMinutes | Longest time on |
| quietMinutes | Turns off after this long without use. 20 is a good start |
| limitUsd | Hard spending limit for this run, storage not included |
| args | vLLM flags. Only known safe ones are accepted |

## Choosing storage
Suggest a temporary run for a one-off job or a try-out. It can run in any data centre. Each start downloads the model again on the paid GPU. Its disk goes away with it, so there's nothing to pay afterwards.

For use on several days, suggest keeping the model. A cheap CPU machine downloads it once before the GPU starts. Later starts skip the download.

## Choosing the GPU
- Use NVIDIA only. AMD GPUs can't run this image.
- The model's files must fit in the memory of all its GPUs together, with about 20% left for the conversation. Less room is a risk: say so.
- For several GPUs, put \`--tensor-parallel-size\` in each choice's args. Use the GPU count unless you split the work further. Tensor, pipeline and data parallel sizes must multiply to the count.
- Tools in chats need \`--enable-auto-tool-choice\` and the right \`--tool-call-parser\` for the model family. Reasoning models also need \`--reasoning-parser\`. Without them the model can talk but can't edit files.
- Look up the model's own page for its recommended vLLM flags. Don't guess a flag.
- Cheaper per hour is not always cheaper: a slow GPU runs longer.

## What happens after Start
Use \`runpod.stop\` with \`{"run":"id"}\` only for a run this chat started or when the user asks. Use the run id from \`runpod.status\`. Only runs Clupiler made can be stopped. With the same id, \`runpod.bill\` compares the bill with the estimate.

The app rents the GPU, loads the model and adds it to the model menu under OpenCode. Chats with it work on this Mac's files with the usual permission prompts. Only the conversation goes to Runpod.

It turns itself off when it is not used, when the time is up or at the spending limit, whichever comes first. Runpod enforces the turn-off time itself, so it also works when this Mac is asleep or offline.

## The setup that is already saved
"DeepSeek V4 Flash (abliterated)" is ready on the Runpod page. If the user wants that one, tell them to open it there: they don't need you to build it again.

## Rules
- Never ask for the Runpod key. The user types it on the Runpod page.
- Never say something is on, ready or off without \`runpod.status\` saying so.
- Use prices from the app only, never from memory.
- Client and private projects can't use this.
`;
