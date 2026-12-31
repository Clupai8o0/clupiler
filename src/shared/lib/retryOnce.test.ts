import { describe, expect, it, vi } from "vitest";
import { retryOnce } from "./retryOnce";

describe("retryOnce", () => {
  it("returns the first result and does not run again when it works", async () => {
    const action = vi.fn(async () => "saved");
    expect(await retryOnce(action)).toBe("saved");
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("runs once more after a failure and returns that result", async () => {
    const action = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("disk busy"))
      .mockResolvedValueOnce("saved");
    expect(await retryOnce(action)).toBe("saved");
    expect(action).toHaveBeenCalledTimes(2);
  });

  it("throws the second failure and stops there", async () => {
    const action = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("first"))
      .mockRejectedValue(new Error("second"));
    await expect(retryOnce(action)).rejects.toThrow("second");
    expect(action).toHaveBeenCalledTimes(2);
  });

  it("treats an action that throws before it returns a promise as a failure too", async () => {
    let calls = 0;
    const action = (): Promise<string> => {
      calls += 1;
      if (calls === 1) {
        throw new Error("threw early");
      }
      return Promise.resolve("saved");
    };
    expect(await retryOnce(action)).toBe("saved");
    expect(calls).toBe(2);
  });
});
