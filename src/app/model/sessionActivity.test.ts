import { describe, expect, it } from "vitest";
import { newSession, type Session } from "../../features/sessions/model/session";
import {
  activitySnapshot,
  sessionActivity,
  waitingHarnesses,
  workingHarnesses,
} from "./sessionActivity";

const run = { id: "r", route: "codex", task: "ask", startedAt: 0, expiresAt: 100 } as const;
const job = { id: "j", description: "Build", kind: "shell", startedAt: 0 } as const;
const agentJob = { id: "a", description: "Review", kind: "agent", startedAt: 0 } as const;

describe("working marks", () => {
  const session = { ...newSession("claude", "/repo"), busy: false };

  it("keeps shell work in working and waiting sets but not working harnesses", () => {
    const sessions: Session[] = [{ ...session, jobs: [job] }];
    const activity = sessionActivity(sessions, 99);
    expect(activity.workingIds).toEqual(new Set([session.id]));
    expect(activity.waitingIds).toEqual(new Set([session.id]));
    expect(activity.projectPaths).toEqual(["/repo"]);
    expect(activity.activeProjectPaths).toEqual([]);
    expect(workingHarnesses(sessions, new Map(), 99)).toEqual([]);
    expect(waitingHarnesses(sessions, new Map(), [], 99)).toEqual(["claude"]);
    expect(activity.turnIds.size).toBe(0);
  });

  it("keeps a live model run on working harnesses", () => {
    const sessions: Session[] = [{ ...session, modelRuns: [run] }];
    expect(sessionActivity(sessions, 99).waitingIds.size).toBe(0);
    expect(workingHarnesses(sessions, new Map(), 99)).toEqual(["claude"]);
    expect(waitingHarnesses(sessions, new Map(), [], 99)).toEqual([]);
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
    const { workingIds, projectPaths, turnIds, waitingIds } = sessionActivity(sessions, 1);
    expect(workingIds).toEqual(new Set([worker.id, "lead", codex.id, other.id]));
    expect(waitingIds).toEqual(new Set([worker.id, "lead"]));
    expect(projectPaths).toEqual(["/other", "/repo"]);
    expect(turnIds).toEqual(new Set([codex.id]));
    expect(workingHarnesses(sessions, new Map(), 1)).toEqual(["codex", "claude"]);
    expect(workingHarnesses(sessions, new Map([[worker.id, "approval"]]), 1))
      .toEqual(["codex", "claude"]);
  });

  it("marks a lead working when one worker is active and another only waits", () => {
    const waitingWorker = { ...session, id: "wait", orchestrationLeadId: "lead", jobs: [job] };
    const activeWorker = { ...session, id: "work", orchestrationLeadId: "lead", busy: true };
    const lead = { ...session, id: "lead" };
    const { waitingIds, workingIds } = sessionActivity([lead, waitingWorker, activeWorker], 0);
    expect(waitingIds.has("lead")).toBe(false);
    expect(workingIds.has("lead")).toBe(true);
  });

  it("marks a lead with its own command left as working while a worker is", () => {
    const lead = { ...session, id: "lead", jobs: [job] };
    const worker = { ...session, id: "work", orchestrationLeadId: "lead", busy: true };
    expect(sessionActivity([lead, worker], 0).waitingIds.size).toBe(0);
    const waitingWorker = { ...worker, busy: false, jobs: [job] };
    expect(sessionActivity([{ ...lead, jobs: [], busy: true }, waitingWorker], 0).waitingIds)
      .toEqual(new Set(["work"]));
  });

  it("asks the engine about its own chats, whose copy here can be behind", () => {
    const stale = { ...session, id: "phone" };
    expect(workingHarnesses([stale], new Map(), 1, new Map([["phone", true]]))).toEqual(["claude"]);
    expect(workingHarnesses([{ ...stale, busy: true }], new Map(), 1, new Map([["phone", false]]))).toEqual([]);
    expect(workingHarnesses([{ ...stale, busy: true }], new Map(), 1, new Map())).toEqual(["claude"]);
    expect(
      waitingHarnesses(
        [{ ...stale, jobs: [job] }],
        new Map(),
        [],
        1,
        new Map([["phone", false]]),
        new Map([["phone", true]]),
      ),
    ).toEqual(["claude"]);
  });

  it("treats agent work as working, not waiting", () => {
    const sessions = [{ ...session, jobs: [agentJob] }];
    expect(sessionActivity(sessions, 0).waitingIds.size).toBe(0);
    expect(workingHarnesses(sessions, new Map(), 0)).toEqual(["claude"]);
    expect(waitingHarnesses(sessions, new Map(), [], 0)).toEqual([]);
  });
});
