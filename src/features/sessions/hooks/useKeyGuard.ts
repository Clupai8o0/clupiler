import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { findKeys, hideKeys, type KeyHit } from "../../../shared/lib/pastedKeys";
import { rememberSentKeys } from "../model/sentKeys";

export type KeyChoice = "hide" | "send";

type Paste = {
  original: string;
  masked: string;
  hits: KeyHit[];
  start: number;
  duplicate?: boolean;
  length?: number;
  file?: { id: string; remove: () => void };
};

type Restored = KeyHit & { value: string };

// A pasted value may complete an assignment already in the field, or
// the character before it may obscure its normal word boundary.
function pasteHits(next: string, start: number, added: string, hits = findKeys(added)) {
  const standalone = hits.map((hit) => ({
    ...hit, start: hit.start + start, end: hit.end + start,
  }));
  // A whole key from the clipboard keeps its own end: the word it was pasted
  // against is not part of it, and must not leave with it on Undo.
  const stop = start + added.length;
  const whole = standalone.some((hit) => hit.end === stop);
  return findKeys(next, standalone)
    .filter((hit) => hit.start < stop && hit.end > start)
    .map((hit) => (whole && hit.end > stop ? { ...hit, end: stop } : hit));
}

function inlinePaste(input: HTMLTextAreaElement, original: string, hits: KeyHit[]): Paste {
  // Keep only the span from the first key to the last. Surrounding edits
  // should survive Undo, including edits to the same pasted line.
  const from = hits[0].start;
  const to = hits[hits.length - 1].end;
  const range = original.slice(from, to);
  const relative = hits.map((hit) => ({ ...hit, start: hit.start - from, end: hit.end - from }));
  const masked = hideKeys(range, relative).text;
  const duplicate = input.value.includes(masked) ||
    original.slice(0, from).includes(masked) || original.slice(to).includes(masked);
  return { original: range, hits: relative, masked, start: from, duplicate };
}

type Options = {
  scope?: string;
  enabled?: boolean;
  resetToken?: number;
  onDraftChange?: (text: string) => void;
  onEdit?: (text: string) => void;
};

