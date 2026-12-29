import { describe, expect, it } from "vitest";
import { rowsInView } from "./RowWindow";

describe("rowsInView", () => {
  it("draws the visible rows and a few either side", () => {
    // 3,200 px scrolled past, in a 400 px tall list of 32 px rows.
    expect(rowsInView(-3_200, 400, 1_000, 32)).toEqual([88, 125]);
  });

  it("stays inside the list at both ends", () => {
    expect(rowsInView(0, 400, 1_000, 32)).toEqual([0, 25]);
    expect(rowsInView(-31_600, 400, 1_000, 32)).toEqual([975, 1_000]);
    expect(rowsInView(0, 400, 3, 32)).toEqual([0, 3]);
  });

  it("draws nothing for a group far above or below", () => {
    const [from, to] = rowsInView(5_000, 400, 50, 32);
    expect(to - from).toBeLessThanOrEqual(0);
    expect(rowsInView(-9_000, 400, 50, 32)).toEqual([50, 50]);
  });
});
