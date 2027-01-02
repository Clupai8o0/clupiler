import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { SessionSummary } from "../data/sessionStore";
import { SessionCardPreview } from "./SessionCardPreview";

/** Lets the pointer cross the gap into the peek without closing it. */
const PEEK_CLOSE_DELAY_MS = 120;

/**
 * The hover peek of one row. `blocked` holds it shut while the row's menu is
 * open or the row is being dragged.
 */
export function useSessionPeek(blocked: boolean) {
  const id = useId();
  const anchor = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const stay = useCallback(() => {
    if (closeTimer.current != null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);
  const close = useCallback(() => {
    stay();
    setOpen(false);
  }, [stay]);
  const show = () => {
    stay();
    if (!blocked) {
      setOpen(true);
    }
  };
  const leave = () => {
    stay();
    closeTimer.current = window.setTimeout(close, PEEK_CLOSE_DELAY_MS);
  };
  useEffect(() => stay, [stay]);
  useEffect(() => {
    if (blocked) {
      close();
    }
  }, [blocked, close]);
  return { id, anchor, open: open && !blocked, show, leave, close, stay };
}

export function SessionPeek({
  peek,
  session,
  status,
  modelName,
}: {
  peek: ReturnType<typeof useSessionPeek>;
  session: SessionSummary;
  status: ReactNode;
  modelName?: string;
}) {
  if (!peek.open || !peek.anchor.current) {
    return null;
  }
  return (
    <SessionCardPreview
      anchor={peek.anchor.current}
      id={peek.id}
      session={session}
      status={status}
      modelName={modelName}
      onClose={peek.close}
      onPointerEnter={peek.stay}
      onPointerLeave={peek.leave}
    />
  );
}

/** A row that is nothing but its content and a peek, such as a worker's. */
export function PeekRow({
  session,
  status,
  modelName,
  blocked,
  children,
}: {
  session: SessionSummary;
  status: ReactNode;
  modelName?: string;
  blocked: boolean;
  children: ReactNode;
}) {
  const peek = useSessionPeek(blocked);
  return (
    <div
      ref={peek.anchor}
      aria-describedby={peek.open ? peek.id : undefined}
      onPointerEnter={(event) => {
        if (event.pointerType !== "touch" && !event.buttons) {
          peek.show();
        }
      }}
      onPointerLeave={peek.leave}
      onPointerDownCapture={peek.close}
      onFocus={(event) => {
        if (event.target.matches(":focus-visible")) {
          peek.show();
        }
      }}
      onBlur={peek.close}
    >
      {children}
      <SessionPeek
        peek={peek}
        session={session}
        status={status}
        modelName={modelName}
      />
    </div>
  );
}
