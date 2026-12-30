import { expect, it, vi } from "vitest";
import { diameter, drawWord, layout, reelRows, spring, wallRows } from "./poster";

it("matches the poster margins, caps and measured text space", () => {
  expect(diameter(400, 220)).toBe(88);
  expect(diameter(1600, 960)).toBe(190);
  expect(layout(800, 480, 70, 24, 140)).toEqual({
    dot: 130, top: 80, reel: { x: 20, y: 110, w: 760, h: 200 },
  });
  expect(layout(400, 480, 80, 25, 115).reel.w).toBe(372);
});

it("keeps six equal rows, shortened only beside Start", () => {
  const rows = wallRows(1000, 700, 72);
  expect(rows).toHaveLength(6);
  expect(rows[0]).toEqual({ x: 20, y: 86, w: 960, h: 100 });
  expect(rows[5]).toEqual({ x: 20, y: 586, w: 761, h: 100 });
});

it("wraps the neighbors and conserves height through a turn", () => {
  const box = { x: 0, y: 0, w: 500, h: 300 };
  const rows = reelRows(0, 4, box);
  expect(rows.map(row => row.index)).toEqual([3, 0, 1]);
  expect(rows[0].h / rows[1].h).toBeCloseTo(Math.exp(-2.3));
  expect(reelRows(-.5, 3, box).map(row => row.h)).toEqual([150, 150]);
  expect(reelRows(0, 1, box)).toEqual([{ ...box, index: 0 }]);
});

it("settles the time-adjusted spring exactly so frames stop", () => {
  expect(spring(0, 1, 16.7)).toBeCloseTo(.11);
  expect(spring(0, 1, 1000)).toBeCloseTo(1 - .89 ** 4);
  let position = -4;
  for (let i = 0; i < 100; i++) position = spring(position, 1, 16.7);
  expect(position).toBe(1);
});

it("fits ink bounds, splits narrow words and clips moving stripes", () => {
  const ctx = {
    measureText: () => ({ actualBoundingBoxLeft: -1, actualBoundingBoxRight: 51, actualBoundingBoxAscent: 42, actualBoundingBoxDescent: 8 }),
    scale: vi.fn(), fillText: vi.fn(), fillRect: vi.fn(), rect: vi.fn(), clip: vi.fn(),
    save: vi.fn(), restore: vi.fn(), beginPath: vi.fn(), translate: vi.fn(),
  };
  const paint = (fill: number) => drawWord(ctx as unknown as CanvasRenderingContext2D, "ask first",
    { x: 14, y: 50, w: 300, h: 208 }, "black", "pink", fill, true, 80);
  paint(.6);
  expect(ctx.scale).toHaveBeenCalledWith(6, 92 / 50);
  expect(ctx.fillText.mock.calls).toEqual([["ASK", -1, 42], ["FIRST", -1, 42]]);
  expect(ctx.rect).toHaveBeenCalledWith(11, 49, 306, 208);
  expect(ctx.fillRect).toHaveBeenCalledWith(11, 37, 306, 6);
  ctx.fillRect.mockClear();
  paint(1);
  expect(ctx.fillRect).not.toHaveBeenCalled();
});
