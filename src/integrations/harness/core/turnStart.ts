import { detachChildListeners, spawnChild } from "./child";
import { cancelWaitingStart } from "./childStarts";
import { StartCancelled } from "./startGate";
import type { SendTurnInput } from "./types";

export { cancelWaitingStart } from "./childStarts";

type Turn = Pick<SendTurnInput, "sessionId" | "signal" | "onTurnResult">;

/** Stop may arrive while the adapter is still looking for the program. */
export function spawnForTurn(
  input: Turn | undefined,
  ...args: Parameters<typeof spawnChild>
): Promise<void>
{
  const signal = input?.signal;
  if (!signal) {
    return spawnChild(...args);
  }
  const [key] = args;
  if (signal.aborted) {
    detachChildListeners(key);
    return Promise.reject(new StartCancelled());
  }
  const abort = () => cancelWaitingStart(key);
  signal.addEventListener("abort", abort, { once: true });
  return spawnChild(...args).finally(() => signal.removeEventListener("abort", abort));
}

/** A turn stopped before its first write has no agent to report its end. */
export function interruptedStart(input: Turn, error: unknown): boolean
{
  if (!(error instanceof StartCancelled)) {
    return false;
  }
  input.onTurnResult?.({ status: "interrupted" });
  return true;
}

export async function startForTurn<T>(input: Turn, pending: Promise<T>): Promise<T | null>
{
  try {
    return await pending;
  } catch (error) {
    if (interruptedStart(input, error)) {
      return null;
    }
    throw error;
  }
}
