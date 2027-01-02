import { describe, expect, it } from "vitest";
import {
  BREAKER_SAMPLES,
  breakerCap,
  emptyBreaker,
  sampleBreaker,
  wakeBreaker,
  type BreakerSetting,
} from "./breaker";

const GB = 1024 ** 3;

function run(samples: Record<string, number>[], cap: number | null) {
  let state = emptyBreaker();
  const trips: { chatId: string; memoryBytes: number }[][] = [];
  for (const sample of samples) {
    const next = sampleBreaker(state, sample, cap);
    state = next.state;
    trips.push(next.trip);
  }
  return { state, trips };
}

describe("breakerCap", () => {
  it("is a share of the Mac's memory, or nothing when off", () => {
    const cases: [BreakerSetting, number | null][] = [
      ["quarter", 4 * GB],
      ["half", 8 * GB],
      ["three-quarters", 12 * GB],
      ["off", null],
    ];
    for (const [setting, cap] of cases) expect(breakerCap(16 * GB, setting)).toBe(cap);
  });

  it("is nothing when the Mac's memory is not known", () => {
    expect(breakerCap(0, "half")).toBeNull();
    expect(breakerCap(Number.NaN, "half")).toBeNull();
  });
});

describe("sampleBreaker", () => {
  it("needs three samples in a row", () => {
    expect(BREAKER_SAMPLES).toBe(3);
  });

  it("trips once when a chat stays over the cap for three samples in a row", () => {
    const { trips } = run([{ a: 9 * GB }, { a: 9 * GB }, { a: 10 * GB }, { a: 11 * GB }], 8 * GB);
    expect(trips).toEqual([[], [], [{ chatId: "a", memoryBytes: 10 * GB }], []]);
  });

  it("starts counting again after one sample at or under the cap", () => {
    const { trips } = run([{ a: 9 * GB }, { a: 9 * GB }, { a: 8 * GB }, { a: 9 * GB }, { a: 9 * GB }], 8 * GB);
    expect(trips.flat()).toEqual([]);
  });

  it("starts counting again for a chat missing from a sample", () => {
    const { trips } = run([{ a: 9 * GB }, { a: 9 * GB }, {}, { a: 9 * GB }, { a: 9 * GB }], 8 * GB);
    expect(trips.flat()).toEqual([]);
  });

  it("counts each chat by itself", () => {
    const { trips } = run(
      [{ a: 9 * GB, b: GB }, { a: 9 * GB, b: 9 * GB }, { a: 9 * GB, b: 9 * GB }, { a: GB, b: 9 * GB }],
      8 * GB,
    );
    expect(trips).toEqual([[], [], [{ chatId: "a", memoryBytes: 9 * GB }], [{ chatId: "b", memoryBytes: 9 * GB }]]);
  });

  it("does not trip a chat again until it is woken, even when it drops out of the samples in between", () => {
    let { state } = run([{ a: 9 * GB }, { a: 9 * GB }, { a: 9 * GB }], 8 * GB);
    for (const sample of [{}, { a: 9 * GB }, { a: 9 * GB }, { a: 9 * GB }, { a: 9 * GB }]) {
      const next = sampleBreaker(state, sample, 8 * GB);
      expect(next.trip).toEqual([]);
      state = next.state;
    }
    state = wakeBreaker(state, "a");
    const again = [{ a: 9 * GB }, { a: 9 * GB }, { a: 9 * GB }].map((sample) => {
      const next = sampleBreaker(state, sample, 8 * GB);
      state = next.state;
      return next.trip.length;
    });
    expect(again).toEqual([0, 0, 1]);
  });

  it("never trips and forgets its counts when there is no cap", () => {
    const { state, trips } = run([{ a: 99 * GB }, { a: 99 * GB }, { a: 99 * GB }, { a: 99 * GB }], null);
    expect(trips.flat()).toEqual([]);
    expect(state).toEqual(emptyBreaker());
  });

  it("does not change the state it was given", () => {
    const first = emptyBreaker();
    const second = sampleBreaker(first, { a: 9 * GB }, 8 * GB).state;
    sampleBreaker(second, { a: 9 * GB }, 8 * GB);
    expect(first).toEqual(emptyBreaker());
    expect(sampleBreaker(second, { a: 9 * GB }, 8 * GB).trip).toEqual([]);
  });

  it("leaves a chat that was never tripped alone when it is woken", () => {
    const state = sampleBreaker(emptyBreaker(), { a: 9 * GB }, 8 * GB).state;
    expect(wakeBreaker(state, "b")).toEqual(state);
  });
});
