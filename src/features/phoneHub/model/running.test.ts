import { describe, expect, it } from "vitest";
import type { AgentJob, Block, Session } from "../../sessions/model/session";
import { ClaudeJobs } from "../../../integrations/harness/providers/claude/claudeJobs";
import { buildEntry, needsContent, pickSessions } from "./phoneHub";
import { applyBackgroundSummary, runningWork, runningWorkSignature, runningWorkWaiting } from "./running";

const row = {
  id: "s", cwd: "/work", title: "Build", harness: "codex" as const, model: "test",
  runtimeMode: "supervised" as const, createdAt: 100, updatedAt: 100,
};
const job: AgentJob = { id: "a", kind: "agent", description: "Review", startedAt: 120 };
const agent = (callId: string): Block => ({
  role: "tool", text: "Task: Review. Full brief", id: "block-" + callId, startedAt: 110,
  tool: { kind: "agent", status: "in_progress", callId, detail: "private output" },
});
const session: Session = { ...row, modelSettings: {}, blocks: [{ id: "q", role: "user", text: "build" }] };

describe("running work on a phone", () => {
  it("includes only the current provider turn's calls after a finished prompt", () => {
    const chat = {
      row, session: { ...session, blocks: [
        { ...session.blocks[0], durationMs: 10 }, agent("old"), { ...agent("new"), startedAt: 150 },
      ] },
      runtime: { revision: 2, phase: "running" as const, turn: { seq: 2, origin: "job" as const, startedAt: 140 } },
    };
    expect(buildEntry(chat, true).content!.session.running?.map(r => r.id)).toEqual(["new"]);
  });

  it("merges only matching ids, ignores settled turns and keeps pending calls across steers", () => {
    const busy: Session = {
      ...session, jobs: [job, job], busy: true,
      blocks: [
        agent("old"), ...session.blocks, agent("a"), agent("b"),
        { role: "user", id: "join", sentAt: 130, text: "also this" },
        { ...agent("wait"), approval: { requestId: 1 } },
        { ...agent("done"), tool: { kind: "agent", status: "completed" } },
        { ...agent("failed"), tool: { kind: "agent", status: "error" } },
        { ...agent("shell"), text: "Shell", tool: { kind: "execute", status: "running" } },
        ...Array.from({ length: 70 }, (_, i): Block => ({ role: "assistant", text: "…", id: String(i) })),
      ],
    };
    const live = buildEntry({ row, session: busy }, true);
    expect(live.content!.session.running).toEqual([
      { id: "a", name: "Review", kind: "agent", startedAt: 120, harness: "codex" },
      { id: "b", name: "Review.", kind: "agent", startedAt: 110, harness: "codex" },
    ]);
    expect(live.content!.session.blocks.map(b => b.id)).not.toContain("block-b");
    expect(live.content!.session.blocks[0].id).toBe("block-wait");
    expect(live.content!.session.jobs).toBeUndefined();
    const idle = { row, session: { ...busy, busy: false } };
    expect(needsContent(idle, live, new Set())).toBe(true);
    const retained = buildEntry(idle, true);
    expect(retained.content!.session.running?.map(r => r.id)).toEqual(["a"]);
    expect(needsContent({ row, session }, retained, new Set())).toBe(true);
    expect(needsContent({ row }, retained, new Set())).toBe(true);
    expect(buildEntry({ row, session }, true).content!.session.running).toBeUndefined();
    expect(pickSessions([{ row, session: { ...busy, worktreeCwd: "/Users/me/Documents/projects/upwork/p" } }], 100)).toEqual([]);
  });

  it("preserves Claude's distinct task and tool ids through backgrounding and full list updates", () => {
    const jobs = new ClaudeJobs(() => {}, () => {});
    jobs.handle({ type: "system", subtype: "task_started", task_id: "t", tool_use_id: "u", task_type: "local_agent" });
    jobs.handle({ type: "system", subtype: "task_updated", task_id: "t", patch: { is_backgrounded: true } });
    const chat = { ...session, blocks: [agent("u"), agent("second")] };
    const ids = () => runningWork(chat, true, jobs.snapshot())?.map(r => r.id);
    expect(ids()).toEqual(["t", "second"]);
    jobs.handle({ type: "system", subtype: "background_tasks_changed",
      tasks: [{ task_id: "t", task_type: "local_agent", description: "Review" }] });
    expect(ids()).toEqual(["t", "second"]);
    jobs.clear();
    expect(runningWork(chat, false, jobs.snapshot())).toBeUndefined();
  });

  it("shares one safe id space and 50 slots across jobs, model runs and pending calls", () => {
    const run = { id: "r", route: "agy:claude-opus-5-5-high", task: "build" as const, startedAt: 110, expiresAt: Date.now() + 60_000 };
    const chat = { ...session, blocks: [...session.blocks, agent("r")], modelRuns: [
      ...["a", "a/b", "a\\b", "a\nb", "a\rb", "", run.route].map(id => ({ ...run, id })),
      { ...run, id: "gone", expiresAt: Date.now() },
      run, run, { ...run, id: "unknown", route: "kimi:kimi-k3" },
    ] };
    const rows = runningWork(chat, true, [job, { ...job, id: "s", kind: "shell" }, { ...job, id: "o", kind: "other" }])!;
    expect(rows).toStrictEqual([
      { id: "a", name: "Review", kind: "agent", startedAt: 120, harness: "codex" },
      { id: "s", name: "Review", kind: "shell", startedAt: 120 },
      { id: "o", name: "Review", kind: "other", startedAt: 120 },
      { id: "r", name: "Claude Opus 5.5", kind: "agent", startedAt: 110, harness: "claude", task: "build" },
      { id: "unknown", name: "Kimi K3", kind: "agent", startedAt: 110, task: "build" },
    ]);
    const jobs = Array.from({ length: 49 }, (_, i) => ({ ...job, id: String(i) }));
    expect(runningWork(chat, true, jobs)).toHaveLength(50);
    const aliased = runningWork(chat, true, [{ ...job, callId: run.id }]);
    expect(aliased?.map(row => row.id)).toEqual(["a", "r", "unknown"]);
  });

  it("bounds names and counts, with no output or file paths", () => {
    const jobs = Array.from({ length: 51 }, (_, i) => ({
      ...job, id: String(i), description: i ? "x".repeat(130) : "Build /private/secret C:\\home\\me\noutput",
    }));
    const rows = runningWork(session, false, jobs)!;
    expect(rows).toHaveLength(50);
    expect(rows[0].name).toBe("Build … …");
    expect(rows[1].name).toHaveLength(120);
    expect(JSON.stringify(rows)).not.toContain("output");
  });
});

