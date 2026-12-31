// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newSession, type Session } from "../../sessions/model/session";
import type { SessionProgress } from "../model/types";
import { runProgressClock } from "../model/progress";
import { useProgressClock } from "./useProgressClock";

let root: Root;
let sessions: Session[];
let writes: { id: string; running: boolean }[];

function Probe()
{
  useProgressClock(sessions, (id, running) => {
    writes.push({ id, running });
    sessions = sessions.map((session) =>
      session.id === id
        ? { ...session, progress: runProgressClock(session.progress, running, Date.now()) }
        : session,
    );
  });
  return null;
}

function render(...next: Session[])
{
  sessions = next;
  act(() => root.render(createElement(Probe)));
}

function progress(overrides: Partial<SessionProgress> = {}): SessionProgress
{
  return {
    goals: [{ text: "One", estMs: 60_000, spentMs: 0, blockId: "b1" }],
    current: 0,
    ...overrides,
  };
}

function chat(id: string, extra: Partial<Session> = {}): Session
{
  return {
    ...newSession("claude", "/repo"),
    id,
    progress: progress(),
    ...extra,
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: 1_000, toFake: ["Date", "setTimeout", "clearTimeout"] });
  root = createRoot(document.createElement("div"));
  sessions = [];
  writes = [];
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useProgressClock", () => {
  it("starts while working and pauses when idle, adding pauses and resumes up", () => {
    render(chat("a", { busy: true }));
    expect(writes).toHaveLength(1);
    expect(sessions[0].progress?.since).toBe(1_000);

    render(...sessions);
    expect(writes).toHaveLength(1);

    vi.setSystemTime(1_500);
    render(...sessions.map((session) => ({ ...session, busy: false })));
    expect(writes).toHaveLength(2);
    expect(sessions[0].progress?.since).toBeUndefined();
    expect(sessions[0].progress?.goals[0].spentMs).toBe(500);

    render(...sessions);
    expect(writes).toHaveLength(2);

    vi.setSystemTime(2_000);
    render(...sessions.map((session) => ({ ...session, busy: true })));
    expect(writes).toHaveLength(3);
    expect(sessions[0].progress?.since).toBe(2_000);

    vi.setSystemTime(2_300);
    render(...sessions.map((session) => ({ ...session, busy: false })));
    expect(writes).toHaveLength(4);
    expect(sessions[0].progress?.goals[0].spentMs).toBe(800);
    expect(sessions[0].progress).not.toHaveProperty("since");
  });

  it("does not run while the session needs input, and pauses when it starts to", () => {
    const blocked = chat("a", {
      busy: true,
      blocks: [
        {
          id: "approval",
          role: "approval",
          text: "",
          approval: { requestId: 1 },
        } as Session["blocks"][number],
      ],
    });
    render(blocked);
    expect(writes).toEqual([]);
    expect(sessions[0].progress?.since).toBeUndefined();

    render(chat("b", { busy: true }));
    sessions = sessions.map((session) => (session.id === "a" ? blocked : session));
    render(...sessions);
    expect(writes.map((write) => write.id)).toEqual(["b"]);

    vi.setSystemTime(1_800);
    render(...sessions.map((session) =>
      session.id === "b" ? { ...session, blocks: blocked.blocks } : session,
    ));
    expect(writes.map((write) => write.id)).toEqual(["b", "b"]);
    expect(sessions.find((session) => session.id === "b")?.progress?.goals[0].spentMs).toBe(800);
    expect(sessions.find((session) => session.id === "b")?.progress?.since).toBeUndefined();
  });

  it("ignores a finished list, an idle paused chat and sessions without progress", () => {
    const finished = chat("done", {
      busy: true,
      progress: progress({ current: 1, endedAt: 900 }),
    });
    const idle = chat("idle", { busy: false });
    const none = { ...newSession("claude", "/repo"), id: "none", busy: true };
    render(finished, idle, none);
    expect(writes).toEqual([]);
    expect(sessions[0].progress).toBe(finished.progress);
    expect(sessions[1].progress).toBe(idle.progress);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("counts a helper agent's time, but not a command left running", () => {
    const job = { id: "j", description: "Dev server", startedAt: 1 };
    render(
      chat("shell", { jobs: [{ ...job, kind: "shell" }] }),
      chat("agent", { jobs: [{ ...job, kind: "agent" }] }),
    );
    expect(writes).toEqual([{ id: "agent", running: true }]);
  });

  it("only starts the working session among several", () => {
    render(chat("working", { busy: true }), chat("idle"));
    expect(writes.map((write) => write.id)).toEqual(["working"]);
    expect(sessions[0].progress?.since).toBe(1_000);
    expect(sessions[1].progress?.since).toBeUndefined();
  });
});
