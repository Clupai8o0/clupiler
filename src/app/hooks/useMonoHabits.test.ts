// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Habit } from "../../features/monos/model/monoHabits";
import type { Block, Session } from "../../features/sessions/model/session";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<object>()),
  invoke: (...args: unknown[]) => invoke(...args),
}));

let stored: Habit[] = [];
let fileVersion = 0;
const MONO = {
  id: "mono-1",
  sessionId: "mono",
  mascot: "skull",
  color: "#fff",
  projects: ["/code/app"],
};

vi.mock("../../features/monos/model/mono", async (original) => ({
  ...(await original<object>()),
  listMonos: () => [MONO],
  findMono: (id: string) => (id === MONO.id ? MONO : undefined),
  monoLook: () => ({
    name: "Skull",
    mascot: "skull",
    color: "#fff",
    projects: [{ path: "/code/app", name: "app" }],
  }),
}));
vi.mock("../../features/monos/model/monoFiles", async (original) => {
  const actual =
    await original<typeof import("../../features/monos/model/monoFiles")>();
  return {
    ...actual,
    loadMonoFiles: vi.fn(async () => ({
      id: "a",
      dir: "/data/monos/a",
      soul: "Be brief.",
      soulHash: "s",
      memory: "",
      memoryHash: "m",
      memoryPath: "/data/monos/a/MEMORY.md",
      topics: [],
    })),
    readAgentFile: vi.fn(async () => ({
      text: JSON.stringify(stored),
      hash: String(fileVersion),
    })),
    // Model the native store's atomic compare-and-save, including conflicts
    // between independent window schedulers.
    writeAgentFile: vi.fn(async (_monoId, _path, text, expectedHash) => {
      if (expectedHash !== String(fileVersion))
        throw new actual.MonoFileConflict();
      stored = JSON.parse(text) as Habit[];
      return String(++fileVersion);
    }),
  };
});

const { useMonoHabits } = await import("./useMonoHabits");
const { shouldPersistSession } =
  await import("../../features/sessions/data/sessionStore");
const { checkHabitsNow, habitRunningSince, noteHabitRunLaunch, relayApproval } =
  await import("../../features/monos/model/monoHabits");
const { approvePrecheck } = await import("../../features/monos/model/habitPrecheck");
const { loadMonoFiles } = await import("../../features/monos/model/monoFiles");

let root: Root;
let extraRoots: Root[] = [];
const originalWindow = window;
beforeEach(() => {
  fileVersion = 0;
  invoke.mockReset();
  extraRoots = [];
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  vi.stubGlobal("window", originalWindow);
  act(() => root.unmount());
  for (const extra of extraRoots) act(() => extra.unmount());
  vi.unstubAllGlobals();
});

function setup(
  reply: string,
  approve?: { wait: Promise<void> },
  waitingHabit = false,
  runtimeMode?: Habit["runtimeMode"],
) {
  stored = [
    {
      id: "h1",
      name: "Morning CI check",
      instructions: "Tell me if CI is red.",
      schedule: {
        scheduleKind: "daily",
        time: "09:00",
        minute: 0,
        dayOfWeek: 1,
      },
      enabled: true,
      createdAt: 0,
      nextRunAt: Date.now() - 60_000,
      ...(runtimeMode ? { runtimeMode } : {}),
    },
  ];
  if (waitingHabit)
    stored.push({ ...stored[0], id: "h2", name: "Waiting habit" });
  const host = makeHost(reply, approve);
  mountHost(host);
  return host;
}

function makeHost(reply: string, approve?: { wait: Promise<void> }) {
  const mono = {
    id: "mono",
    cwd: "/code/app",
    harness: "claude",
    model: "claude:x",
    blocks: [],
  } as unknown as Session;
  const sessions: Session[] = [mono];
  const host = {
    sessions: () => sessions,
    open: vi.fn(async () => mono),
    add: vi.fn((session: Session) => sessions.push(session)),
    run: vi.fn(async (id: string, prompt: string) => {
      const run = sessions.find((session) => session.id === id)!;
      if (approve) {
        run.blocks = [
          { id: "u", role: "user", text: prompt },
          {
            id: "ask",
            role: "approval",
            text: "",
            tool: { title: "git push" },
            approval: { requestId: 7 },
          },
        ];
        await approve.wait;
        run.blocks[1] = {
          ...run.blocks[1],
          approval: { requestId: 7, decided: "allow" },
        };
      }
      run.blocks = [
        ...run.blocks,
        { id: "u", role: "user", text: prompt },
        {
          id: "t",
          role: "assistant",
          text: "",
          tool: { title: "gh run list" },
        },
        { id: "a", role: "assistant", text: reply },
      ];
      return { status: "completed" as const, text: reply };
    }),
    remove: vi.fn(async () => {}),
    // Today's policy: none of the Mono's folders is a client project.
    clientToday: vi.fn(async (_paths: string[]) => false),
    post: vi.fn(),
    // Like the app: the request is relayed, so later polls skip it.
    askApproval: vi.fn(
      (monoId: string, _habit: Habit, runId: string, block: Block) =>
        relayApproval({
          monoId,
          runId,
          requestId: block.approval!.requestId,
          blockId: "b",
        }),
    ),
    endApprovals: vi.fn(),
  };
  return host;
}

function mountHost(
  host: ReturnType<typeof makeHost>,
  target = root,
  surface: Window = originalWindow,
) {
  function Probe() {
    useMonoHabits(host);
    return null;
  }
  vi.stubGlobal("window", surface);
  act(() => target.render(createElement(Probe)));
  vi.stubGlobal("window", originalWindow);
}

