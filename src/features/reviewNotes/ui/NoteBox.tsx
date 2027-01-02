import { useEffect, useRef, useState } from "react";
import { MessageSquarePlus, X } from "../../../shared/ui/icons";
import { Popover, type PopoverAnchor } from "../../../shared/ui/Popover";
import { MOD } from "../../../platform/tauri/platform";

type Props = {
  anchor: PopoverAnchor;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  /** Set where the box has to sit above a dialog. */
  layer?: number;
  /** Where the note goes, shown above the text. */
  location: string;
  label: string;
  cancelLabel?: string;
  placeholder?: string;
  submitLabel?: string;
  /** False when it was not taken: the text stays and the box says so. */
  onSubmit: (text: string) => boolean;
  /** A second thing to do with the text, beside the main one. */
  secondary?: { label: string; run: (text: string) => void };
  onDismiss: () => void;
};

export function NoteBox({
  anchor,
  side = "right",
  align = "start",
  layer,
  location,
  label,
  cancelLabel = "Cancel note",
  placeholder = "Leave a note…",
  submitLabel = "Add note",
  onSubmit,
  secondary,
  onDismiss,
}: Props) {
  const [text, setText] = useState("");
  const [full, setFull] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const [before] = useState(() => document.activeElement);

  // The popover is hidden until it is placed, and a hidden field takes no focus.
  useEffect(() => {
    area.current?.focus();
  }, []);

  const close = () => {
    if (before instanceof HTMLElement && before.isConnected) {
      before.focus({ preventScroll: true });
    }
    onDismiss();
  };
  const submit = () => {
    if (!text.trim()) {
      return;
    }
    if (onSubmit(text)) {
      close();
    } else {
      setFull(true);
    }
  };

  return (
    <Popover
      anchor={anchor}
      side={side}
      align={align}
      gap={6}
      width={320}
      layer={layer}
      onDismiss={(reason) => (reason === "escape" ? close() : onDismiss())}
      role="dialog"
      aria-label={label}
      data-note-box=""
      className="p-2"
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="mb-1.5 flex items-center gap-2 px-0.5">
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-content/55" title={location}>
            {location}
          </span>
          <button
            type="button"
            title={cancelLabel}
            aria-label={cancelLabel}
            onClick={close}
            className="grid size-5 shrink-0 place-items-center rounded text-content/45 hover:bg-content/10 hover:text-content"
          >
            <X className="size-3" strokeWidth={1.75} />
          </button>
        </div>
        <textarea
          ref={area}
          autoFocus
          rows={3}
          aria-label="Note"
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              submit();
            }
          }}
          placeholder={placeholder}
          className="max-h-40 min-h-18 w-full resize-y rounded-lg border border-content/10 bg-background-base/70 px-2.5 py-2 text-[13px] leading-5 text-content outline-none placeholder:text-content/35 focus:border-content/20"
        />
        {full ? (
          <p role="alert" className="mt-1.5 px-0.5 text-[11px] text-content/70">
            The notes tray is full
          </p>
        ) : null}
        <div className="mt-2 flex items-center justify-between gap-3">
          <span className="text-[10px] text-content/35">{MOD}↩ to add</span>
          {secondary ? (
            <button
              type="button"
              disabled={!text.trim()}
              onClick={() => {
                secondary.run(text);
                close();
              }}
              className="ml-auto inline-flex h-7 items-center rounded-md px-2 text-[12px] text-content/55 hover:bg-content/5 hover:text-content disabled:cursor-default disabled:opacity-40"
            >
              {secondary.label}
            </button>
          ) : null}
          <button
            type="submit"
            disabled={!text.trim()}
            className="inline-flex h-7 items-center gap-1.5 rounded-md bg-content px-2.5 text-[12px] font-medium text-background-base hover:opacity-80 disabled:cursor-default disabled:opacity-40"
          >
            <MessageSquarePlus className="size-3.5" strokeWidth={1.75} />
            {submitLabel}
          </button>
        </div>
      </form>
    </Popover>
  );
}
