// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { KEEP_AWAKE_DEFAULT, keepAwakeMode, setKeepAwakeMode, wantsAwake } from "./keepAwake";

beforeEach(() => localStorage.clear());

describe("wantsAwake", () => {
  it("holds the Mac awake while a chat works", () => {
    expect(wantsAwake(1, "notSaving", false)).toBe(true);
    expect(wantsAwake(3, "always", false)).toBe(true);
  });

  it("lets go when nothing works", () => {
    expect(wantsAwake(0, "notSaving", false)).toBe(false);
    expect(wantsAwake(0, "always", true)).toBe(false);
  });

  it("stands down in power saving unless told to hold always", () => {
    expect(wantsAwake(2, "notSaving", true)).toBe(false);
    expect(wantsAwake(2, "always", true)).toBe(true);
  });

  it("never holds when turned off", () => {
    expect(wantsAwake(2, "never", false)).toBe(false);
  });
});

describe("the setting", () => {
  it("starts as 'not in power saving'", () => {
    expect(KEEP_AWAKE_DEFAULT).toBe("notSaving");
    expect(keepAwakeMode()).toBe("notSaving");
  });

  it("is remembered, and a value it does not know falls back to the default", () => {
    setKeepAwakeMode("never");
    expect(keepAwakeMode()).toBe("never");
    localStorage.setItem("monocode.keepAwake.v1", "sometimes");
    expect(keepAwakeMode()).toBe("notSaving");
  });
});
