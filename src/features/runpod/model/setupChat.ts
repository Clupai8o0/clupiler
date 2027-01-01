import type { HarnessId } from "../../sessions/model/session";

/** Fired on `window` with a RunpodChatRequest; App.tsx opens the chat and sends the prompt. */
export const RUNPOD_CHAT_EVENT = "monocode:runpod-chat";

/** No harness means Auto: the app picks by usage left. */
export type RunpodChatRequest = { harness?: HarnessId };

export const RUNPOD_CHAT_TITLE = "Set up a Runpod model";

/** `questionCards`: the agent can show question cards in the app. */
export function setupPrompt(questionCards: boolean): string {
  return [
    // Opens the app's own actions to this chat, also where chats don't get them by themselves.
    "/operator Help me rent a GPU on Runpod and run my own model on it.",
    "First run `monocode app runpod.guide` and follow it, then `monocode app runpod.status` and `monocode app runpod.gpus`.",
    questionCards
      ? "Ask me with your question tool, so I get cards to click. At most four questions, all at once."
      : "Ask me in plain chat, at most four short questions in one message, each with choices as `- [ ]` boxes, the one you recommend first.",
    "Only ask what you can't work out: the job, the model, fast or cheap, how many hours, the most I want to spend, and when it should turn itself off.",
    "Then run `monocode app runpod.propose`. It puts a cost card on the Runpod page. I click Start there myself.",
  ].join("\n");
}

export function requestRunpodChat(request: RunpodChatRequest): void {
  window.dispatchEvent(new CustomEvent(RUNPOD_CHAT_EVENT, { detail: request }));
}