/** Separate native windows have separate owner slots and share the file store. */
function isolatedWindow(): Window {
  let owner: unknown;
  return new Proxy(originalWindow, {
    get(target, key) {
      if (key === "__monoHabitsScheduler") return owner;
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
    set(target, key, value) {
      if (key === "__monoHabitsScheduler") {
        owner = value;
        return true;
      }
      return Reflect.set(target, key, value);
    },
    deleteProperty(target, key) {
      if (key === "__monoHabitsScheduler") {
        owner = undefined;
        return true;
      }
      return Reflect.deleteProperty(target, key);
    },
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

it("runs a due habit in a hidden session and posts what it found", async () => {
  const host = setup("CI is red on main since #712.");
  await vi.waitFor(() => expect(host.post).toHaveBeenCalled());
  const [monoId, habit, text, name] = host.post.mock.calls[0];
  expect([monoId, habit.id, text, name]).toEqual([
    "mono",
    "h1",
    "CI is red on main since #712.",
    "Skull",
  ]);
  const prompt = host.run.mock.calls[0][1] as string;
  expect(prompt.startsWith("/operator ")).toBe(true);
  expect(prompt).toContain("Habit: Morning CI check");
  const runId = host.add.mock.calls[0][0].id;
  // Nobody watches a habit's run, so it never stops to ask before each step.
  expect(host.add.mock.calls[0][0].runtimeMode).toBe("full-access");
  // Never saved, so it can never show up with the project's chats.
  expect(host.add.mock.calls[0][0].ephemeral).toBe(true);
  expect(shouldPersistSession(host.add.mock.calls[0][0])).toBe(false);
  expect(host.endApprovals).toHaveBeenCalledWith(runId);
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("posted"));
  expect(stored[0].runs?.[0]).toMatchObject({
    outcome: "posted",
    report: "CI is red on main since #712.",
  });
  expect(host.remove).toHaveBeenCalledWith(runId);
  expect(stored[0].nextRunAt).toBeGreaterThan(Date.now());
});

it("posts nothing when the run has nothing to say", async () => {
  const host = setup("NOTHING_TO_REPORT");
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("quiet"));
  expect(host.post).not.toHaveBeenCalled();
  expect(host.remove).toHaveBeenCalled();
});

it("runs an operator-configured habit with its saved supervised permissions", async () => {
  const host = setup("Review complete.", undefined, false, "supervised");
  await vi.waitFor(() => expect(host.run).toHaveBeenCalled());
  expect(host.add.mock.calls[0][0].runtimeMode).toBe("supervised");
  expect(host.add.mock.calls[0][0].habitDelegation?.runtimeMode).toBe("supervised");
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("posted"));
});

it("carries clientOnly into a Codex habit run", async () => {
  const host = setup("Review complete.", undefined, false, "supervised");
  stored[0].clientOnly = true;
  host.sessions()[0].harness = "codex";
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("posted"));
  expect(host.add.mock.calls[0][0]).toMatchObject({
    harness: "codex",
    habitDelegation: { runtimeMode: "supervised", clientOnly: true },
  });
});

it("runs a Cursor Mono's habit as a Cursor session", async () => {
  const host = setup("Review complete.", undefined, false, "supervised");
  host.sessions()[0].harness = "cursor";
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("posted"));
  expect(host.add.mock.calls[0][0]).toMatchObject({ harness: "cursor" });
  expect(host.run).toHaveBeenCalled();
});

it("refuses to send a client habit after the Mono switches to an outside provider", async () => {
  const host = makeHost("Should never run");
  host.sessions()[0].harness = "grok";
  stored = [
    {
      id: "client",
      name: "Review",
      instructions: "Review changes",
      schedule: {
        scheduleKind: "daily",
        time: "09:00",
        minute: 0,
        dayOfWeek: 1,
      },
      enabled: true,
      createdAt: 0,
      nextRunAt: Date.now() - 60_000,
      runtimeMode: "supervised",
      clientOnly: true,
    },
  ];
  mountHost(host);
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBeDefined());
  expect(host.run).not.toHaveBeenCalled();
  expect(stored[0].lastError).toContain("requires Claude Code, Codex or Antigravity");
});

/** A habit saved before its folder was marked as a client's: no flag on it. */
function unflaggedHabit(): Habit {
  return {
    id: "old",
    name: "Review",
    instructions: "Review changes",
    schedule: { scheduleKind: "daily", time: "09:00", minute: 0, dayOfWeek: 1 },
    enabled: true,
    createdAt: 0,
    nextRunAt: Date.now() - 60_000,
    runtimeMode: "supervised",
  };
}

function withCheck(approved = true) {
  const habit = { ...unflaggedHabit(), precheck: "test -f ready" };
  stored = [habit];
  if (approved) approvePrecheck(MONO.id, habit);
  return makeHost("NOTHING_TO_REPORT");
}

it("skips at the original due time without creating a chat or advancing a second time", async () => {
  const host = withCheck();
  const dueAt = stored[0].nextRunAt;
  const hold = deferred();
  invoke.mockImplementationOnce(async () => {
    await hold.promise;
    return { code: 3, timedOut: false, output: "checking\nnot ready\n" };
  });
  mountHost(host);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
  expect(invoke).toHaveBeenCalledWith("habit_precheck", { command: "test -f ready", cwd: "/data/monos/a" });
  expect(stored[0].nextRunAt).toBeGreaterThan(Date.now());
  // A reschedule while the check runs must also survive a retry of the save.
  const next = stored[0].nextRunAt + 60_000;
  stored[0].nextRunAt = next;
  const { writeAgentFile } = await import("../../features/monos/model/monoFiles");
  const write = vi.mocked(writeAgentFile);
  const save = write.getMockImplementation()!;
  write.mockImplementationOnce(async (...args) => {
    await save(...args);
    throw new Error("lost reply");
  });
  hold.resolve();
  await vi.waitFor(() => expect(habitRunningSince(stored[0].id, MONO.id)).toBeUndefined());
  expect(stored[0].runs).toEqual([
    { at: dueAt, durationMs: 0, outcome: "skipped", reason: "Check failed (exit 3): not ready" },
  ]);
  expect(stored[0].nextRunAt).toBe(next);
  expect(stored[0].lastRunAt).toBeUndefined();
  expect(host.add).not.toHaveBeenCalled();
  expect(host.run).not.toHaveBeenCalled();
  expect(host.remove).not.toHaveBeenCalled();
  expect(host.post).not.toHaveBeenCalled();
});

