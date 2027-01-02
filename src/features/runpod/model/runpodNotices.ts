import { report } from "../../../platform/errors/report";
import type { Submit } from "../../sessions/runtime/chatTurns";
import { runpodTold, type RunpodRun, type RunpodSnapshot } from "./runpodApi";
import { readyMessage, runModelName } from "./runpodProgress";

export type RunpodChats = {
  open: (id: string) => boolean;
  submit: Submit;
};

function notice(run: RunpodRun) {
  const model = runModelName(run);
  if (run.phase === "ready") {
    if (run.quote.setup.kind === "image") {
      return `${readyMessage(run)} (run ${run.id}). Use runpod.image to make them.`;
    }
    return `The GPU you asked for is ready: ${model} (run ${run.id}). Carry on with what you needed it for.`;
  }
  if (run.phase === "failed") {
    const reason = run.note?.split(/\r?\n/)[0].trim();
    return `The GPU run for ${model} failed.${reason ? " " + reason : ""}`;
  }
  const reason = run.stopReason === "limit" ? " It reached its spending limit."
    : run.stopReason === "time" ? " It ran out of time." : run.stopReason === "quiet" ? " Nothing used it." : "";
  return wasReady(run) ? `The GPU for ${model} was ready and is off again.${reason}`
    : `The GPU for ${model} turned off before it was ready.${reason}`;
}

function wasReady(run: RunpodRun) {
  return run.readyAt !== null || run.steps.some(({ step }) => step === "ready");
}

/** Rust has the last word, also on runs from long ago. */
function due(run: RunpodRun) {
  return (run.phase === "ready" && !run.stopWanted) || run.phase === "failed" || run.phase === "stopped";
}

// Rust gives one window a minute to tell the chat. Only once the chat has the
// message is the run marked, so a window that closes halfway loses nothing.
const AGAIN_MS = 61_000;
const deliveries = new Map<string, "busy" | "done">();
let again: ReturnType<typeof setTimeout> | undefined;
let chats: RunpodChats | undefined;
let latest: RunpodRun[] = [];

async function deliver({ id }: RunpodRun, chat: string) {
  deliveries.set(id, "busy");
  try {
    const mine = await runpodTold(id, false);
    const run = latest.find((item) => item.id === id);
    if (mine && run && due(run) && run.chat === chat && chats?.open(chat)) {
      const accepted = await chats.submit(chat, notice(run), [], {
        appRequestId: `runpod-${id}`, followsUp: true, followUpBehavior: "queue",
      });
      if (accepted) {
        deliveries.set(id, "done");
        await runpodTold(id, true);
        return;
      }
    }
  } catch (error) {
    report(error, "runpod.tell-chat");
  }
  if (deliveries.get(id) === "busy") {
    deliveries.delete(id);
    // The last update of a run may have passed already, so nothing else would try again.
    clearTimeout(again);
    again = setTimeout(tellOpenChats, AGAIN_MS);
  }
}

function tellOpenChats() {
  if (!chats) {
    return;
  }
  for (const run of latest) {
    if (run.chat && !run.told && !deliveries.has(run.id) && due(run) && chats.open(run.chat)) {
      void deliver(run, run.chat);
    }
  }
}

/** After a click on a card, so the agent that asked carries on. A closed chat needs nothing. */
export async function tellRunpodChat(chat: string, text: string) {
  try {
    if (chats?.open(chat)) {
      await chats.submit(chat, text, [], {
        appRequestId: `runpod-${crypto.randomUUID()}`, followsUp: true, followUpBehavior: "queue",
      });
    }
  } catch (error) {
    report(error, "runpod.tell-chat");
  }
}

export function tellRunpodChats(snapshot: Pick<RunpodSnapshot, "runs" | "past">) {
  latest = [...snapshot.runs, ...snapshot.past];
  for (const id of deliveries.keys()) {
    if (!latest.some((run) => run.id === id)) {
      deliveries.delete(id);
    }
  }
  tellOpenChats();
}

/** A tab can reopen after the last update, including a run already in history. */
export function connectRunpodChats(windowChats: RunpodChats) {
  chats = windowChats;
  tellOpenChats();
  return () => {
    if (chats === windowChats) {
      chats = undefined;
    }
  };
}
