import { useEffect, useRef, useState, type ReactNode } from "react";
import { MessageSquarePlus } from "../../../shared/ui/icons";
import { Popover } from "../../../shared/ui/Popover";
import { planTitle } from "../../sessions/model/plan";
import { addTrayNote } from "../model/noteTray";
import { cutQuote } from "../model/noteText";
import { planLineOf } from "../model/reviewNotes";
import { NoteBox } from "./NoteBox";
import { useReviewChat } from "./ReviewChat";

type Picked = { text: string; rect: DOMRect };

/** Selecting text inside offers a note on the plan. */
export function PlanNotes({ markdown, children }: { markdown: string; children: ReactNode }) {
  const chat = useReviewChat();
  const root = useRef<HTMLDivElement>(null);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [noting, setNoting] = useState<Picked | null>(null);
  const enabled = !!chat;

  useEffect(() => {
    if (!enabled) {
      return;
    }
    let dragging = false;
    const read = () => {
      const selection = window.getSelection();
      const inside = (node: Node | null) => !!node && !!root.current?.contains(node);
      if (!selection?.rangeCount || selection.isCollapsed || !inside(selection.anchorNode) || !inside(selection.focusNode)) {
        setPicked(null);
        return;
      }
      const text = selection.toString().trim();
      const rect = selection.getRangeAt(0).getBoundingClientRect();
      setPicked(text && (rect.width || rect.height) ? { text, rect } : null);
    };
    const down = (event: PointerEvent) => {
      dragging = event.target instanceof Node && !!root.current?.contains(event.target);
    };
    const up = () => {
      if (dragging) {
        dragging = false;
        read();
      }
    };
    const changed = () => {
      if (!dragging) {
        read();
      }
    };
    // Scrolling or resizing moves the text out from under the menu.
    const drop = () => setPicked(null);
    document.addEventListener("pointerdown", down);
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", up);
    document.addEventListener("selectionchange", changed);
    window.addEventListener("scroll", drop, true);
    window.addEventListener("resize", drop);
    return () => {
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointercancel", up);
      document.removeEventListener("selectionchange", changed);
      window.removeEventListener("scroll", drop, true);
      window.removeEventListener("resize", drop);
    };
  }, [enabled]);

  const title = planTitle(markdown);
  return (
    <div ref={root} className="contents">
      {children}
      {chat && picked && !noting ? (
        <Popover
          anchor={picked.rect}
          side="top"
          align="center"
          onDismiss={(reason) => {
            if (reason === "escape") {
              window.getSelection()?.removeAllRanges();
            }
            setPicked(null);
          }}
          role="toolbar"
          aria-label="Selected plan text actions"
          className="p-1"
        >
          <button
            type="button"
            data-plan-note=""
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              setNoting(picked);
              setPicked(null);
            }}
            className="flex h-8 w-full items-center gap-2 whitespace-nowrap rounded-lg px-2.5 font-sans text-[13px] leading-none text-content outline-none ring-accent/40 hover:bg-content/5 focus-visible:ring-2"
          >
            <MessageSquarePlus aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
            Add note
          </button>
        </Popover>
      ) : null}
      {chat && noting ? (
        <NoteBox
          anchor={noting.rect}
          side="bottom"
          location={title}
          label={`Note on plan ${title}`}
          onSubmit={(body) =>
            !!addTrayNote(
              chat.chatId,
              { kind: "plan", title, line: planLineOf(markdown, noting.text), quote: cutQuote(noting.text) },
              body,
            )
          }
          onDismiss={() => setNoting(null)}
        />
      ) : null}
    </div>
  );
}
