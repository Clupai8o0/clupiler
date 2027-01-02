import { useEffect, useRef } from "react";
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
    "Check the balance and budget. Use `monocode app runpod.propose` and tell me the cost and warnings.",
    "If fitsBudget is true, use runpod.start yourself with the card id. Otherwise I click Start here. Stop and wait for Clupiler to tell you it's ready. Don't poll.",
    "When the work is done, turn it off with runpod.stop. Only stop your own run unless I ask. Use runpod.bill with the same run id and report what it cost.",
  ].join("\n");
}

export function requestRunpodChat(request: RunpodChatRequest): void {
  window.dispatchEvent(new CustomEvent(RUNPOD_CHAT_EVENT, { detail: request }));
}

export function useRunpodSetupChat(open: (request: RunpodChatRequest) => void) {
  const last = useRef<number | null>(null);
  useEffect(() => {
    function receive(event: Event) {
      const now = Date.now();
      if (last.current !== null && now - last.current < 2_000) {
        return;
      }
      last.current = now;
      open((event as CustomEvent<RunpodChatRequest>).detail ?? {});
    }
    window.addEventListener(RUNPOD_CHAT_EVENT, receive);
    return () => window.removeEventListener(RUNPOD_CHAT_EVENT, receive);
  }, [open]);
}
