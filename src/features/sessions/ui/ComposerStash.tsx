import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { CapturedDraft } from "../../../shared/lib/draftRestore";
import { hideKeys } from "../../../shared/lib/pastedKeys";
import { draftTextFits } from "../data/chatStateStore";
import {
  getComposerStash,
  getStashedMcpTags,
  setComposerMcpTags,
  setComposerStash,
} from "../model/draftCache";
import type { McpTag } from "../model/mcpPicker";
import type { Attachment } from "../model/session";

type Stash = { text: string; tags: McpTag[]; origin?: Set<CapturedDraft>; pasteError?: string };
type RejectedEdit = {
  text: string;
  files: Attachment[];
  borrowed: ReadonlySet<string>;
  tags: McpTag[];
  providerRewound: boolean;
};

// The box may have remounted by the time the provider rejects an edit.
const openBoxes = new Map<string, (previous: Stash | undefined, edit: RejectedEdit) => void>();

export function useComposerStash(
  sessionId: string | undefined,
  tags: McpTag[],
  origin: RefObject<Set<CapturedDraft> | undefined>,
  fill: (text: string, tags?: McpTag[]) => void,
  onError: (message: string) => void,
  restoreEdit: (edit: RejectedEdit) => void,
) {
  const [held, setHeld] = useState<Stash | undefined>(() => {
    if (!sessionId) return;
    const text = getComposerStash(sessionId);
    if (text) return { text, tags: getStashedMcpTags(sessionId) };
  });
  // A pending file read can outlive a click on Discard.
  const current = useRef(held);

  function restore(previous: Stash | undefined, edit: RejectedEdit) {
    if (previous) save({ ...previous, origin: origin.current });
    else if (origin.current?.size) save({ text: "", tags: [], origin: origin.current });
    restoreEdit(edit);
  }

  useLayoutEffect(() => {
    if (!sessionId) return;
    openBoxes.set(sessionId, restore);
    return () => {
      if (openBoxes.get(sessionId) === restore) openBoxes.delete(sessionId);
    };
  });

  function save(value?: Stash) {
    if (sessionId) setComposerStash(sessionId, value?.text, value?.tags);
    current.current = value;
    setHeld(value?.text ? value : undefined);
  }

  // Only the draft that received the paste can take its fallback text.
  // Ctrl+S can move it back and forth during the native clipboard read.
  function trackUri(capture: CapturedDraft, uri: string) {
    const source = origin.current ??= new Set<CapturedDraft>();
    source.add(capture);
    return (attached?: boolean, error?: string) => {
      source.delete(capture);
      if (origin.current === source) return true;
      const target = current.current;
      if (target?.origin !== source) return false;
      if (attached === undefined) {
        // The send waiting on this read may immediately restore the stash.
        if (error) current.current = { ...target, pasteError: error };
        return true;
      }
      const before = capture.value.slice(0, capture.start);
      const pasted = before + uri + capture.value.slice(capture.end);
      let text = target.text;
      if (attached) {
        if (text.startsWith(pasted)) text = capture.value + text.slice(pasted.length);
      } else if (!text.startsWith(pasted)) {
        text = text === capture.value ? pasted : text + uri;
      }
      if (text !== target.text) {
        if (draftTextFits(text)) save({ ...target, text });
        else onError("The pasted text is too long to stash.");
      }
      return false;
    };
  }

  function swap(typed: string, removedPrefix = 0) {
    // A stash outlives the message a key was put back for, so it holds
    // the marker, in memory as well as on disk. The caller has already
    // hidden keys put back by Undo, whose places only it knows.
    const text = hideKeys(typed).text;
    if (!draftTextFits(text)) {
      onError("This message is too long to stash.");
      return;
    }
    const previous = current.current;
    const pending = origin.current;
    if (removedPrefix && pending) {
      for (const capture of pending) {
        capture.value = capture.value.slice(removedPrefix);
        capture.start = Math.max(0, capture.start - removedPrefix);
        capture.end = Math.max(0, capture.end - removedPrefix);
      }
    }
    // Save before clearing the box, and fill before removing the last copy.
    if (text) save({ text, tags, origin: pending });
    fill(previous?.text ?? "", previous?.tags);
    origin.current = previous?.origin;
    if (!text) save(pending?.size ? { text, tags, origin: pending } : undefined);
  }

  function prepareSend() {
    const pasteError = current.current?.pasteError;
    const next = current.current?.text ? current.current : undefined;
    if (next && sessionId) setComposerMcpTags(sessionId, next.tags);
    if (current.current) save();
    return {
      pasteError,
      text: next?.text ?? "",
      tags: next?.tags ?? [],
      undo(edit?: RejectedEdit) {
        if (next && sessionId) setComposerMcpTags(sessionId, tags);
        if (edit) {
          const recover = sessionId ? openBoxes.get(sessionId) : undefined;
          (recover ?? restore)(next, edit);
        } else if (next) save(next);
      },
    };
  }

  return { held, discard: () => save(), trackUri, swap, prepareSend };
}

type Props = {
  text: string;
  disabled: boolean;
  onRestore: () => void;
  onDiscard: () => void;
};

const PREVIEW_LENGTH = 40;

export function StashChip({ text, disabled, onRestore, onDiscard }: Props) {
  // Allow two UTF-16 units per character without copying a long draft.
  const preview = Array.from(text.slice(0, PREVIEW_LENGTH * 2)).slice(0, PREVIEW_LENGTH).join("");
  const button = "shrink-0 rounded px-1.5 py-1 hover:bg-content/8 focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50";
  return (
    <div className="mb-1 flex w-fit max-w-full items-center gap-1 rounded-md bg-content/5 pr-1 pl-2 text-xs text-content">
      <span className="truncate text-content/75" aria-live="polite">
        Stashed: {preview}{text.length > preview.length ? "…" : ""}
      </span>
      <button type="button" disabled={disabled} className={button} onClick={onRestore}>Restore</button>
      <button type="button" disabled={disabled} className={button} onClick={onDiscard}>Discard</button>
    </div>
  );
}
