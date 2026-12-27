import { createContext, useContext, useEffect, useState } from "react";
import { Check, Terminal, X } from "../../../shared/ui/icons";

/** Types a command into the project's terminal; false when it could not. */
export type AddToTerminal = (command: string) => Promise<boolean>;

/** Set where a chat has a terminal on this computer to add to. */
export const AddToTerminalContext = createContext<AddToTerminal | null>(null);

const LABELS = {
  idle: "Add to terminal",
  added: "Added to terminal",
  failed: "Couldn't add to terminal",
} as const;

export function AddToTerminalButton({ command }: { command: string }) {
  const add = useContext(AddToTerminalContext);
  const [state, setState] = useState<keyof typeof LABELS>("idle");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (state === "idle") return;
    const timer = window.setTimeout(
      () => setState("idle"),
      state === "failed" ? 4000 : 1500,
    );
    return () => window.clearTimeout(timer);
  }, [state]);

  if (!add) return null;
  const Icon = state === "added" ? Check : state === "failed" ? X : Terminal;
  return (
    <button
      type="button"
      title={LABELS[state]}
      aria-label={LABELS[state]}
      aria-busy={busy || undefined}
      className="markdown-code-terminal"
      onClick={() => {
        if (busy) return;
        setBusy(true);
        void add(command)
          .catch(() => false)
          .then((added) => {
            setState(added ? "added" : "failed");
            setBusy(false);
          });
      }}
    >
      <Icon aria-hidden="true" />
    </button>
  );
}
