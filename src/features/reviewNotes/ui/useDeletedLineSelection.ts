import { useEffect, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { EditorView } from "@codemirror/view";
import type { EditorSelectionTarget } from "../../files/ui/EditorSelectionMenu";

/**
 * Removed lines in the editor's git diff are drawn beside the text, not in it,
 * so the editor never reports a selection on them. The page's own selection does.
 */
export function useDeletedLineSelection(
  viewRef: RefObject<EditorView | null>,
  enabled: boolean,
  path: string,
  setTarget: Dispatch<SetStateAction<EditorSelectionTarget | null>>,
) {
  useEffect(() => {
    if (!enabled) {
      return;
    }
    const read = () => {
      const view = viewRef.current;
      const selection = window.getSelection();
      const widget = (node: Node | null | undefined) => {
        const element = node instanceof Element ? node : node?.parentElement;
        const line = element?.closest<HTMLElement>(".cm-gitDeletedLine");
        return line && view?.dom.contains(line) ? line : null;
      };
      const from = widget(selection?.anchorNode);
      if (!view || !selection?.rangeCount || selection.isCollapsed || !from) {
        // Leave the editor's own selections alone.
        setTarget((current) => (current?.deleted ? null : current));
        return;
      }
      const all = [...view.dom.querySelectorAll<HTMLElement>(".cm-gitDeletedLine")];
      const first = all.indexOf(from);
      const other = widget(selection.focusNode);
      const last = other ? all.indexOf(other) : first;
      const picked = all.slice(Math.min(first, last), Math.max(first, last) + 1);
      // A triple click, or a drag, can end at the very start of the next line.
      const range = selection.getRangeAt(0);
      const end = picked[picked.length - 1];
      if (picked.length > 1 && end.contains(range.endContainer)) {
        const reached = document.createRange();
        reached.selectNodeContents(end);
        reached.setEnd(range.endContainer, range.endOffset);
        if (!reached.toString()) {
          picked.pop();
        }
      }
      picked.length = Math.min(picked.length, 5);
      const startLine = Number(picked[0]?.dataset.oldLine);
      if (!Number.isFinite(startLine)) {
        return;
      }
      setTarget({
        path,
        startLine,
        endLine: Number(picked[picked.length - 1].dataset.oldLine),
        deleted: picked.map((line) => (line.textContent === "\u00a0" ? "" : (line.textContent ?? ""))),
        anchor: selection.getRangeAt(0).getBoundingClientRect(),
      });
    };
    document.addEventListener("selectionchange", read);
    document.addEventListener("pointerup", read);
    return () => {
      document.removeEventListener("selectionchange", read);
      document.removeEventListener("pointerup", read);
    };
  }, [viewRef, enabled, path, setTarget]);
}