describe("waiting summary", () => {
  const shell = { id: "s", name: "Build", kind: "shell" as const, startedAt: 0 };
  const agent = { id: "a", name: "Review", kind: "agent" as const, startedAt: 0 };

  it("marks shell-only idle work as waiting", () => {
    expect(runningWorkWaiting("idle", [shell])).toBe(true);
    const summary = applyBackgroundSummary({ status: "idle" }, [shell]);
    expect(summary).toMatchObject({ background: 1, waiting: true });
  });

  it("stays working with a live turn, agent row, or missing waiting on old hosts", () => {
    expect(runningWorkWaiting("running", [shell])).toBe(false);
    expect(runningWorkWaiting("idle", [shell, agent])).toBe(false);
    expect(applyBackgroundSummary({ status: "idle" }, [agent]).waiting).toBeUndefined();
    expect(applyBackgroundSummary({ status: "idle", background: 1 }, [shell]).waiting).toBe(true);
  });

  it("wakes list watchers when only kinds change", () => {
    expect(runningWorkSignature([agent, shell])).not.toBe(runningWorkSignature([shell, shell]));
    expect(runningWorkSignature([shell])).toBe(runningWorkSignature([{ ...shell, id: "s2" }]));
    expect(runningWorkSignature(undefined)).toBe(runningWorkSignature([]));
  });
});