it.each(["passed", "Run now"])("starts the habit when the check is %s", async (mode) => {
  const host = withCheck();
  if (mode === "Run now") stored[0].runRequested = true;
  invoke.mockResolvedValue({ code: 0, timedOut: false, output: "" });
  mountHost(host);
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("quiet"));
  expect(host.run).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledTimes(mode === "passed" ? 1 : 0);
});

it.each([
  ["unapproved", "Check not approved: it was changed outside the app", 0],
  ["remote", "Checks can't run on a remote host", 0],
  ["timeout", "Check did not finish in 30 s", 1],
  ["failed call", "Could not run the check", 1],
] as const)("skips the habit on %s", async (mode, reason, calls) => {
  const host = withCheck(mode !== "unapproved");
  if (mode === "remote") host.sessions()[0].cwd = "remote://host/repo";
  if (mode === "failed call") invoke.mockRejectedValue(new Error("bridge error"));
  else invoke.mockResolvedValue({ code: null, timedOut: true, output: "" });
  mountHost(host);
  await vi.waitFor(() => expect(stored[0].runs).toHaveLength(1));
  expect(stored[0].runs?.[0]).toMatchObject({ outcome: "skipped", reason });
  expect(invoke).toHaveBeenCalledTimes(calls);
  expect(host.add).not.toHaveBeenCalled();
  expect(habitRunningSince(stored[0].id, MONO.id)).toBeUndefined();
});

it("applies the client wall before a check can run", async () => {
  const host = withCheck();
  host.sessions()[0].harness = "grok";
  host.clientToday.mockResolvedValue(true);
  mountHost(host);
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("failed"));
  expect(invoke).not.toHaveBeenCalled();
  expect(host.run).not.toHaveBeenCalled();
});

it("checks an outside provider again after waiting to claim the habit", async () => {
  const host = withCheck();
  host.sessions()[0].harness = "grok";
  host.clientToday.mockImplementation(async () => fileVersion > 0);
  invoke.mockResolvedValue({ code: 0, timedOut: false, output: "" });
  mountHost(host);
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("failed"));
  expect(invoke).not.toHaveBeenCalled();
  expect(host.add).not.toHaveBeenCalled();
});

it("blocks an outside provider if the folder becomes client-only during the check", async () => {
  const host = withCheck();
  host.sessions()[0].harness = "grok";
  host.clientToday.mockImplementation(async () => invoke.mock.calls.length > 0);
  invoke.mockResolvedValue({ code: 0, timedOut: false, output: "" });
  mountHost(host);
  await vi.waitFor(() => expect(stored[0].runs).toHaveLength(1));
  expect(stored[0].lastOutcome).toBe("failed");
  expect(invoke).toHaveBeenCalledOnce();
  expect(host.add).not.toHaveBeenCalled();
  expect(host.run).not.toHaveBeenCalled();
});

it("logs a skip if the scheduler stops while the check is running", async () => {
  const host = withCheck();
  const hold = deferred();
  invoke.mockImplementationOnce(async () => {
    await hold.promise;
    return { code: 0, timedOut: false, output: "" };
  });
  mountHost(host);
  try {
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    act(() => root.render(null));
  } finally {
    hold.resolve();
  }
  await vi.waitFor(() => expect(stored[0].runs).toHaveLength(1));
  expect(stored[0].runs?.[0].outcome).toBe("skipped");
  expect(stored[0].lastOutcome).toBeUndefined();
  expect(host.add).not.toHaveBeenCalled();
  expect(habitRunningSince(stored[0].id, MONO.id)).toBeUndefined();
});

it("never logs the fragment of a secret whose prefix fell out of the command buffer", async () => {
  const host = withCheck();
  const output = ("TOKEN=" + "z".repeat(5000)).slice(-4096);
  invoke.mockResolvedValue({ code: 1, timedOut: false, output });
  mountHost(host);
  await vi.waitFor(() => expect(stored[0].runs).toHaveLength(1));
  expect(stored[0].runs?.[0].reason).toBe("Check failed (exit 1)");
});

it("does not trust a check when the approval store is unreadable", async () => {
  const host = withCheck();
  localStorage.setItem("monocode.habitPrechecks.v1", "broken");
  mountHost(host);
  await vi.waitFor(() => expect(stored[0].runs).toHaveLength(1));
  expect(stored[0].runs?.[0].outcome).toBe("skipped");
  expect(invoke).not.toHaveBeenCalled();
  expect(host.add).not.toHaveBeenCalled();
});

it("does not launch a deleted habit when its check succeeds", async () => {
  const host = withCheck();
  invoke.mockImplementationOnce(async () => {
    stored = [];
    fileVersion++;
    return { code: 0, timedOut: false, output: "" };
  });
  mountHost(host);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(habitRunningSince("old", MONO.id)).toBeUndefined());
  expect(host.add).not.toHaveBeenCalled();
  expect(stored).toEqual([]);
});

it("uses live chat paths if the worktree goes remote during the check", async () => {
  const host = withCheck();
  invoke.mockImplementationOnce(async () => {
    host.sessions()[0] = { ...host.sessions()[0], worktreeCwd: "remote://host/new" };
    return { code: 0, timedOut: false, output: "" };
  });
  mountHost(host);
  await vi.waitFor(() => expect(stored[0].runs).toHaveLength(1));
  expect(stored[0].runs?.[0].outcome).toBe("skipped");
  expect(host.add).not.toHaveBeenCalled();
});

it("skips if a remote project is added before the check finishes", async () => {
  const host = withCheck();
  host.sessions()[0].harness = "grok";
  const projects = MONO.projects;
  invoke.mockImplementationOnce(async () => {
    MONO.projects = ["remote://host/repo"];
    return { code: 0, timedOut: false, output: "" };
  });
  try {
    mountHost(host);
    await vi.waitFor(() => expect(stored[0].runs).toHaveLength(1));
    expect(stored[0].runs?.[0].outcome).toBe("skipped");
    expect(host.add).not.toHaveBeenCalled();
  } finally {
    MONO.projects = projects;
  }
});

