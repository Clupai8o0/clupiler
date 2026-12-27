// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import {
  AGAIN_CHOICES,
  AGAIN_MS_KEY,
  loadAgainDelay,
  saveAgainDelay,
} from "./againDelay";
import { NEEDS_AGAIN_MS } from "./needsYou";

describe("alert again delay", () => {
  beforeEach(() => localStorage.clear());

  it("waits five minutes until something else is chosen", () => {
    expect(loadAgainDelay()).toBe(NEEDS_AGAIN_MS);
    localStorage.setItem(AGAIN_MS_KEY, "nonsense");
    expect(loadAgainDelay()).toBe(NEEDS_AGAIN_MS);
    localStorage.setItem(AGAIN_MS_KEY, "0");
    expect(loadAgainDelay()).toBe(NEEDS_AGAIN_MS);
  });

  it("keeps every choice, and never", () => {
    for (const choice of AGAIN_CHOICES) {
      saveAgainDelay(choice);
      expect(loadAgainDelay()).toBe(choice);
    }
    expect(AGAIN_CHOICES).toContain(Infinity);
  });
});
