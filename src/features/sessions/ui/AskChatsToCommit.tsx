export function AskChatsToCommit({
  chatIds,
  onAsk,
  onAsked,
  className,
}: {
  chatIds?: string[];
  onAsk?: (chatIds: string[]) => void;
  onAsked: () => void;
  className: string;
}) {
  if (!chatIds?.length || !onAsk) return null;
  return (
    <button
      type="button"
      data-ask-chats-to-commit
      className={className}
      onClick={() => {
        onAsk(chatIds);
        onAsked();
      }}
    >
      {chatIds.length === 1
        ? "Ask that chat to commit"
        : "Ask those chats to commit"}
    </button>
  );
}