it("does not run a local command for a remote project", async () => {
  const host = withCheck();
  const projects = MONO.projects;
  MONO.projects = ["remote://host/repo"];
  try {
    mountHost(host);
    await vi.waitFor(() => expect(stored[0].runs).toHaveLength(1));
    expect(stored[0].runs?.[0]).toMatchObject({ outcome: "skipped", reason: expect.stringContaining("remote") });
    expect(invoke).not.toHaveBeenCalled();
    expect(host.add).not.toHaveBeenCalled();
  } finally {
    MONO.projects = projects;
  }
});

it("redacts login details and private paths in a failed check's URLs", async () => {
  const host = withCheck();
  const key = "sk-" + "z".repeat(24);
  const output = "fetch \x1b[31mhttps://user:pass@example.org/file?sig=private123\x1b[0m " +
    "https://hooks.example.org/private456 failed \x1b[32m" + key + "\x1b[0m";
  invoke.mockResolvedValue({ code: 1, timedOut: false, output });
  mountHost(host);
  await vi.waitFor(() => expect(stored[0].runs).toHaveLength(1));
  expect(stored[0].runs?.[0].reason).not.toContain("user:pass");
  expect(stored[0].runs?.[0].reason).not.toContain("private123");
  expect(stored[0].runs?.[0].reason).not.toContain("private456");
  expect(stored[0].runs?.[0].reason).not.toContain(key);
});

it("redacts credentials beside a URL in a JSON error", async () => {
  const host = withCheck();
  const output = '{"url":"https://example.org/private","password": "dummy-value"}';
  invoke.mockResolvedValue({ code: 1, timedOut: false, output });
  mountHost(host);
  await vi.waitFor(() => expect(stored[0].runs).toHaveLength(1));
  expect(stored[0].runs?.[0].reason).not.toContain("dummy-value");
  expect(stored[0].runs?.[0].reason).not.toContain("private");
});

it("does not duplicate a saved skip when another window adds a newer run before retry", async () => {
  const { writeAgentFile } = await import("../../features/monos/model/monoFiles");
  const write = vi.mocked(writeAgentFile);
  const save = write.getMockImplementation()!;
  const host = withCheck();
  invoke.mockImplementationOnce(async () => {
    write.mockImplementationOnce(async (...args) => {
      await save(...args);
      stored[0].runs!.unshift({ at: Date.now(), durationMs: 1, outcome: "quiet" });
      fileVersion++;
      throw new Error("lost reply");
    });
    return { code: 1, timedOut: false, output: "" };
  });
  mountHost(host);
  await vi.waitFor(() => expect(write.mock.calls.length).toBeGreaterThanOrEqual(3));
  expect(stored[0].runs?.map((run) => run.outcome)).toEqual(["quiet", "skipped"]);
});

it("asks today's policy about the Mono's folder and its projects before each run", async () => {
  const host = makeHost("Review complete.");
  host.sessions()[0].cwd = "/data/monos/a";
  stored = [unflaggedHabit()];
  mountHost(host);
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("posted"));
  expect(host.clientToday).toHaveBeenCalledTimes(1);
  expect(host.clientToday.mock.calls[0][0]).toEqual(
    expect.arrayContaining(["/data/monos/a", "/code/app"]),
  );
  // Not a client project today: the run carries no client limit.
  expect(host.add.mock.calls[0][0].habitDelegation?.clientOnly).toBeUndefined();
});

it("asks about the folder the Mono's chat really works in, when that is a worktree", async () => {
  const host = makeHost("Review complete.");
  host.sessions()[0].worktreeCwd = "/tmp/tree";
  stored = [unflaggedHabit()];
  mountHost(host);
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("posted"));
  expect(host.clientToday.mock.calls[0][0]).toEqual(
    expect.arrayContaining(["/code/app", "/tmp/tree"]),
  );
  // A folder that was asked about is not "added during the check".
  expect(host.add.mock.calls[0][0].habitDelegation?.clientOnly).toBeUndefined();
});

it("refuses an outside agent once the habit's project is a client project, flag or no flag", async () => {
  const host = makeHost("Should never run");
  host.sessions()[0].harness = "grok";
  host.clientToday.mockResolvedValue(true);
  stored = [unflaggedHabit()];
  mountHost(host);
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBeDefined());
  expect(host.run).not.toHaveBeenCalled();
  expect(stored[0].lastOutcome).toBe("failed");
  expect(stored[0].lastError).toContain("requires Claude Code, Codex or Antigravity");
  // The check reads the rule; it never writes it onto the habit.
  expect(stored[0].clientOnly).toBeUndefined();
});

it("runs an allowed agent as a client habit once its project is a client project", async () => {
  const host = makeHost("Review complete.");
  host.sessions()[0].harness = "codex";
  host.clientToday.mockResolvedValue(true);
  stored = [unflaggedHabit()];
  mountHost(host);
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("posted"));
  expect(host.add.mock.calls[0][0]).toMatchObject({
    harness: "codex",
    habitDelegation: { runtimeMode: "supervised", clientOnly: true },
  });
  expect(stored[0].clientOnly).toBeUndefined();
});

it("treats rules it cannot read as a client's: an outside agent is refused with the reason", async () => {
  const host = makeHost("Should never run");
  host.sessions()[0].harness = "grok";
  host.clientToday.mockRejectedValue(new Error("Could not read Operator policy: bad file"));
  stored = [unflaggedHabit()];
  mountHost(host);
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBeDefined());
  expect(host.run).not.toHaveBeenCalled();
  expect(stored[0].lastError).toContain("Could not read Operator policy: bad file");
  expect(stored[0].lastError).toContain("Claude Code, Codex or Antigravity");
});

it("still runs an allowed agent, as a client habit, when the rules cannot be read", async () => {
  const host = makeHost("Review complete.");
  host.clientToday.mockRejectedValue(new Error("Could not read Operator policy: bad file"));
  stored = [unflaggedHabit()];
  mountHost(host);
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("posted"));
  expect(host.add.mock.calls[0][0].habitDelegation).toMatchObject({ clientOnly: true });
});

