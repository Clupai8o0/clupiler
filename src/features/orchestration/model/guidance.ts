import type { QueuedMessage } from "../../sessions/model/session";
import {
  GuidanceRefused,
  type RejectReason,
  type RuntimeReceipt,
} from "../../sessions/runtime/runtimeTypes";

export function guidanceMessage(text: string): QueuedMessage {
  return {
    id: crypto.randomUUID(),
    text,
    attachments: [],
    guidance: true,
  };
}

export function guidanceError(error: unknown, agent: string): Error {
  if (error instanceof GuidanceRefused) {
    switch (error.reason) {
      case "not-busy":
        return new Error(
          "This agent is not running a turn; send it a fresh one with message.",
        );
      case "unsupported":
        return new Error(
          `${agent} cannot take guidance mid-turn. Wait for the turn to finish, then use message.`,
        );
      case "missed":
        return new Error(
          "The agent's turn ended before the guidance reached it; send it a fresh turn with message.",
        );
      case "starting":
        return new Error(
          "This agent's turn is still starting; send the guidance again in a moment.",
        );
      case "disposed":
        return new Error("This agent is no longer available");
    }
  }
  if (error instanceof Error) return error;
  return new Error(String(error));
}

/** Why the worker's runtime did not take the Operator's approval or answer. */
export function requestRefused(reason: RejectReason): string {
  switch (reason) {
    case "already-answered":
      return "That request was already answered.";
    case "stale-request":
      return "That request belongs to a turn that has ended; nothing was sent. Read needsInput from list again.";
    default:
      return `The agent did not take the answer (${reason}).`;
  }
}

/**
 * What the Operator does with the runtime's receipt for an approval or an
 * answer: a request the runtime never saw goes straight to the agent
 * (`direct`), and any other refusal is an error the lead reads.
 */
export function settleRequest(receipt: RuntimeReceipt, direct: () => void): void {
  if (receipt.accepted) return;
  if (receipt.reason === "unknown-request") {
    direct();
    return;
  }
  throw new Error(requestRefused(receipt.reason));
}
