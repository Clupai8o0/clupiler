import { useState } from "react";

/**
 * `onAsk` returns how many chats took the request, at once or once a slow
 * send has answered. Nothing returned counts as sent.
 */
export function AskChatsToCommit({
  chatIds,
  onAsk,
  onAsked,
  className,
}: {
  chatIds?: string[];
  onAsk?: (chatIds: string[]) => number | void | Promise<number>;
  onAsked: () => void;
  className: string;
}) {
  const [nobody, setNobody] = useState(false);
  const [sending, setSending] = useState(false);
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
      disabled={sending}
      onClick={() => {
        const settle = (asked: number | void) => {
          if (asked === 0) {
            setNobody(true);
          } else {
            onAsked();
          }
        };
        const asked = onAsk(chatIds);
        if (asked instanceof Promise) {
          setSending(true);
          void asked.then(settle, () => settle(0));
        } else {
          settle(asked);
        }
      }}
    >
      {chatIds.length === 1
        ? "Ask that chat to commit"
        : "Ask those chats to commit"}
    </button>
  );
}
