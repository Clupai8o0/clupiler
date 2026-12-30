// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "../model/session";
import { ARMED_RESUMES_KEY } from "../model/usageLimitResume";
import { createArmedResumeStore } from "./armedResumes";

vi.mock("../../../platform/errors/report", () => ({ report: vi.fn() }));

const armed = (id: string, at: number) =>
  ({ id, usageLimit: { resetsAt: at, resumeAtReset: true } }) as Session;
const disarmed = (id: string, at: number) =>
  ({ id, usageLimit: { resetsAt: at } }) as Session;
const shared = () => JSON.parse(localStorage.getItem(ARMED_RESUMES_KEY) ?? "{}");
const always = () => true;

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the shared list of chats set to resume at reset", () => {
  it("lists a chat when it is armed and drops it when that is cancelled", async () => {
    const store = createArmedResumeStore();
    expect(store.sync([armed("c", 500)])).toEqual({ c: 500 });
    await Promise.resolve();
    expect(shared()).toEqual({ c: 500 });
    expect(store.sync([disarmed("c", 500)])).toEqual({});
    await Promise.resolve();
    expect(shared()).toEqual({});
  });

  it("gives one reset to one window only", async () => {
    const a = createArmedResumeStore();
    const b = createArmedResumeStore();
    a.sync([armed("c", 500)]);
    b.sync([armed("c", 500)]);
    expect(await a.take("c", 500, always)).toBe(true);
    expect(shared()).toEqual({});
    expect(await b.take("c", 500, always)).toBe(false);
    expect(await a.take("c", 500, always)).toBe(false);
  });

  it("does not give out a reset the chat no longer waits for", async () => {
    const store = createArmedResumeStore();
    store.sync([armed("c", 500)]);
    expect(await store.take("c", 500, () => false)).toBe(false);
    expect(await store.take("c", 900, always)).toBe(false);
    expect(shared()).toEqual({ c: 500 });
  });

  it("the window that lost a reset cannot put it back", async () => {
    const a = createArmedResumeStore();
    const b = createArmedResumeStore();
    a.sync([armed("c", 500)]);
    b.sync([armed("c", 500)]);
    await a.take("c", 500, always);
    // The other window hears the change while its own copy still looks armed.
    b.refresh([armed("c", 500)], new Set());
    b.sync([armed("c", 500)]);
    await Promise.resolve();
    expect(shared()).toEqual({});
    expect(await b.take("c", 500, always)).toBe(false);
    // Its copy is then disarmed, so nothing is listed after a restart either.
    b.sync([disarmed("c", 500)]);
    await Promise.resolve();
    expect(createArmedResumeStore().sync([disarmed("c", 500)])).toEqual({});
    expect(shared()).toEqual({});
  });

  it("refuses a reset it could not take off the shared list", async () => {
    const a = createArmedResumeStore();
    a.sync([armed("c", 500)]);
    await Promise.resolve();
    expect(shared()).toEqual({ c: 500 });
    const real = localStorage;
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => real.getItem(key),
      setItem: () => {
        throw new Error("storage is full");
      },
    });
    // Another window could still take the same reset, so this one must not.
    expect(await a.take("c", 500, always)).toBe(false);
    expect(JSON.parse(real.getItem(ARMED_RESUMES_KEY) ?? "{}")).toEqual({ c: 500 });
  });

  it("still works in one window when there is no storage at all", async () => {
    const refuse = () => {
      throw new Error("no storage");
    };
    vi.stubGlobal("localStorage", { getItem: refuse, setItem: refuse });
    const store = createArmedResumeStore();
    expect(store.sync([armed("c", 500)])).toEqual({ c: 500 });
    expect(await store.take("c", 500, always)).toBe(true);
  });
});
