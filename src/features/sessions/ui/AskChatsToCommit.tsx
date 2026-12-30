import { useState } from "react";

/** `onAsk` returns how many chats took the request; nothing counts as sent. */
export function AskChatsToCommit({
  chatIds,
  onAsk,
  onAsked,
  className,
}: {
  chatIds?: string[];
  onAsk?: (chatIds: string[]) => number | void;
  onAsked: () => void;
  className: string;
}) {
  const [nobody, setNobody] = useState(false);
  if (!chatIds?.length || !onAsk) return null;
  if (nobody) {
    // The chat started a turn or closed after the refusal was shown.
    return (
      <span className="shrink-0 font-sans text-[11px] text-content/55">
        {chatIds.length === 1
          ? "That chat is busy or closed now."
          : "Those chats are busy or closed now."}
      </span>
    );
  }
  return (
    <button
      type="button"
      data-ask-chats-to-commit
      className={className}
      onClick={() => {
        if (onAsk(chatIds) === 0) {
          setNobody(true);
        } else {
          onAsked();
        }
      }}
    >
      {chatIds.length === 1
        ? "Ask that chat to commit"
        : "Ask those chats to commit"}
    </button>
  );
}
