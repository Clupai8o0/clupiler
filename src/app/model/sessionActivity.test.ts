import { describe, expect, it } from "vitest";
import { newSession, type Session } from "../../features/sessions/model/session";
import { activitySnapshot, sessionActivity, workingHarnesses } from "./sessionActivity";

const run = { id: "r", route: "codex", task: "ask", startedAt: 0, expiresAt: 100 } as const;
const job = { id: "j", description: "Build", kind: "shell", startedAt: 0 } as const;

describe("working marks", () => {
  const session = { ...newSession("claude", "/repo"), busy: false };

  it.each<[string, Partial<Session>]>([
    ["one job", { jobs: [job] }],
    ["one live model run", { modelRuns: [run] }],
  ])("keeps all three marks after a turn with %s left", (_, work) => {
    const sessions: Session[] = [{ ...session, ...work }];
    const { workingIds, projectPaths, turnIds } = sessionActivity(sessions, 99);
    expect(workingIds).toEqual(new Set([session.id]));
    expect(projectPaths).toEqual(["/repo"]);
    expect(workingHarnesses(sessions, new Map(), 99)).toEqual(["claude"]);
    expect(turnIds.size).toBe(0);
  });

  it("includes detached work once and prefers the attached chat after a run ends", () => {
    const detached = { ...session, id: "other", modelRuns: [run] };
    const snapshot = activitySnapshot([session], [
      { ...session, modelRuns: [run] },
      detached,
    ].values());
    expect(sessionActivity(snapshot, 99).workingIds).toEqual(new Set(["other"]));
    expect(sessionActivity(snapshot, 100).workingIds.size).toBe(0);
  });

  it("drops all three marks when the last run expires", () => {
    const sessions = [{ ...session, modelRuns: [run] }];
    const { workingIds, projectPaths } = sessionActivity(sessions, 100);
    expect(workingIds.size).toBe(0);
    expect(projectPaths).toEqual([]);
    expect(workingHarnesses(sessions, new Map(), 100)).toEqual([]);
  });

  it("includes leads, skips hidden projects and preserves tab priority and order", () => {
    const worker = { ...session, orchestrationLeadId: "lead", jobs: [job], ephemeral: true };
    const codex = { ...newSession("codex", "/other"), busy: true };
    const other = { ...session, id: "other", modelRuns: [run] };
    const sessions = [worker, codex, other];
    const { workingIds, projectPaths, turnIds } = sessionActivity(sessions, 1);
    expect(workingIds).toEqual(new Set([worker.id, "lead", codex.id, other.id]));
    expect(projectPaths).toEqual(["/other", "/repo"]);
    expect(turnIds).toEqual(new Set([codex.id]));
    expect(workingHarnesses(sessions, new Map(), 1)).toEqual(["claude", "codex"]);
    expect(workingHarnesses(sessions, new Map([[worker.id, "approval"]]), 1))
      .toEqual(["codex", "claude"]);
  });

  it("asks the engine about its own chats, whose copy here can be behind", () => {
    const stale = { ...session, id: "phone" };
    expect(workingHarnesses([stale], new Map(), 1, new Map([["phone", true]]))).toEqual(["claude"]);
    expect(workingHarnesses([{ ...stale, busy: true }], new Map(), 1, new Map([["phone", false]]))).toEqual([]);
    expect(workingHarnesses([{ ...stale, busy: true }], new Map(), 1, new Map())).toEqual(["claude"]);
  });
});
