import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

/** Rows drawn above and below what shows, so a flick never meets a blank. */
const SPARE = 12;

/** The rows [from, to) worth drawing for a list whose top sits `top` pixels
 * below the scroller's own top. */
export function rowsInView(
  top: number,
  viewHeight: number,
  count: number,
  rowHeight: number,
): [number, number] {
  const from = Math.floor(-top / rowHeight) - SPARE;
  const to = Math.ceil((viewHeight - top) / rowHeight) + SPARE;
  return [
    Math.min(count, Math.max(0, from)),
    Math.min(count, Math.max(0, to)),
  ];
}

/** Rows of one fixed height inside a scrolling listbox, drawing only those
 * near the visible part. */
export function RowWindow({
  count,
  rowHeight,
  active,
  children,
}: {
  count: number;
  rowHeight: number;
  /** Kept in view; -1 while the highlight is outside these rows. */
  active: number;
  children: (index: number) => ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [[from, to], setRange] = useState<[number, number]>([0, 0]);

  // Looked up from here rather than passed in: on the first draw a parent's
  // ref is still empty when this component measures.
  const place = useCallback(() => {
    const rows = root.current;
    const box = rows?.closest<HTMLElement>("[role=listbox]");
    return rows && box
      ? { box, top: rows.getBoundingClientRect().top - box.getBoundingClientRect().top }
      : null;
  }, []);

  const measure = useCallback(() => {
    const at = place();
    if (!at) {
      return;
    }
    const next = rowsInView(at.top, at.box.clientHeight, count, rowHeight);
    setRange((now) => (now[0] === next[0] && now[1] === next[1] ? now : next));
  }, [count, place, rowHeight]);

  useLayoutEffect(() => {
    const at = place();
    if (at && active >= 0) {
      const top = at.top + active * rowHeight;
      const over = top + rowHeight - at.box.clientHeight;
      if (top < 0) {
        at.box.scrollTop += top;
      } else if (over > 0) {
        at.box.scrollTop += over;
      }
    }
    measure();
  }, [active, measure, place, rowHeight]);

  useLayoutEffect(() => {
    const box = place()?.box;
    if (!box) {
      return;
    }
    box.addEventListener("scroll", measure, { passive: true });
    // Lists above this one change length, and the menu itself is resized.
    const resized = new ResizeObserver(measure);
    resized.observe(box);
    if (box.firstElementChild) {
      resized.observe(box.firstElementChild);
    }
    return () => {
      box.removeEventListener("scroll", measure);
      resized.disconnect();
    };
  }, [measure, place]);

  return (
    <div ref={root} style={{ height: count * rowHeight }}>
      <div style={{ paddingTop: Math.min(from, count) * rowHeight }}>
        {Array.from({ length: Math.max(0, Math.min(to, count) - from) }, (_, offset) =>
          children(from + offset),
        )}
      </div>
    </div>
  );
}
