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
    : run.stopReason === "time" ? " It ran out of time." : "";
  return `The GPU for ${model} turned off before it was ready.${reason}`;
}

function due(run: RunpodRun) {
  return run.phase === "ready" || run.phase === "failed" ||
    (run.phase === "stopped" && run.readyAt === null && !run.steps.some(({ step }) => step === "ready"));
}

// Rust chooses the window. Keep a successful claim here until the chat takes
// the message, even if a snapshot with told=true arrives before the reply.
const deliveries = new Map<string, "busy" | "claimed" | "done">();
let chats: RunpodChats | undefined;
let latest: RunpodRun[] = [];

async function deliver(run: RunpodRun, chat: string, claimed: boolean) {
  const { id } = run;
  deliveries.set(id, "busy");
  try {
    if (!claimed) {
      claimed = await runpodTold(id);
      if (!claimed) {
        deliveries.set(id, "done");
        return;
      }
    }
    const current = latest.find((item) => item.id === id);
    if (current && due(current) && current.chat === chat && chats?.open(chat)) {
      const accepted = await chats.submit(chat, notice(current), [], {
        appRequestId: `runpod-${id}`, followsUp: true, followUpBehavior: "queue",
      });
      if (accepted) {
        deliveries.set(id, "done");
        return;
      }
    }
  } catch (error) {
    report(error, "runpod.tell-chat");
  }
  if (claimed) {
    deliveries.set(id, "claimed");
  } else {
    deliveries.delete(id);
  }
}

function tellOpenChats() {
  if (!chats) {
    return;
  }
  for (const run of latest) {
    const state = deliveries.get(run.id);
    if (!run.chat || state === "done" || state === "busy" || (run.told && state !== "claimed")) {
      continue;
    }
    if (due(run) && chats.open(run.chat)) {
      void deliver(run, run.chat, state === "claimed");
    }
  }
}

export function tellRunpodChats(snapshot: Pick<RunpodSnapshot, "run" | "past">) {
  latest = snapshot.run ? [snapshot.run, ...snapshot.past] : snapshot.past;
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
