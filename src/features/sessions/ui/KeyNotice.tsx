import { X } from "../../../shared/ui/icons";
import type { KeyChoice, useKeyGuard } from "../hooks/useKeyGuard";

/** Colour only the literal placeholders. Never run the detector while typing. */
export function highlightKeyMarkers(text: string) {
  if (!text.includes("[key hidden")) return text;
  return text.split(/(\[key hidden(?: ····.{4})?\])/g).map((part, index) =>
    index % 2 ? <span className="text-accent" key={index}>{part}</span> : part,
  );
}

const action = "shrink-0 cursor-pointer rounded-xs font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent";

export function KeyNotice({ guard, onSend }: {
  guard: ReturnType<typeof useKeyGuard>;
  onSend: (choice: KeyChoice) => void;
}) {
  if (!guard.notice) return null;
  const hidden = guard.notice === "hidden";
  return (
    <div
      role={hidden ? "status" : "alert"}
      className="mx-3 mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md bg-content/7 px-2.5 py-1 text-xs leading-4 text-content/80"
    >
      <span className="mr-auto">
        {hidden ? "A key was hidden before it reached the agent." : "This message has what looks like a key."}
      </span>
      {hidden ? (
        <button type="button" className={action} onClick={guard.undo}>Undo</button>
      ) : (
        <>
          <button type="button" className={action} onClick={() => onSend("hide")}>Hide and send</button>
          <button type="button" className="shrink-0 text-content/75 hover:underline" onClick={() => onSend("send")}>Send as is</button>
        </>
      )}
      <button type="button" className="p-1 text-content/60 hover:text-content" aria-label="Dismiss key notice" onClick={guard.dismiss}>
        <X className="size-3.5" />
      </button>
    </div>
  );
}
