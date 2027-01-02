import type { HarnessId } from "../../sessions/model/session";

/** Fired on `window` with a RunpodChatRequest; App.tsx opens the chat and sends the prompt. */
export const RUNPOD_CHAT_EVENT = "monocode:runpod-chat";

export type RunpodChatRequest = {
  /** No harness means Auto: the app picks by usage left. */
  harness?: HarnessId;
  model?: string;
  modelSettings?: Record<string, string>;
  /** What the user wants it for, in their own words. */
  need?: string;
  temporary?: boolean;
};

export const RUNPOD_CHAT_TITLE = "Set up a Runpod model";

/** `questionCards`: the agent can show question cards in the app. */
export function setupPrompt(
  questionCards: boolean,
  request: Pick<RunpodChatRequest, "need" | "temporary"> = {},
): string {
  const need = Array.from(request.need?.trim() ?? "").slice(0, 2000).join("");
  let storage = "Ask me whether to keep the model for later or run it just once.";
  if (request.temporary === true) {
    storage = "I want a temporary run with nothing kept.";
  } else if (request.temporary === false) {
    storage = "I want to keep the model on storage for later.";
  }
  return [
    // Opens the app's own actions to this chat, also where chats don't get them by themselves.
    "/operator Help me rent a GPU on Runpod and run my own model on it.",
    ...(need ? ["What I need it for:", need] : []),
    storage,
    "First run `monocode app runpod.guide` and follow it, then `monocode app runpod.status` and `monocode app runpod.gpus`.",
    questionCards
      ? "Ask me with your question tool, so I get cards to click. At most four questions, all at once."
      : "Ask me in plain chat, at most four short questions in one message, each with choices as `- [ ]` boxes, the one you recommend first.",
    need
      ? "Only ask what I left open. Don't ask again about anything I already told you."
      : "Only ask what you can't work out: the job, the model, fast or cheap, how many hours, the most I want to spend, and when it should turn itself off.",
    "Check the balance in status. Use `monocode app runpod.propose` for the cost card. I click Start on the Runpod page and see progress here.",
    "Use runpod.bill to check the bill. Only use runpod.stop for a run this chat started or when I ask. Both take the run id from status.",
  ].join("\n");
}

export function requestRunpodChat(request: RunpodChatRequest): void {
  window.dispatchEvent(new CustomEvent(RUNPOD_CHAT_EVENT, { detail: request }));
}
