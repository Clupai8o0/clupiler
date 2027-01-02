/** What `monocode app runpod.guide` returns. Agents read it before they ask the user anything. */
export const RUNPOD_GUIDE = `# Renting a GPU on Runpod in Clupiler

Use the budget the user set. Only they can change it or delete storage.

## Steps
1. Check runpod.status for runs, balance, budget left, saved setups and this chat's waiting request. Don't replace a pending request unless asked.
2. Ask only for missing details. Use runpod.gpus for live prices per GPU per hour and stock. For two GPUs use {"count":2}.
3. Use runpod.propose with {"setupId":"saved-id"} or a new setup. Optional gpuIndex starts at 0. Report the cost, storage, ready time and warnings.
4. If fitsBudget is true, call runpod.start yourself with {"card":"card-id"}. You can also start directly with setupId or setup. A new monthly cost always needs a click.
5. If the budget falls short, the Start button is in this chat. If the model is already on or the total limit is too low, follow the advice in next. Cards last 30 minutes. The user can change the GPU, hours, limit and storage in See all details.
6. Once started or waiting, stop. Don't poll. Clupiler writes here when the GPU is ready or fails.

## Several runs at once
Each item in runs has an id, model, kind and phase. startedByThisChat tells you which ones you started. Give the id as run whenever several runs are on, including for picture results. You can leave it out only with one run on.
Up to four runs can be on, including queued runs. Each model can be on once. Starts and higher limits must fit in together.leftUsd. Only the user can change that limit. Lowering it leaves running GPUs on.

For example, keep one text model and one picture model on together. Pick the text model under OpenCode. From that chat, use \`monocode app runpod.image --json '{"run":"picture-run-id","prompt":"A wren"}'\` with the picture run's id. If you started the picture run, stop it when finished and keep writing with the text model.

## Pictures
To make pictures, look for kind "image" and phase "ready" in runs. If no picture GPU is on, use runpod.start with the saved picture setup's id as setupId.
Try \`monocode app runpod.image --json '{"prompt":"A goldfinch on a pear branch","name":"bird"}'\`. It saves a 1024 by 1024 PNG in the pictures folder inside this chat's folder. You can set run, width, height, count, seed and folder.
For a queued or running job, call runpod.image.result with its job id and the same run id in this chat until it finishes. Turn off the GPU you started with runpod.stop when you're done.

## Text model setup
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

## Choosing a GPU for text
- Use NVIDIA only. AMD GPUs can't run this image.
- The model's files must fit in the memory of all its GPUs together, with about 20% left for the conversation. Less room is a risk: say so.
- For several GPUs, put \`--tensor-parallel-size\` in each choice's args. Use the GPU count unless you split the work further. Tensor, pipeline and data parallel sizes must multiply to the count.
- Tools in chats need \`--enable-auto-tool-choice\` and the right \`--tool-call-parser\` for the model family. Reasoning models also need \`--reasoning-parser\`. Without them the model can talk but can't edit files.
- Look up the model's own page for its recommended vLLM flags. Don't guess a flag.
- Cheaper per hour is not always cheaper: a slow GPU runs longer.

## After Start
Use the run id from runpod.status. For more time use runpod.extend with {"run":"id","addMinutes":60}. Add limitUsd for a higher total limit. Outside the budget, wait for the button in chat.

When the work is done, turn it off with runpod.stop and {"run":"id"}. Stop only your own run unless asked. Use runpod.bill with that id and report what it cost. Label an estimate as such.

## Rules
- Never ask for the Runpod key. The user types it on the Runpod page.
- Never say something is on, ready or off without \`runpod.status\` saying so.
- Use prices from the app only, never from memory.
- Client and private projects can't use this.
`;
