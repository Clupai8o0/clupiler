import { useState } from "react";
import { BlockedByChats } from "../model/rewindBlocked";
import { AskChatsToCommit } from "./AskChatsToCommit";

export type RewindCommitActions = {
  getChatsToAsk?: (chatIds: string[]) => string[];
  onAskChatsToCommit?: (chatIds: string[]) => number | void | Promise<number>;
};

/** How the store starts its own refusals of an Undo. */
const SAID_ALREADY = /^Cannot undo (?:this|the) rewind: /;

export function RewindFailure({
  error,
  undo,
  getChatsToAsk,
  onAskChatsToCommit,
}: RewindCommitActions & { error: Error; undo?: boolean }) {
  const [asked, setAsked] = useState(false);
  if (asked) {
    return (
      <p role="status" className="text-[11px] text-content/60">
        Asked. {undo ? "Undo" : "Rewind"} again once the work is committed.
      </p>
    );
  }
  const ids =
    error instanceof BlockedByChats
      ? getChatsToAsk?.(error.chatIds)
      : undefined;
  return (
    <div>
      <p
        role="alert"
        className={`text-[11px] text-red-400${undo ? " pb-1" : ""}`}
      >
        {undo
          ? `Couldn’t undo the rewind: ${error.message.replace(SAID_ALREADY, "")}`
          : error.message}
      </p>
      <AskChatsToCommit
        chatIds={ids}
        onAsk={onAskChatsToCommit}
        onAsked={() => setAsked(true)}
        className="h-7 rounded-md px-2.5 text-[12px] text-content/60 hover:bg-content/8 hover:text-content"
      />
    </div>
  );
}