export function useKeyGuard(
  field: RefObject<HTMLTextAreaElement | null>,
  { scope, enabled, resetToken, onDraftChange, onEdit }: Options,
) {
  const [notice, setNotice] = useState<"hidden" | "confirm" | null>(null);
  const paste = useRef<Paste | null>(null);
  const fileRead = useRef(0);
  const restored = useRef<Restored[]>([]);
  const lastLength = useRef(0);
  const question = useRef<string | null>(null);
  const edit = useRef(onEdit);
  edit.current = onEdit;

  const replace = useCallback((input: HTMLTextAreaElement, text: string, start = 0, end = input.value.length) => {
    input.setRangeText(text, start, end, "end");
    input.setSelectionRange(start + text.length, start + text.length);
    // A controlled textarea needs its state updated in the same event.
    if (edit.current) edit.current(input.value);
    else input.dispatchEvent(new Event("input", { bubbles: true }));
  }, []);

  const clear = useCallback(() => {
    paste.current = null;
    question.current = null;
    restored.current = [];
    setNotice(null);
  }, []);

  // One textarea edit either leaves a restored range in place, shifts it
  // by the change in length, or replaces it. Check only those offsets, never
  // search the draft while typing. A changed key needs a fresh confirmation.
  const align = useCallback((text: string) => {
    const delta = text.length - lastLength.current;
    lastLength.current = text.length;
    if (!restored.current.length) return;
    // The caret ends at the new right edge of an edit. If identical keys
    // fit both positions, follow that edge and any preceding deleted range.
    const caret = field.current?.selectionStart ?? text.length;
    let previousEnd = 0;
    let removedBefore = false;
    restored.current = restored.current.filter((hit) => {
      const shifted = hit.start + delta;
      const same = hit.start >= previousEnd && text.startsWith(hit.value, hit.start);
      const moved = delta !== 0 && shifted >= previousEnd && text.startsWith(hit.value, shifted);
      if (!same && !moved) {
        removedBefore = true;
        return false;
      }
      if (moved && (!same || removedBefore || caret <= shifted)) {
        hit.start = shifted;
        hit.end += delta;
      }
      previousEnd = hit.end;
      return true;
    });
  }, [field]);

  const maskRestored = useCallback((text: string) => {
    align(text);
    return restored.current.length ? hideKeys(text, restored.current).text : text;
  }, [align]);

  const dismiss = useCallback(() => {
    // A tab can stay mounted while hidden. Put back only the restored keys.
    const input = field.current;
    const safe = maskRestored(input?.value ?? "");
    clear();
    if (input && input.value !== safe) replace(input, safe);
  }, [clear, field, maskRestored, replace]);
  useLayoutEffect(dismiss, [dismiss, scope, enabled, resetToken]);

  const keepFiles = useCallback((files: { id: string }[]) => {
    const file = paste.current?.file;
    if (file && !files.some((item) => item.id === file.id)) {
      paste.current = null;
      setNotice(null);
    }
  }, []);

  // Only splice the already known ranges. No key detection while typing.
  const draftChanged = useCallback((text: string) => {
    if (question.current !== null && question.current !== text) {
      question.current = null;
      setNotice(null);
    }
    const last = paste.current;
    if (last && last.start >= 0) {
      const delta = text.length - (last.length ?? text.length);
      last.length = text.length;
      if (text.length < last.masked.length || (last.duplicate && delta < 0)) {
        paste.current = null;
        setNotice(null);
      } else if (delta && !text.startsWith(last.masked, last.start) &&
        last.start + delta >= 0 && text.startsWith(last.masked, last.start + delta)) {
        last.start += delta;
      }
    }
    const safe = maskRestored(text);
    onDraftChange?.(safe);
  }, [maskRestored, onDraftChange]);

  function insert(text: string) {
    const input = field.current;
    if (!input || !text) return false;
    const { selectionStart: start, selectionEnd: end, value } = input;
    const added = text.replace(/\r\n?/g, "\n");
    const pending = paste.current;
    if (pending && pending.start >= 0 && added.includes(pending.masked)) {
      paste.current = null;
      setNotice(null);
    }
    const after = start + added.length;
    const next = value.slice(0, start) + added + value.slice(end);
    const hits = pasteHits(next, start, added);
    if (!hits.length) return false;
    // An unfinished key block runs to the end of the text. Hide only what
    // was pasted, never the words that were already after it.
    const tail = hits[hits.length - 1];
    if (tail.kind === "private key" && tail.end > after &&
      !/-----END [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)?-----$/.test(next.slice(tail.start, tail.end))) {
      tail.end = after;
    }
    const from = Math.min(start, hits[0].start);
    const to = Math.max(after, hits[hits.length - 1].end);
    const stop = end + to - after;
    const last = inlinePaste(input, next, hits);
    const masked = next.slice(from, last.start) + last.masked + next.slice(hits[hits.length - 1].end, to);
    question.current = null;
    paste.current = last;
    replace(input, masked, from, stop);
    setNotice("hidden");
    return true;
  }

  // The file always contains markers. Undo moves its contents into the
  // field, where a one-message exception doesn't require a plaintext file.
  function prepareFile(text: string) {
    const original = text.replace(/\r\n?/g, "\n");
    const hits = findKeys(original);
    if (!hits.length) return { text };
    const masked = hideKeys(original, hits).text;
    question.current = null;
    paste.current = { original, masked, hits, start: -1 };
    const read = ++fileRead.current;
    setNotice(null);
    return {
      text: masked,
      finish(file?: Paste["file"]) {
        if (read !== fileRead.current || paste.current?.start !== -1) return;
        if (!file) {
          paste.current = null;
          return;
        }
        paste.current.file = file;
        setNotice("hidden");
      },
    };
  }

  function insertFile(id: string, text: string) {
    const last = paste.current;
    // Re-evaluate at the current caret before discarding the attachment.
    // After dismiss only the masked file text is available.
    return insert(last?.file?.id === id ? last.original : text);
  }

  function undo() {
    const input = field.current;
    const last = paste.current;
    if (!input || !last) return;
    paste.current = null;
    setNotice(null);
    let { start } = last;
    const { original, masked } = last;
    let end = start + masked.length;
    if (last.file) {
      start = input.selectionStart;
      end = input.selectionEnd;
      last.file.remove();
    } else if (!input.value.startsWith(masked, start)) {
      // Do not overwrite edits or guess between two identical markers.
      if (last.duplicate) return;
      start = input.value.indexOf(masked);
      if (start < 0 || start !== input.value.lastIndexOf(masked)) return;
      end = start + masked.length;
    }
    const next = input.value.slice(0, start) + original + input.value.slice(end);
    align(next);
    const hits = last.file
      ? pasteHits(next, start, original, last.hits)
      : last.hits.map((hit) => ({ ...hit, start: start + hit.start, end: start + hit.end }));
    for (const hit of hits) {
      restored.current.push({
        ...hit,
        value: next.slice(hit.start, hit.end),
      });
    }
    restored.current.sort((a, b) => a.start - b.start);
    replace(input, original, start, end);
    input.focus();
  }

  function check(text: string, choice?: KeyChoice) {
    if (choice && question.current !== text) {
      question.current = null;
      setNotice(null);
      return null;
    }
    align(text);
    const allowed = new Map(restored.current.map(({ start, end }) => [start, end]));
    // A key put back by Undo keeps its known end. A rescan would take the
    // word typed against it as part of the key.
    const hits = findKeys(text, restored.current).map((hit) => {
      const end = allowed.get(hit.start);
      return end !== undefined && end < hit.end ? { ...hit, end } : hit;
    });
    if (!choice && hits.some(({ start, end }) => allowed.get(start) !== end)) {
      paste.current = null;
      question.current = text;
      setNotice("confirm");
      return null;
    }
    clear();
    if (!hits.length) return { text, masked: text };
    const masked = hideKeys(text, hits).text;
    // Even a rejected send must leave a safe draft and no reusable approval.
    if (field.current) replace(field.current, masked);
    if (choice !== "hide") rememberSentKeys(text, masked);
    return { text: choice === "hide" ? masked : text, masked };
  }

  return { notice, draftChanged, insert, prepareFile, insertFile, keepFiles, undo, dismiss, forget: clear, check, maskRestored };
}