it("keeps a saved client flag even when today's policy no longer lists the folder", async () => {
  const host = makeHost("Should never run");
  host.sessions()[0].harness = "grok";
  stored = [{ ...unflaggedHabit(), clientOnly: true }];
  mountHost(host);
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBeDefined());
  expect(host.run).not.toHaveBeenCalled();
  expect(stored[0].clientOnly).toBe(true);
});

it("puts the sessions a run started on its report", async () => {
  const host = setup("Started #910 in a background session.");
  const run = host.run.getMockImplementation()!;
  const launch = {
    sessionId: "app-910",
    cwd: "/code/app",
    title: "Fix #910",
    harness: "claude" as const,
    model: "claude:x",
  };
  host.run.mockImplementation(async (id: string, prompt: string) => {
    noteHabitRunLaunch(id, launch);
    // A retried request must not list it twice.
    noteHabitRunLaunch(id, launch);
    return run(id, prompt);
  });
  await vi.waitFor(() => expect(host.post).toHaveBeenCalled());
  expect(host.post.mock.calls[0][2]).toBe(
    "Started #910 in a background session.",
  );
  expect(host.post.mock.calls[0][5]).toEqual([launch]);
});

it("posts the sessions a quiet run started", async () => {
  const host = setup("NOTHING_TO_REPORT");
  const run = host.run.getMockImplementation()!;
  host.run.mockImplementation(async (id: string, prompt: string) => {
    noteHabitRunLaunch(id, {
      sessionId: "app-1",
      cwd: "/code/app",
      title: "Look into CI",
      harness: "claude",
      model: "claude:x",
    });
    return run(id, prompt);
  });
  await vi.waitFor(() => expect(host.post).toHaveBeenCalled());
  expect(host.post.mock.calls[0][2]).toBe("Started a session.");
  expect(host.post.mock.calls[0][5]).toHaveLength(1);
});

it("lets a long-running habit finish and post after thirty minutes", async () => {
  vi.useFakeTimers();
  const hold = deferred();
  const host = setup("PR review complete.");
  const run = host.run.getMockImplementation()!;
  host.run.mockImplementationOnce(async (id, prompt) => {
    await hold.promise;
    return run(id, prompt);
  });
  try {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    });
    expect(host.run).toHaveBeenCalledTimes(1);
    expect(host.remove).not.toHaveBeenCalled();
    expect(stored[0].lastOutcome).toBeUndefined();

    await act(async () => hold.resolve());
    expect(host.post).toHaveBeenCalledWith(
      "mono",
      expect.objectContaining({ id: "h1" }),
      "PR review complete.",
      "Skull",
      [],
      [],
    );
    expect(stored[0].lastOutcome).toBe("posted");
    expect(host.remove).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => hold.resolve());
    vi.useRealTimers();
  }
});

it("stops and records a habit that is still running after one hour", async () => {
  vi.useFakeTimers();
  const hold = deferred();
  const host = setup("PR review complete.");
  host.run.mockImplementationOnce(async () => {
    await hold.promise;
    return { status: "completed", text: "PR review complete." };
  });
  try {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000 - 2_000);
    });
    expect(host.run).toHaveBeenCalledTimes(1);
    expect(host.remove).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(host.remove).toHaveBeenCalledTimes(1);
    expect(host.post).not.toHaveBeenCalled();
    expect(stored[0]).toMatchObject({
      lastOutcome: "failed",
      lastError: "It took too long and was stopped.",
    });
  } finally {
    await act(async () => hold.resolve());
    vi.useRealTimers();
  }
});

it(
  "puts an approval the run still asks for to the user, once",
  { timeout: 15_000 },
  async () => {
    let allow!: () => void;
    const wait = new Promise<void>((resolve) => (allow = resolve));
    const host = setup("Pushed the fix.", { wait });
    await vi.waitFor(() => expect(host.askApproval).toHaveBeenCalled(), {
      timeout: 5_000,
    });
    const [monoId, habit, runId, block] = host.askApproval.mock.calls[0];
    expect([monoId, habit.id, block.approval?.requestId]).toEqual([
      "mono",
      "h1",
      7,
    ]);
    expect(runId).toBe(host.add.mock.calls[0][0].id);
    // Still waiting on the user through the next poll: not asked again.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    allow();
    await vi.waitFor(() => expect(host.post).toHaveBeenCalled(), {
      timeout: 5_000,
    });
    expect(host.askApproval).toHaveBeenCalledTimes(1);
  },
);

it("starts a habit asked to run now without waiting for the next minute", async () => {
  const host = setup("CI is red.");
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("posted"));
  const scheduled = stored[0].nextRunAt;
  stored = [{ ...stored[0], runRequested: true }];
  checkHabitsNow();
  await vi.waitFor(() => expect(host.run).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(stored[0].runs).toHaveLength(2));
  expect(stored[0].runRequested).toBeUndefined();
  expect(stored[0].nextRunAt).toBe(scheduled);
});

it("launches a due habit only once across independent window schedulers", async () => {
  const first = setup("NOTHING_TO_REPORT");
  const second = makeHost("NOTHING_TO_REPORT");
  const extra = createRoot(document.createElement("div"));
  extraRoots.push(extra);
  mountHost(second, extra, isolatedWindow());
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("quiet"));
  await act(async () => {});
  expect(first.run.mock.calls.length + second.run.mock.calls.length).toBe(1);
  expect(stored[0].runs).toHaveLength(1);
});

it.each(["removed", "paused", "rescheduled"] as const)(
  "does not launch a waiting habit that was %s during an earlier run",
  async (change) => {
    const hold = deferred();
    const host = setup("NOTHING_TO_REPORT", undefined, true);
    host.run.mockImplementationOnce(async () => {
      await hold.promise;
      return { status: "completed", text: "NOTHING_TO_REPORT" };
    });
    try {
      await vi.waitFor(() => expect(host.run).toHaveBeenCalledTimes(1));
      stored = stored.flatMap((habit) => {
        if (habit.id !== "h2") return [habit];
        if (change === "removed") return [];
        return [
          {
            ...habit,
            ...(change === "paused"
              ? { enabled: false }
              : { nextRunAt: Date.now() + 60_000 }),
          },
        ];
      });
      fileVersion++;
    } finally {
      hold.resolve();
    }
    await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("quiet"));
    await act(async () => {});
    expect(host.run).toHaveBeenCalledTimes(1);
  },
);

