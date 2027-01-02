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

/** Selecting text inside offers a note on the plan. `visible` is false while its tab or chat is hidden. */
export function PlanNotes({
  markdown,
  visible = true,
  children,
}: {
  markdown: string;
  visible?: boolean;
  children: ReactNode;
}) {
  const chat = useReviewChat();
  const chatId = chat?.chatId;
  const root = useRef<HTMLDivElement>(null);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [noting, setNoting] = useState<Picked | null>(null);
  const enabled = !!chat && visible;

  // The menu and the box float over the whole window, so they would stay up
  // over another tab or chat, and a note written there would go to this one.
  useEffect(() => {
    if (!enabled) {
      setPicked(null);
      setNoting(null);
    }
  }, [enabled, chatId]);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    let dragging = false;
    const read = () => {
      const selection = window.getSelection();
      const plan = root.current;
      const inside = (node: Node | null) => !!node && !!plan?.contains(node);
      if (!plan || !selection?.rangeCount || selection.isCollapsed) {
        setPicked(null);
        return;
      }
      // A triple click can end the selection at the start of what comes after
      // the plan. That picks no text out there, so it still counts.
      const whole = selection.getRangeAt(0);
      const range = whole.cloneRange();
      if (!inside(range.startContainer) && !inside(range.endContainer)) {
        // All of it is somewhere else, even if it reads the same as this plan.
        setPicked(null);
        return;
      }
      // A range's text and the selection's differ inside a plan (line breaks,
      // a code block's hidden label), so they are never compared. Only the
      // part that lies outside the plan is read: it must hold no text.
      const outside: Range[] = [];
      if (!inside(range.startContainer)) {
        const before = whole.cloneRange();
        before.setEnd(plan, 0);
        outside.push(before);
        range.setStart(plan, 0);
      }
      if (!inside(range.endContainer)) {
        const after = whole.cloneRange();
        after.setStart(plan, plan.childNodes.length);
        outside.push(after);
        range.setEnd(plan, plan.childNodes.length);
      }
      const text = selection.toString().trim();
      if (!text || outside.some((part) => part.toString().trim())) {
        setPicked(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      setPicked(rect.width || rect.height ? { text, rect } : null);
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

  // A heading with only a picture in it has no words.
  const title = planTitle(markdown) || "Plan";
  return (
    <div ref={root} className="contents">
      {children}
      {chat && visible && picked && !noting ? (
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
      {chat && visible && noting ? (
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
