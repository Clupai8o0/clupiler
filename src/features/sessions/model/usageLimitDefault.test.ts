// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import {
  armNewLimit,
  limitBlocksAutoHandoff,
  resumeAtResetDefault,
  setResumeAtResetDefault,
} from "./usageLimit";

beforeEach(() => localStorage.clear());

describe("the 'resume at reset' default", () => {
  it("is on until the person turns it off", () => {
    expect(resumeAtResetDefault()).toBe(true);
    setResumeAtResetDefault(false);
    expect(resumeAtResetDefault()).toBe(false);
  });
});

describe("armNewLimit", () => {
  const local = { remote: false, defaultOn: true };

  it("arms a new limit and marks that the app did it", () => {
    expect(armNewLimit({ resetsAt: 5_000 }, local)).toEqual({
      resetsAt: 5_000,
      resumeAtReset: true,
      armedByDefault: true,
    });
  });

  it("arms a limit whose reset time is not known yet", () => {
    expect(armNewLimit({}, local)).toEqual({ resumeAtReset: true, armedByDefault: true });
  });

  it("leaves it alone when the default is off", () => {
    expect(armNewLimit({ resetsAt: 5_000 }, { ...local, defaultOn: false })).toEqual({ resetsAt: 5_000 });
  });

  it("leaves a remote chat alone: its host has no timer", () => {
    expect(armNewLimit({ resetsAt: 5_000 }, { ...local, remote: true })).toEqual({ resetsAt: 5_000 });
  });

  it("never overrides a choice already made on the chat", () => {
    const off = { resetsAt: 5_000, resumeAtReset: false };
    expect(armNewLimit(off, local)).toBe(off);
    const on = { resetsAt: 5_000, resumeAtReset: true };
    expect(armNewLimit(on, local)).toBe(on);
  });
});

describe("limitBlocksAutoHandoff", () => {
  it("holds a chat the person armed: they chose to wait", () => {
    expect(limitBlocksAutoHandoff({ resumeAtReset: true })).toBe(true);
  });

  it("lets 'continue elsewhere' move a chat only the default armed", () => {
    expect(limitBlocksAutoHandoff({ resumeAtReset: true, armedByDefault: true })).toBe(false);
  });

  it("does not hold a chat that is not armed", () => {
    expect(limitBlocksAutoHandoff({})).toBe(false);
    expect(limitBlocksAutoHandoff(undefined)).toBe(false);
  });
});