it("rechecks a habit removed while its files were being prepared", async () => {
  const hold = deferred();
  const load = vi.mocked(loadMonoFiles);
  const files = await load(MONO.id);
  load.mockImplementationOnce(async () => {
    await hold.promise;
    return files;
  });
  const host = setup("NOTHING_TO_REPORT");
  try {
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    stored = [];
    fileVersion++;
  } finally {
    hold.resolve();
  }
  await act(async () => {});
  expect(host.run).not.toHaveBeenCalled();
  expect(host.add).not.toHaveBeenCalled();
});

it("uses a waiting habit's latest instructions when it launches", async () => {
  const hold = deferred();
  const host = setup("NOTHING_TO_REPORT", undefined, true);
  host.run.mockImplementationOnce(async () => {
    await hold.promise;
    return { status: "completed", text: "NOTHING_TO_REPORT" };
  });
  try {
    await vi.waitFor(() => expect(host.run).toHaveBeenCalledTimes(1));
    stored = stored.map((habit) =>
      habit.id === "h2"
        ? { ...habit, instructions: "Inspect only the release branch." }
        : habit,
    );
    fileVersion++;
  } finally {
    hold.resolve();
  }
  await vi.waitFor(() => expect(host.run).toHaveBeenCalledTimes(2));
  expect(host.run.mock.calls[1][1]).toContain(
    "Inspect only the release branch.",
  );
  await vi.waitFor(() => expect(stored[1].lastOutcome).toBe("quiet"));
});

it("restricts delegation if the Mono gains a project during its one policy check", async () => {
  const host = makeHost("Review complete.");
  const projects = MONO.projects;
  host.clientToday.mockImplementationOnce(async () => {
    MONO.projects = [...projects, "/work/new-client"];
    return false;
  });
  stored = [unflaggedHabit()];
  try {
    mountHost(host);
    await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("posted"));
    expect(host.clientToday).toHaveBeenCalledTimes(1);
    expect(host.add.mock.calls[0][0].habitDelegation?.clientOnly).toBe(true);
    expect(stored[0].clientOnly).toBeUndefined();
  } finally {
    MONO.projects = projects;
  }
});

it("leaves a habit due when the scheduler stops during the policy check", async () => {
  const host = makeHost("Should never run");
  const hold = deferred();
  host.clientToday.mockImplementationOnce(async () => {
    await hold.promise;
    return false;
  });
  const due = unflaggedHabit();
  stored = [due];
  mountHost(host);
  try {
    await vi.waitFor(() => expect(host.clientToday).toHaveBeenCalledTimes(1));
    act(() => root.render(null));
  } finally {
    hold.resolve();
  }
  await act(async () => {});
  expect(host.add).not.toHaveBeenCalled();
  expect(stored[0].nextRunAt).toBe(due.nextRunAt);
});

/** The next run asks for an approval and waits on `wait` before it answers. */
function askOnce(host: ReturnType<typeof makeHost>, wait: Promise<void>, reply: string) {
  host.run.mockImplementationOnce(async (id: string, prompt: string) => {
    const run = host.sessions().find((session) => session.id === id)!;
    run.blocks = [
      { id: "u", role: "user", text: prompt },
      {
        id: "ask",
        role: "approval",
        text: "",
        tool: { title: "git push" },
        approval: { requestId: 7 },
      },
    ];
    await wait;
    run.blocks = [
      run.blocks[0],
      { ...run.blocks[1], approval: { requestId: 7, decided: "allow" } },
      { id: "a", role: "assistant", text: reply },
    ];
    return { status: "completed" as const, text: reply };
  });
}

it(
  "lets the next habit run while another waits for an approval, and never starts the waiting one twice",
  { timeout: 20_000 },
  async () => {
    const hold = deferred();
    const host = setup("NOTHING_TO_REPORT", undefined, true);
    askOnce(host, hold.promise, "Pushed the fix.");
    try {
      await vi.waitFor(() => expect(host.askApproval).toHaveBeenCalled(), {
        timeout: 5_000,
      });
      // The second habit runs and finishes while the first still waits.
      await vi.waitFor(() => expect(stored[1].lastOutcome).toBe("quiet"), {
        timeout: 5_000,
      });
      expect(stored[0].lastOutcome).toBeUndefined();
      expect(host.run).toHaveBeenCalledTimes(2);
      // The waiting habit comes due again and "Run now" is pressed: it holds itself.
      stored = stored.map((entry) =>
        entry.id === "h1"
          ? { ...entry, nextRunAt: Date.now() - 1_000, runRequested: true }
          : entry,
      );
      checkHabitsNow();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(host.run).toHaveBeenCalledTimes(2);
      expect(host.askApproval).toHaveBeenCalledTimes(1);
      expect(host.askApproval.mock.calls[0][0]).toBe("mono");

      hold.resolve();
      await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("posted"), {
        timeout: 5_000,
      });
      expect(host.post.mock.calls[0][1].id).toBe("h1");
      expect(stored[0].runs).toHaveLength(1);
      expect(stored[1].runs).toHaveLength(1);
    } finally {
      hold.resolve();
    }
  },
);

it("records a habit it skipped because it came due too long ago, with the reason", async () => {
  const host = makeHost("Should never run");
  const due = Date.now() - 3 * 60 * 60 * 1000;
  stored = [
    {
      id: "late",
      name: "Morning CI check",
      instructions: "Tell me if CI is red.",
      schedule: { scheduleKind: "daily", time: "09:00", minute: 0, dayOfWeek: 1 },
      enabled: true,
      createdAt: 0,
      nextRunAt: due,
    },
  ];
  mountHost(host);
  await vi.waitFor(() => expect(stored[0].runs).toHaveLength(1));
  expect(host.run).not.toHaveBeenCalled();
  expect(stored[0].runs![0]).toMatchObject({ at: due, outcome: "skipped" });
  expect((stored[0].runs![0] as { reason?: string }).reason).toMatch(/^Missed/);
  expect(stored[0].nextRunAt).toBeGreaterThan(Date.now());
  expect(stored[0].lastOutcome).toBeUndefined();
});

