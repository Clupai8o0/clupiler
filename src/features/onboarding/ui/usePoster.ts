import { useLayoutEffect, useRef, type RefObject } from "react";
import { fill, parts, type Word } from "../model/setupSentence";
import { clamp, diameter, drawWord, INK, layout, reelRows, spring, wallRows, wrap, type Box } from "./poster";

// The pointer and the spring can move between words without re-rendering the chat.
export function usePoster(stage: RefObject<HTMLDivElement | null>, at: number, words: Word[], index: number,
  calm: boolean, pick: (index: number) => void, activate: () => void) {
  const latest = useRef({ words, index, pick, activate });
  const redraw = useRef<() => void>(() => {});
  const signature = JSON.stringify(words.map(word => [word.name, word.state]));
  useLayoutEffect(() => {
    latest.current = { words, index, pick, activate };
  });

  useLayoutEffect(() => {
    const root = stage.current!;
    const canvas = root.querySelector("canvas")!;
    const ctx = canvas.getContext("2d");
    const para = root.querySelector<HTMLElement>(".para")!;
    const dot = root.querySelector<HTMLElement>(".dot")!;
    const reel = root.querySelector<HTMLElement>(".reel");
    const lead = root.querySelector<HTMLElement>(".lead");
    const foot = root.querySelector<HTMLElement>(".said");
    const lines = root.querySelectorAll<HTMLElement>(".line");
    let width = 0, height = 0, drawn = performance.now(), frame = 0;
    let rows: Box[] = [];
    let target = latest.current.index;
    let position = calm || !reel || latest.current.words.length < 2
      ? target : target - Math.max(3, latest.current.words.length);
    let paints = latest.current.words.map(word => ({
      name: word.name, from: fill[word.state], to: fill[word.state], start: 0, duration: 0,
    }));

    const draw = (now: number) => {
      frame = 0;
      if (!ctx || !width || !height) return;
      ctx.clearRect(0, 0, width, height);
      position = calm ? target : spring(position, target, now - drawn);
      drawn = now;
      let moving = position !== target;
      const paint = (i: number, box: Box) => {
        const p = paints[i];
        const t = p.duration ? clamp((now - p.start) / p.duration, 0, 1) : 1;
        if (t < 1) moving = true;
        drawWord(ctx, p.name, box, reel ? INK : parts[i].bg, reel ? parts[at].bg : INK,
          p.from + (p.to - p.from) * t, !!reel && width < 640, t < 1 ? now : 0);
      };
      if (reel) {
        for (const row of reelRows(position, paints.length, rows[0])) {
          if (row.h > 5) paint(row.index, row);
        }
      } else {
        rows.forEach((row, i) => paint(i, row));
      }
      if (moving) frame = requestAnimationFrame(draw);
    };
    const wake = () => {
      if (!frame) frame = requestAnimationFrame(draw);
    };
    const size = () => {
      width = root.clientWidth;
      height = root.clientHeight;
      const d = Math.min(window.devicePixelRatio || 1, 2);
      const dotSize = diameter(width, height);
      dot.style.width = dot.style.height = dotSize + "px";
      const bottom = para.offsetTop + para.offsetHeight;
      if (reel && lead && foot) {
        foot.style.right = dotSize + 30 + "px";
        const box = layout(width, height, bottom, lead.offsetHeight, foot.offsetHeight);
        // At high zoom let the stage scroll instead of losing the controls.
        const min = box.reel.y + 96 + foot.offsetHeight + 30;
        root.style.minHeight = min + "px";
        height = root.clientHeight;
        const result = layout(width, height, bottom, lead.offsetHeight, foot.offsetHeight);
        lead.style.top = result.top + "px";
        lead.style.left = result.reel.x + "px";
        reel.style.top = result.reel.y + "px";
        reel.style.height = result.reel.h + "px";
        rows = [result.reel];
      } else {
        root.style.minHeight = bottom + 6 * 44 + 28 + "px";
        height = root.clientHeight;
        rows = wallRows(width, height, bottom);
        lines.forEach((button, i) => {
          const row = rows[i];
          button.style.top = row.y + "px";
          button.style.height = row.h + "px";
          button.style.width = row.x + row.w + 4 + "px";
        });
      }
      if (canvas.width !== width * d || canvas.height !== height * d) {
        canvas.width = width * d;
        canvas.height = height * d;
      }
      ctx?.setTransform(d, 0, 0, d, 0, 0);
      wake();
    };
    redraw.current = () => {
      const { words, index } = latest.current;
      if (wrap(Math.round(target), words.length) !== index || words.length !== paints.length) {
        target = position = index;
      }
      const now = performance.now();
      paints = words.map((word, i) => {
        const old = paints[i];
        const to = fill[word.state];
        if (old?.name === word.name && old.to === to) return old;
        const from = old && (old.name === word.name || at === 1) ? old.to : to;
        return { name: word.name, from, to, start: now,
          duration: calm || from >= to ? 0 : at === 0 ? 900 : at === 4 ? 1000 : 700 };
      });
      size();
    };
    const observer = new ResizeObserver(size);
    observer.observe(root);
    observer.observe(para);
    if (foot) observer.observe(foot);
    window.addEventListener("resize", size);

    let y: number | null = null, moved = 0, last = 0, velocity = 0, timer = 0;
    const snap = () => {
      clearTimeout(timer);
      target = Math.round(target);
      latest.current.pick(wrap(target, paints.length));
      wake();
    };
    const down = (event: PointerEvent) => {
      if (y !== null || root.inert || event.button !== 0) return;
      clearTimeout(timer);
      reel?.setPointerCapture(event.pointerId);
      y = event.clientY;
      moved = velocity = 0;
      last = performance.now();
    };
    const move = (event: PointerEvent) => {
      if (y === null) return;
      const delta = event.clientY - y;
      y = event.clientY;
      moved += Math.abs(delta);
      if (paints.length < 2) return;
      const now = performance.now();
      const step = -delta / (rows[0].h * .5);
      target += step;
      velocity = step / Math.max(now - last, 8) * 120;
      last = now;
      wake();
    };
    const up = () => {
      if (y === null) return;
      y = null;
      if (paints.length < 2) {
        if (moved < 6) latest.current.activate();
        return;
      }
      target = moved < 6 ? Math.round(target) + 1 : target + clamp(velocity, -2, 2) * .6;
      snap();
    };
    const cancel = () => {
      if (y !== null) {
        y = null;
        snap();
      }
    };
    const wheel = (event: WheelEvent) => {
      if (paints.length < 2 || root.inert || event.ctrlKey) return;
      event.preventDefault();
      target += clamp(event.deltaY, -60, 60) / 280;
      clearTimeout(timer);
      timer = window.setTimeout(snap, 130);
      wake();
    };
    const key = (event: KeyboardEvent) => {
      if (root.inert) return;
      if (paints.length > 1 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault();
        target = Math.round(target) + (event.key === "ArrowDown" ? 1 : -1);
        snap();
      } else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        latest.current.activate();
      }
    };
    reel?.addEventListener("pointerdown", down);
    reel?.addEventListener("pointermove", move);
    reel?.addEventListener("pointerup", up);
    reel?.addEventListener("pointercancel", cancel);
    reel?.addEventListener("wheel", wheel, { passive: false });
    reel?.addEventListener("keydown", key);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      observer.disconnect();
      window.removeEventListener("resize", size);
      reel?.removeEventListener("pointerdown", down);
      reel?.removeEventListener("pointermove", move);
      reel?.removeEventListener("pointerup", up);
      reel?.removeEventListener("pointercancel", cancel);
      reel?.removeEventListener("wheel", wheel);
      reel?.removeEventListener("keydown", key);
    };
  }, [at, calm, stage]);

  useLayoutEffect(() => redraw.current(), [at, calm, signature, index]);
}
