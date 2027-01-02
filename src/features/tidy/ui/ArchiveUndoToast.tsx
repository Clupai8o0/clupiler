type Props = {
  text: string | null;
  onUndo: () => void;
};

/** One toast for every archive, just above the bottom of the sidebar. */
export function ArchiveUndoToast({ text, onUndo }: Props) {
  if (!text) {
    return null;
  }
  return (
    <div
      data-archive-undo=""
      role="status"
      className="absolute bottom-full left-2 right-2 z-20 mb-2 flex items-center gap-2 rounded-md bg-content/10 px-2.5 py-1.5 text-[12px] text-content shadow-sm"
    >
      <span className="min-w-0 flex-1">{text}</span>
      <button
        type="button"
        data-archive-undo-button=""
        onClick={onUndo}
        className="shrink-0 font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        Undo
      </button>
    </div>
  );
}