it("records a run that broke after it was claimed, and lets the habit run again", async () => {
  const host = setup("CI is red.");
  host.add.mockImplementationOnce(() => {
    throw new Error("no room for the run");
  });
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("failed"));
  expect(stored[0].lastError).toContain("no room for the run");
  expect(host.run).not.toHaveBeenCalled();
  stored = [{ ...stored[0], runRequested: true }];
  checkHabitsNow();
  await vi.waitFor(() => expect(host.run).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("posted"));
});

it("records a detached run's posting error and immediately checks for new work", async () => {
  vi.useFakeTimers();
  const hold = deferred();
  const host = setup("NOTHING_TO_REPORT");
  askOnce(host, hold.promise, "Pushed the fix.");
  host.post.mockImplementationOnce(() => {
    throw new Error("chat unavailable");
  });
  try {
    await vi.advanceTimersByTimeAsync(2_000);
    expect(host.askApproval).toHaveBeenCalledOnce();
    stored.push({ ...unflaggedHabit(), id: "other" });
    await act(async () => hold.resolve());
    expect(stored[0].runs).toMatchObject([{ outcome: "failed", error: "chat unavailable" }]);
    expect(stored[1].lastOutcome).toBe("quiet");
    expect(host.remove).toHaveBeenCalledWith(host.add.mock.calls[0][0].id);
  } finally {
    await act(async () => hold.resolve());
    vi.useRealTimers();
  }
});

it("cleans up the session even if withdrawing its approvals throws", async () => {
  const host = setup("NOTHING_TO_REPORT");
  host.endApprovals.mockImplementationOnce(() => {
    throw new Error("could not withdraw");
  });
  await vi.waitFor(() => expect(stored[0].lastError).toBe("could not withdraw"));
  const runId = host.add.mock.calls[0][0].id;
  expect(host.remove).toHaveBeenCalledWith(runId);
  const { habitRunningSince, isHabitRun } = await import("../../features/monos/model/monoHabits");
  expect(isHabitRun(runId)).toBe(false);
  expect(habitRunningSince("h1")).toBeUndefined();
});

it("waits for the first approval poll, keeps ticking and times out only the waiting run", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 9, 12, 10));
  const hold = deferred();
  const host = setup("NOTHING_TO_REPORT", undefined, true);
  askOnce(host, hold.promise, "Too late.");
  try {
    await vi.advanceTimersByTimeAsync(1_999);
    expect(host.run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(stored[1].lastOutcome).toBe("quiet");
    stored.push({ ...unflaggedHabit(), id: "later" });
    await vi.advanceTimersByTimeAsync(58_000);
    expect(stored[2].lastOutcome).toBe("quiet");
    await vi.advanceTimersByTimeAsync(12 * 60 * 60 * 1000 - 60_000);
    expect(stored[0].lastError).toBe("Nobody answered its approval request.");
    expect(host.askApproval).toHaveBeenCalledOnce();
    const { isRelayed } = await import("../../features/monos/model/monoHabits");
    expect(isRelayed(host.add.mock.calls[0][0].id, 7)).toBe(false);
    expect(host.run).toHaveBeenCalledTimes(3);
    expect(host.post).not.toHaveBeenCalled();
  } finally {
    await act(async () => hold.resolve());
    vi.useRealTimers();
  }
});

it("keeps the message and launched session links if cleanup fails after a reply", async () => {
  const host = setup("Started the review.");
  const launch = {
    sessionId: "review",
    cwd: "/code/app",
    title: "Review",
    harness: "claude" as const,
    model: "claude:x",
  };
  const run = host.run.getMockImplementation()!;
  host.run.mockImplementationOnce((id, prompt) => {
    noteHabitRunLaunch(id, launch);
    return run(id, prompt);
  });
  host.remove.mockRejectedValueOnce(new Error("cleanup failed")).mockImplementationOnce(async () => {
    host.sessions().pop();
  });
  // The second try removed the hidden chat, so the run keeps its result.
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("posted"));
  expect(stored[0].lastError).toBeUndefined();
  expect(host.remove).toHaveBeenCalledTimes(2);
  expect(host.sessions().map((session) => session.id)).toEqual(["mono"]);
  expect(host.post).toHaveBeenCalledOnce();
  expect(host.post.mock.calls[0][2]).toBe("Started the review.");
  expect(host.post.mock.calls[0][5]).toEqual([launch]);
});

it("still links a launched session when relaying the approval throws", async () => {
  vi.useFakeTimers();
  const hold = deferred();
  const host = setup("Too late.", { wait: hold.promise });
  host.askApproval.mockImplementationOnce((_id, _habit, runId) => {
    noteHabitRunLaunch(runId, {
      sessionId: "started",
      title: "Review",
      cwd: "/code/app",
      harness: "claude",
      model: "claude:x",
    });
    throw new Error("approval unavailable");
  });
  try {
    await vi.advanceTimersByTimeAsync(2_000);
    expect(stored[0].lastError).toBe("approval unavailable");
    expect(host.post).toHaveBeenCalledOnce();
    expect(host.post.mock.calls[0][5]).toMatchObject([{ sessionId: "started" }]);
  } finally {
    await act(async () => hold.resolve());
    vi.useRealTimers();
  }
});

it("does not relay an answered request again while the agent catches up", async () => {
  const { takeRelayedApproval } = await import("../../features/monos/model/monoHabits");
  vi.useFakeTimers();
  const hold = deferred();
  const host = setup("All done.", { wait: hold.promise });
  try {
    await vi.advanceTimersByTimeAsync(2_000);
    const relayId = host.askApproval.mock.results[0].value;
    expect(takeRelayedApproval("mono", relayId)).toBeDefined();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(host.askApproval).toHaveBeenCalledOnce();
  } finally {
    await act(async () => hold.resolve());
    vi.useRealTimers();
  }
});

