import {
  FilePlusCorner,
  MessageSquarePlus,
  Terminal,
} from "../../../shared/ui/icons";
import {
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Popover } from "../../../shared/ui/Popover";
import { selectedCommand } from "../../terminal/model/terminalCommand";
import { AddToTerminalContext } from "../../terminal/ui/AddToTerminalButton";
import { type TranscriptSelection } from "../model/transcriptSelection";

type Props = {
  selection: TranscriptSelection | null;
  onAddToChat?: (text: string) => void;
  onAddToNotes?: (text: string) => void | Promise<void>;
  onDismiss: () => void;
};

export function TranscriptSelectionMenu({
  selection,
  onAddToChat,
  onAddToNotes,
  onDismiss,
}: Props) {
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const addToTerminal = useContext(AddToTerminalContext);

  // Scrolling or resizing moves the text out from under the menu, so the
  // selection it acts on is gone; drop it rather than chase the range.
  useEffect(() => {
    if (!selection) return;
    const dismiss = () => onDismissRef.current();
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    return () => {
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [selection]);

  if (!selection) return null;
  const command = addToTerminal ? selectedCommand(selection.text) : null;

  return (
    <Popover
      anchor={selection.rect}
      side="top"
      align="center"
      onDismiss={(reason) => {
        if (reason === "escape") window.getSelection()?.removeAllRanges();
        onDismiss();
      }}
      role="toolbar"
      aria-label="Selected text actions"
      className="p-1"
    >
      <div
        key={selection.text}
        className="flex min-w-36 flex-col items-stretch gap-0.5"
      >
        {onAddToChat ? (
          <SelectionAction
            label="Add to chat"
            onSelect={() => onAddToChat(selection.text)}
            onDismiss={onDismiss}
          >
            <MessageSquarePlus
              aria-hidden="true"
              className="size-3.5"
              strokeWidth={1.75}
            />
          </SelectionAction>
        ) : null}
        {addToTerminal && command ? (
          <SelectionAction
            label="Add to terminal"
            failure="Couldn't add to terminal."
            onSelect={async () => {
              if (!(await addToTerminal(command))) throw new Error();
            }}
            onDismiss={onDismiss}
          >
            <Terminal
              aria-hidden="true"
              className="size-3.5"
              strokeWidth={1.75}
            />
          </SelectionAction>
        ) : null}
        {onAddToNotes ? (
          <SelectionAction
            label="Add to notes"
            onSelect={() => onAddToNotes(selection.text)}
            onDismiss={onDismiss}
          >
            <FilePlusCorner
              aria-hidden="true"
              className="size-3.5"
              strokeWidth={1.75}
            />
          </SelectionAction>
        ) : null}
      </div>
    </Popover>
  );
}

function SelectionAction({
  label,
  failure = "Could not save note.",
  children,
  onSelect,
  onDismiss,
}: {
  label: string;
  failure?: string;
  children: ReactNode;
  onSelect: () => void | Promise<void>;
  onDismiss: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  return (
    <>
      <button
        type="button"
        disabled={pending}
        onMouseDown={(event) => event.preventDefault()}
        onClick={async () => {
          setPending(true);
          setError(null);
          try {
            const result = onSelect();
            if (result) await result;
            // Something else may be selected by the time this is done.
            if (!shown.current) return;
            window.getSelection()?.removeAllRanges();
            onDismiss();
          } catch (error) {
            setError(error instanceof Error ? error.message : String(error));
          } finally {
            setPending(false);
          }
        }}
        className="flex h-8 w-full items-center gap-2 whitespace-nowrap rounded-lg px-2.5 font-sans text-[13px] leading-none text-content outline-none ring-accent/40 hover:bg-content/5 focus-visible:ring-2"
      >
        {children}
        {label}
      </button>
      {error !== null && (
        <span
          role="alert"
          className="max-w-xs px-2.5 py-1 text-xs text-content/70"
        >
          {failure} {error}
        </span>
      )}
    </>
  );
}
