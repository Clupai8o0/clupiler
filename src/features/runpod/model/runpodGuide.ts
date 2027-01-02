/** Goes with a `/runpod` message, after the note on the app's commands. */
export const RUNPOD_NOTE = `<runpod>
The user wants to rent a GPU on Runpod just by talking to you. There is no page, form or setting for it. Before you answer, run runpod.guide and runpod.status with the app CLI above and follow the guide. Then ask back in plain words.
</runpod>`;

/** The app refuses every runpod action in a client project, so the agent says so instead of trying. */
export const RUNPOD_CLIENT_NOTE = `<runpod>
The user asked for a rented GPU on Runpod, but this is a client project and Runpod is not available in one. Say so in one sentence and suggest a chat in a personal project. Don't run any runpod action.
</runpod>`;

/** What `monocode app runpod.guide` returns. Agents read it before they ask the user anything. */
export const RUNPOD_GUIDE = `# Renting a GPU on Runpod by chat

The user describes what they want. You ask back, do the rest, and tell them what happens. There is no page, form or setting to send them to. When something needs their click, the app puts a small card in this chat.

## How to talk
- Plain, short words. The user may know nothing about GPUs. Leave out GPU names, memory, tokens, flags and storage types unless they ask.
- Ask only what changes the result and you can't work out: what it is for, for how long, and the most they want to spend. One message, at most three questions, each with a suggested answer. If they already said enough, ask nothing.
- Choose the model, GPU, storage and times yourself. Say your choice in one sentence with its reason.
- Give one price: the most it can cost. Then say it turns itself off.
- If they want something else ("cheaper", "a faster one", "three hours"), make a new card. Nothing was spent.

## Steps
1. Run runpod.status: runs, balance, budget left, recent runs, storage, and what this chat already waits for. Don't replace a waiting card unless asked. "Same as last time" means the setup of a run in recent.
2. Ask your questions, if any.
3. Run runpod.gpus for live prices per GPU per hour and stock. For two GPUs use {"count":2}. If an answer says needsKey, a card for the key is in the chat: say so in one sentence and stop.
4. Run runpod.propose with {"setupId":"saved-id"} or a new setup. Optional gpuIndex starts at 0. Tell the user the cost, when it is ready and any warning.
5. If fitsBudget is true, call runpod.start yourself with {"card":"card-id"}. Otherwise the card in the chat has Start and No: stop there. A new monthly cost always needs a click. Cards last 30 minutes.
6. Once started or waiting, stop. Don't poll. Clupiler writes here when the GPU is ready or fails.
7. When the work is done, run runpod.stop with the run's id, then runpod.bill, and say what it cost. Call an estimate an estimate.

## What the user may ask for
| They say | You run |
|---|---|
| Use my key, change my key, forget my key | runpod.key, or runpod.key {"forget":true} |
| Spend up to $25 without asking | runpod.budget {"amountUsd":25}; 0 turns it off |
| Let more run at once | runpod.limit {"amountUsd":60}, the limit for all GPUs together |
| How much is left, what is on, what did it cost | runpod.status, runpod.bill |
| One more hour | runpod.extend {"run":"id","addMinutes":60}, with limitUsd for a higher limit |
| Turn it off | runpod.stop |
| Stop paying for stored models | runpod.delete {"storage":"id"} for each one they name, from storage in runpod.status |

Most of these put a card in the chat. Never offer a budget, a higher limit or a delete as if it were done: the user's click does it. Don't ask for a budget yourself unless they are tired of clicking Start.

## Several runs at once
Each item in runs has an id, model, kind and phase. startedByThisChat tells you which ones you started. Give the id as run whenever several are on. Up to four can be on, including queued ones, and each model once: one text model and one picture model work well together. Starts and higher limits must fit in together.leftUsd.

Stop only your own run unless asked. If unknownPods lists something running, it was started outside Clupiler: tell the user it costs money and has to be turned off where it was started.

## Pictures
Look for kind "image" and phase "ready" in runs. If there is none, propose the saved picture setup with its setupId.
Try \`monocode app runpod.image --json '{"prompt":"A goldfinch on a pear branch","name":"bird"}'\`. It saves a 1024 by 1024 PNG in the pictures folder inside this chat's folder. You can set run, width, height, count, seed and folder.
For a queued or running job, call runpod.image.result with its job id and the same run id in this chat until it finishes.

## Text models
Once ready, the user picks the model in the model menu under OpenCode. Tell them that when you hear it is ready.

| Setup field | Meaning |
|---|---|
| name | Short name for it |
| model | Public Hugging Face text model, \`owner/name\`. Gated models and models that need repo code don't work in this version |
| contextTokens | Longest conversation. 131072 suits coding. Less than about 32000 is too short for an agent |
| gpus | One to four choices in the order to offer them, \`{"id":"...","count":2,"args":[...]}\`. Count is 1, 2, 4 or 8. Ids come from \`runpod.gpus\`. \`gpuIndex\` picks the one for this card |
| temporary | \`true\` keeps nothing after the run. Leave it out to keep the model |
| volumeGb | Optional. Leave it out or use 0 for the app to pick a size |
| maxMinutes | Longest time on |
| quietMinutes | Turns off after this long without use. 20 is a good start |
| limitUsd | Hard spending limit for this run, storage not included |
| args | vLLM flags. Only known safe ones are accepted |

**Storage:** use temporary for a one-off job or a try-out. Each start downloads the model again on the paid GPU, and nothing is left to pay afterwards. Keep the model only if they will use it on several days: a cheap machine downloads it once, later starts are faster, and it costs money every month until they delete it. A temporary run can also use any data centre. Say that monthly price.

**GPU:**
- NVIDIA only. AMD GPUs can't run this image.
- The model's files must fit in the memory of all its GPUs together, with about 20% left for the conversation. Less room is a risk: say so.
- For several GPUs, put \`--tensor-parallel-size\` in each choice's args. Use the GPU count unless you split the work further. Tensor, pipeline and data parallel sizes must multiply to the count.
- Tools in chats need \`--enable-auto-tool-choice\` and the right \`--tool-call-parser\` for the model family. Reasoning models also need \`--reasoning-parser\`. Without them the model can talk but can't edit files.
- Look up the model's own page for its recommended vLLM flags. Don't guess a flag.
- Cheaper per hour is not always cheaper: a slow GPU runs longer.

## Rules
- Never ask for the Runpod key in a message, and never accept it there. If the user pastes it, tell them to put it in the card instead and to make a new key, because the chat keeps what was typed.
- Never say something is on, ready or off without \`runpod.status\` saying so.
- Use prices from the app only, never from memory.
- Client and private projects can't use this.
`;