it("keeps both cleanup errors when withdrawal and removal fail", async () => {
  const host = setup("NOTHING_TO_REPORT");
  host.endApprovals.mockImplementationOnce(() => { throw new Error("withdraw failed"); });
  host.remove.mockRejectedValue(new Error("remove failed"));
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("failed"));
  expect(stored[0].lastError).toContain("withdraw failed");
  expect(stored[0].lastError).toContain("remove failed");
});

it("preserves the original failure when posting the launched sessions also fails", async () => {
  const host = setup("NOTHING_TO_REPORT");
  host.run.mockImplementationOnce(async (id) => {
    noteHabitRunLaunch(id, {
      sessionId: "started",
      title: "Review",
      cwd: "/code/app",
      harness: "claude",
      model: "claude:x",
    });
    throw new Error("run failed");
  });
  host.post.mockImplementationOnce(() => { throw new Error("post failed"); });
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("failed"));
  expect(stored[0].lastError).toContain("run failed");
  expect(stored[0].lastError).toContain("post failed");
});

it("retries saving the result instead of repeating the work after an approval", async () => {
  const { writeAgentFile } = await import("../../features/monos/model/monoFiles");
  vi.useFakeTimers();
  const hold = deferred();
  const host = setup("Done.", { wait: hold.promise });
  try {
    await vi.advanceTimersByTimeAsync(2_000);
    stored[0].runRequested = true;
    vi.mocked(writeAgentFile).mockRejectedValueOnce(new Error("temporary write failure"));
    await act(async () => hold.resolve());
    expect(host.run).toHaveBeenCalledOnce();
    expect(host.post).toHaveBeenCalledOnce();
    expect(stored[0].runs).toMatchObject([{ outcome: "posted", report: "Done." }]);
    expect(stored[0].runRequested).toBeUndefined();
  } finally {
    await act(async () => hold.resolve());
    vi.useRealTimers();
  }
});

it("leaves the habit due if the scheduler stopped while acquiring the claim lock", async () => {
  const hold = deferred();
  const request = vi.fn(async (_key, save) => {
    await hold.promise;
    return save();
  });
  vi.stubGlobal("navigator", { locks: { request } });
  const host = setup("Should never run.");
  const due = stored[0].nextRunAt;
  try {
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    act(() => root.render(null));
  } finally {
    await act(async () => hold.resolve());
  }
  expect(host.add).not.toHaveBeenCalled();
  expect(stored[0].nextRunAt).toBe(due);
});

const REMOVE_FAILED = "The run ended, but its hidden chat could not be removed: ";

it("tries removing the hidden chat once more, and the run keeps its result when that works", async () => {
  const host = setup("Pushed the fix.");
  host.remove.mockRejectedValueOnce(new Error("store is locked"));
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("posted"));
  expect(host.remove).toHaveBeenCalledTimes(2);
  expect(stored[0].lastError).toBeUndefined();
  expect(stored[0].runs?.[0]).toMatchObject({ outcome: "posted", report: "Pushed the fix." });
  const { habitRunningSince } = await import("../../features/monos/model/monoHabits");
  expect(habitRunningSince("h1")).toBeUndefined();
});

it("records the run as failed, with why, when the hidden chat cannot be removed after a second try", async () => {
  const host = setup("Pushed the fix.");
  host.remove.mockRejectedValue(new Error("store is locked"));
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("failed"));
  expect(host.remove).toHaveBeenCalledTimes(2);
  expect(stored[0].lastError).toBe(`${REMOVE_FAILED}store is locked`);
  // What the run found still reached the Mono's chat.
  expect(host.post).toHaveBeenCalledOnce();
  expect(host.post.mock.calls[0][2]).toBe("Pushed the fix.");
});

it("keeps the run's own error first when the hidden chat cannot be removed either", async () => {
  const host = setup("NOTHING_TO_REPORT");
  host.run.mockRejectedValueOnce(new Error("agent crashed"));
  host.remove.mockRejectedValue(new Error("store is locked"));
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("failed"));
  expect(stored[0].lastError).toBe(`agent crashed\n${REMOVE_FAILED}store is locked`);
  expect(host.remove).toHaveBeenCalledTimes(2);
});

it("holds the habit while its hidden chat is still open, and frees it once a later check removes it", async () => {
  const host = setup("Pushed the fix.");
  host.remove
    .mockRejectedValueOnce(new Error("store is locked"))
    .mockRejectedValueOnce(new Error("store is locked"));
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("failed"));
  const runId = host.add.mock.calls[0][0].id;
  const { habitRunningSince } = await import("../../features/monos/model/monoHabits");
  // Its agent may still be alive in the chat nobody could remove: no second run beside it.
  expect(host.sessions().some((session) => session.id === runId)).toBe(true);
  expect(habitRunningSince("h1")).toBeDefined();
  stored = [{ ...stored[0], runRequested: true }];
  checkHabitsNow();
  // The next check removes the chat first, then the habit is free to run again.
  await vi.waitFor(() => expect(host.remove).toHaveBeenCalledTimes(3));
  expect(host.remove).toHaveBeenLastCalledWith(runId);
  await vi.waitFor(() => expect(host.run).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("posted"));
  expect(habitRunningSince("h1")).toBeUndefined();
});

it("does not hold the habit when the hidden chat is gone, even though removing it reported a failure", async () => {
  const host = setup("Pushed the fix.");
  host.remove.mockImplementation(async () => {
    const sessions = host.sessions();
    if (sessions.length > 1) {
      sessions.pop();
    }
    throw new Error("store is locked");
  });
  await vi.waitFor(() => expect(stored[0].lastOutcome).toBe("failed"));
  expect(stored[0].lastError).toBe(`${REMOVE_FAILED}store is locked`);
  const { habitRunningSince } = await import("../../features/monos/model/monoHabits");
  expect(habitRunningSince("h1")).toBeUndefined();
});
