import { isAsleep, isLiveHarness, sleepHarnessSession } from "../../../integrations/harness";
import { stoppedTurnSettling } from "../../../integrations/harness/core/registry";
import { orchestrator } from "../../orchestration/model/orchestration";
import { isRemoteProjectPath } from "../../projects/model/recents";
import { isPreparingHandoff } from "../../sessions/model/handoff";
import type { HarnessId, Session } from "../../sessions/model/session";
import { viewsChat } from "../../sessions/owner/chatOwnership";
import { runtimeFor } from "../../sessions/runtime/appRuntimes";

export type SleepChatDeps = {
  harnessOf: (chatId: string) => HarnessId | undefined;
  cwdOf?: (chatId: string) => string | undefined;
  isEngineChat?: (chatId: string) => boolean;
  isWorking: (chatId: string) => boolean;
  hasAgentWork?: (chatId: string) => boolean;
  stop: (chatId: string) => void | Promise<unknown>;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
};

/** The agent Sleep would stop, or none while the chat is moving to another
 * agent or account: Stop would then cancel the move and its waiting message. */
export function sleepHarnessOf(chat: Session | undefined): HarnessId | undefined {
  if (!chat || chat.pendingSwitch || isPreparingHandoff(chat)) {
    return undefined;
  }
  return chat.harness;
}

export function canMeasureChat(chatId: string, deps: SleepChatDeps): boolean {
  const harness = deps.harnessOf(chatId);
  // The engine's own chats can appear under a local folder too.
  return !!harness && harness !== "opencode" && isLiveHarness(harness) &&
    !isRemoteProjectPath(deps.cwdOf?.(chatId) ?? "") && !deps.isEngineChat?.(chatId) &&
    !viewsChat(chatId);
}

export function canSleepChat(chatId: string, deps: SleepChatDeps): boolean {
  // Stop on a lead would also cancel its workers and queued tasks.
  const run = orchestrator.run(chatId);
  if (run && deps.isWorking(chatId) && (
    run.status === "active" || run.status === "paused" ||
    run.tasks.some((task) => task.status === "running" || task.status === "cancelling")
  )) {
    return false;
  }
  return canMeasureChat(chatId, deps) && !isAsleep(chatId);
}

const waitFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function sleepChat(
  chatId: string,
  deps: SleepChatDeps,
  timeoutMs = 10_000,
): Promise<"asleep" | "still-working" | "not-running"> {
  const harness = deps.harnessOf(chatId);
  if (!harness || !canSleepChat(chatId, deps)) {
    return "not-running";
  }

  if (deps.isWorking(chatId)) {
    const { now = Date.now, wait = waitFor } = deps;
    const deadline = now() + timeoutMs;
    // Background jobs can outlive the turn that started them.
    const runtime = runtimeFor(chatId);
    if (runtime) {
      for (const job of runtime.snapshot().jobs) {
        runtime.dispatch({ type: "job.stop", id: job.id });
      }
    }
    // Stop can still be waiting for the agent after the chat looks idle.
    const stopping = deps.stop(chatId);
    let settled = !stopping;
    const finished = () => { settled = true; };
    stopping?.then(finished, finished);
    while (!settled || (deps.hasAgentWork ?? deps.isWorking)(chatId) || stoppedTurnSettling(chatId)) {
      const left = deadline - now();
      if (left <= 0) {
        return "still-working";
      }
      await wait(Math.min(100, left));
    }
    await stopping;
    // With no idle agents kept, the app can finish Sleep during Stop.
    if (isAsleep(chatId) && deps.harnessOf(chatId) === harness && !viewsChat(chatId)) {
      return "asleep";
    }
    if (deps.harnessOf(chatId) !== harness || !canSleepChat(chatId, deps)) {
      return "not-running";
    }
  }
  return await sleepHarnessSession(harness, chatId) ? "asleep" : "still-working";
}
