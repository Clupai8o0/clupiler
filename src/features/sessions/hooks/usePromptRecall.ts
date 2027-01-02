import { useCallback, useLayoutEffect, useRef, type KeyboardEvent } from "react";
import { hideKeys } from "../../../shared/lib/pastedKeys";
import { recallStep } from "../model/promptRecall";

export function usePromptRecall(draft: string, getPrompts?: () => string[]) {
  // Keep the same history while stepping, even if a queued turn starts.
  const current = useRef<{ prompts: string[]; at: number } | null>(null);
  const reset = useCallback(() => { current.current = null; }, []);
  const active = (text: string) => {
    const entry = current.current;
    return !!entry && entry.prompts[entry.at] === text;
  };
  useLayoutEffect(() => {
    if (!active(draft)) reset();
  }, [draft, reset]);

  function step(event: KeyboardEvent<HTMLTextAreaElement>, fill: (text: string) => void) {
    const { key, currentTarget: field } = event;
    if (!getPrompts || (key !== "ArrowUp" && key !== "ArrowDown")) return false;
    if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
    const older = key === "ArrowUp";
    const edge = older ? 0 : field.value.length;
    if (field.selectionStart !== edge || field.selectionEnd !== edge) return false;
    if (!active(field.value) && (!older || field.value)) return false;

    const entry = field.value ? current.current : null;
    const prompts = entry?.prompts ?? [...getPrompts()];
    const at = recallStep(prompts, entry?.at ?? null, older ? "older" : "newer");
    // The draft is saved to disk, so a key that was sent on purpose comes
    // back as its marker. Only the prompt shown is scanned. Send sets such
    // a key apart from any word it touches, so this scan finds it.
    if (at !== null) prompts[at] = hideKeys(prompts[at]).text;
    if (at === null && !entry) return false;
    event.preventDefault();
    current.current = at === null ? null : { prompts, at };
    const text = at === null ? "" : prompts[at];
    field.value = text;
    fill(text);
    // Stay at the start for another Up. At the oldest prompt, Down is next.
    const caret = older && at !== prompts.length - 1 ? 0 : text.length;
    field.setSelectionRange(caret, caret);
    return true;
  }

  return { step, active, reset };
}
