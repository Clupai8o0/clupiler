import { afterEach, describe, expect, it, vi } from "vitest";
import type { UnlistenFn } from "@tauri-apps/api/event";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: { payload: never }) => void>(),
  invoke: vi.fn(),
  report: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("../../../platform/errors/report", () => ({ report: mocks.report }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function installResolvedListeners() {
  mocks.listen.mockImplementation(
    async (name: string, handler: (event: { payload: never }) => void) => {
      mocks.handlers.set(name, handler);
      return vi.fn();
    },
  );
}

async function loadChild() {
  vi.resetModules();
  return import("./child");
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  mocks.handlers.clear();
  mocks.invoke.mockReset();
  mocks.report.mockReset();
  mocks.listen.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("retries a refused numbered kill after the adapter dropped its mapping", async () => {
  const child = await loadChild();
  installResolvedListeners();
  const release = await child.acquireHarnessBridge();
  try {
    mocks.invoke.mockResolvedValueOnce(42).mockRejectedValueOnce(new Error("busy"));
    await child.spawnChild("chat#0", "fake", [], "/repo");
    await expect(child.killChild("chat#0")).rejects.toThrow("busy");
    const stopped = child.stopAndWaitForSessionExit("chat", async () => {});
    await flush();
    mocks.handlers.get("harness-exit")?.({
      payload: { sessionId: "chat#0", pid: 42, code: null, treeExited: true } as never,
    });
    await stopped;
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === "harness_kill")).toHaveLength(2);
  } finally {
    release();
  }
});

it("lists only live agent keys in this window, including numbered starts", async () => {
  const child = await loadChild();
  installResolvedListeners();
  const release = await child.acquireHarnessBridge();
  try {
    mocks.invoke.mockResolvedValueOnce(81).mockResolvedValueOnce(82).mockResolvedValueOnce(83);
    await child.spawnChild("monocode-helper", "helper", [], "/tmp");
    await child.spawnChild("chat", "agent", [], "/tmp");
    await child.spawnChild("other#2", "agent", [], "/tmp");
    expect(child.liveAgentKeys()).toEqual(["chat", "other#2"]);
    await child.killChild("chat");
    expect(child.liveAgentKeys()).toEqual(["other#2"]);
  } finally {
    release();
  }
});

it.each(["still running", "exited", "replaced"])("tracks a refused stop only while its pid survives (%s)", async (outcome) => {
  const child = await loadChild();
  installResolvedListeners();
  const release = await child.acquireHarnessBridge();
  try {
    const stop = deferred<void>();
    mocks.invoke.mockResolvedValueOnce(81).mockReturnValueOnce(stop.promise).mockResolvedValueOnce(82);
    await child.spawnChild("chat", "agent", [], "/tmp");
    const killed = child.killChild("chat");
    if (outcome === "exited") {
      mocks.handlers.get("harness-exit")!({ payload: { sessionId: "chat", pid: 81, treeExited: true } as never });
    } else if (outcome === "replaced") {
      await child.spawnChild("chat", "agent", [], "/tmp");
    }
    stop.reject(new Error("refused"));
    await expect(killed).rejects.toThrow("refused");
    expect(child.pidForSession("chat")).toBe(outcome === "exited" ? undefined : outcome === "replaced" ? 82 : 81);
  } finally {
    release();
  }
});

describe("isCurrentChildExit", () => {
  it("matches only the live child's pid", async () => {
    installResolvedListeners();
    const { isCurrentChildExit } = await loadChild();
    expect(isCurrentChildExit(undefined, 41)).toBe(false);
    expect(isCurrentChildExit(42, 41)).toBe(false);
    expect(isCurrentChildExit(42, 42)).toBe(true);
  });
});

describe("child bridge", () => {
  it.each([true, false, undefined])("passes effort auto only when enabled (%s)", async (effortAuto) => {
    const child = await loadChild();
    mocks.invoke.mockResolvedValue(42);
    await child.spawnChild("session", "claude", [], "/tmp", undefined, "claude", undefined, undefined, effortAuto);
    const args = mocks.invoke.mock.calls[0][1];
    expect(args.effortAuto).toBe(effortAuto ? true : undefined);
  });

  it("reports spawn failure before rethrowing the original value", async () => {
    const child = await loadChild();
    const failure = { code: "ENOENT" };
    mocks.invoke.mockRejectedValue(failure);
    await expect(
      child.spawnChild("session", "missing-agent", [], "/tmp"),
    ).rejects.toBe(failure);
    expect(mocks.report).toHaveBeenCalledWith(failure, "harness:spawn", {
      sessionId: "session",
      command: "missing-agent",
    });
  });
  it("waits until every listener is installed", async () => {
    const pending = deferred<UnlistenFn>();
    mocks.listen.mockImplementation(
      (name: string, handler: (event: { payload: never }) => void) => {
        mocks.handlers.set(name, handler);
        return name === "harness-stdout"
          ? pending.promise
          : Promise.resolve(vi.fn());
      },
    );
    const child = await loadChild();
    let acquired = false;
    const lease = child.acquireHarnessBridge().then((release) => {
      acquired = true;
      return release;
    });

    await flush();
    expect(acquired).toBe(false);

    pending.resolve(vi.fn());
    const release = await lease;
    expect(acquired).toBe(true);
    release();
  });

  it("cleans a failed installation and allows retry", async () => {
    vi.useFakeTimers();
    const late = deferred<UnlistenFn>();
    const firstUnlisten = vi.fn();
    const lateUnlisten = vi.fn();
    mocks.listen
      .mockResolvedValueOnce(firstUnlisten)
      .mockRejectedValueOnce(new Error("listen failed"))
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(vi.fn())
      .mockResolvedValueOnce(vi.fn());
    const child = await loadChild();
    const releaseApp = child.startHarnessBridge();

    await expect(child.acquireHarnessBridge()).rejects.toThrow("listen failed");
    expect(firstUnlisten).toHaveBeenCalledOnce();

    late.resolve(lateUnlisten);
    await flush();
    expect(lateUnlisten).toHaveBeenCalledOnce();

    installResolvedListeners();
    const releaseProbe = await child.acquireHarnessBridge();
    releaseProbe();
    releaseApp();
    await vi.runAllTimersAsync();
  });

  it("reconciles an exit that arrives before spawn returns its pid", async () => {
    installResolvedListeners();
    const spawned = deferred<number>();
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "harness_spawn") return spawned.promise;
      return Promise.resolve();
    });
    const child = await loadChild();
    const release = await child.acquireHarnessBridge();
    const onExit = vi.fn();
    child.watchChild("probe", vi.fn(), onExit);

    const spawning = child.spawnChild(
      "probe",
      "pi",
      ["--mode", "rpc"],
      "/repo",
    );
    mocks.handlers.get("harness-exit")?.({
      payload: { sessionId: "probe", code: 1, pid: 42 } as never,
    });
    expect(onExit).not.toHaveBeenCalled();

    spawned.resolve(42);
    await spawning;
    expect(onExit).toHaveBeenCalledWith(1);
    release();
  });

  it("does not confirm a stop when the child's pid is still unknown", async () => {
    const child = await loadChild();
    const spawned = deferred<number>();
    mocks.invoke.mockImplementation((command: string) =>
      command === "harness_spawn" ? spawned.promise : Promise.resolve(),
    );
    const starting = child.spawnChild("probe", "fake", [], "/repo");
    await expect(
      child.stopAndWaitForChildExit("probe", () => child.killChild("probe")),
    ).rejects.toThrow("Child exit was not confirmed");
    expect(mocks.invoke).toHaveBeenCalledWith("harness_kill", { sessionId: "probe" });
    spawned.reject(new Error("cancelled"));
    await expect(starting).rejects.toThrow("cancelled");
  });

  it.each([false, undefined])("requires confirmation of the process group exit (treeExited=%s)", async (treeExited) => {
    installResolvedListeners();
    const child = await loadChild();
    const release = await child.acquireHarnessBridge();
    mocks.invoke.mockResolvedValue(42);
    await child.spawnChild("probe", "fake", [], "/repo");
    const stopped = child.stopAndWaitForChildExit("probe", () => child.killChild("probe"));
    mocks.handlers.get("harness-exit")?.({
      payload: { sessionId: "probe", pid: 42, code: null, treeExited } as never,
    });
    await expect(stopped).rejects.toThrow("Child exit was not confirmed");
    release();
  });

  it("waits for a chat's process that runs under the adapter's own key", async () => {
    installResolvedListeners();
    const child = await loadChild();
    const release = await child.acquireHarnessBridge();
    mocks.invoke.mockResolvedValue(42);
    // Antigravity runs each start under `<chat id>#<n>`; a neighbour chat's id only shares a prefix.
    await child.spawnChild("chat#0", "fake", [], "/repo");
    await child.spawnChild("chat2#0", "fake", [], "/repo");
    let settled = false;
    const stopped = child
      .stopAndWaitForSessionExit("chat", () => child.killChild("chat#0"))
      .then(() => {
        settled = true;
      });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(mocks.invoke).toHaveBeenCalledWith("harness_kill", { sessionId: "chat#0" });
    expect(settled).toBe(false);
    mocks.handlers.get("harness-exit")?.({
      payload: { sessionId: "chat2#0", pid: 42, code: null, treeExited: true } as never,
    });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(settled).toBe(false);
    mocks.handlers.get("harness-exit")?.({
      payload: { sessionId: "chat#0", pid: 42, code: null, treeExited: true } as never,
    });
    await stopped;
    expect(settled).toBe(true);
    release();
  });

  it("does not confirm a chat's stop while a start under the adapter's key is still spawning", async () => {
    const child = await loadChild();
    const spawned = deferred<number>();
    mocks.invoke.mockImplementation((command: string) =>
      command === "harness_spawn" ? spawned.promise : Promise.resolve(undefined),
    );
    const starting = child.spawnChild("chat#3", "fake", [], "/repo");
    await expect(
      child.stopAndWaitForSessionExit("chat", () => child.killChild("chat#3")),
    ).rejects.toThrow("Child exit was not confirmed");
    spawned.reject(new Error("cancelled"));
    await expect(starting).rejects.toThrow("cancelled");
  });

  it("still waits for a process the adapter's cancel killed just before the stop", async () => {
    installResolvedListeners();
    const child = await loadChild();
    const release = await child.acquireHarnessBridge();
    mocks.invoke.mockResolvedValue(42);
    await child.spawnChild("chat#0", "fake", [], "/repo");
    // The runtime cancels first, then kills: Antigravity's cancel already
    // kills a start that is still setting up.
    await child.killChild("chat#0");
    let settled = false;
    const stopped = child
      .stopAndWaitForSessionExit("chat", () => child.killChild("chat#0"))
      .then(() => {
        settled = true;
      });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(settled).toBe(false);
    mocks.handlers.get("harness-exit")?.({
      payload: { sessionId: "chat#0", pid: 42, code: null, treeExited: true } as never,
    });
    await stopped;
    // Its exit was seen: a later stop has nothing left to wait for.
    await expect(
      child.stopAndWaitForSessionExit("chat", async () => undefined),
    ).resolves.toBeUndefined();
    release();
  });

  it("stops waiting for a killed process whose exit never arrived", async () => {
    vi.useFakeTimers();
    try {
      installResolvedListeners();
      const child = await loadChild();
      const release = await child.acquireHarnessBridge();
      mocks.invoke.mockResolvedValue(42);
      await child.spawnChild("chat", "fake", [], "/repo");
      await child.killChild("chat");
      vi.advanceTimersByTime(10_001);
      // A lost exit event must not make every later Stop of this chat time out.
      await expect(
        child.stopAndWaitForSessionExit("chat", async () => undefined),
      ).resolves.toBeUndefined();
      release();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not confirm a stop after a cancel killed a start that was still spawning", async () => {
    const child = await loadChild();
    const spawned = deferred<number>();
    mocks.invoke.mockImplementation((command: string) =>
      command === "harness_spawn" ? spawned.promise : Promise.resolve(undefined),
    );
    const starting = child.spawnChild("chat#3", "fake", [], "/repo");
    await child.killChild("chat#3");
    await expect(
      child.stopAndWaitForSessionExit("chat", () => child.killChild("chat#3")),
    ).rejects.toThrow("Child exit was not confirmed");
    spawned.reject(new Error("cancelled"));
    await expect(starting).rejects.toThrow("cancelled");
    // Once the spawn has failed there is no process: the stop is confirmed.
    await expect(
      child.stopAndWaitForSessionExit("chat", async () => undefined),
    ).resolves.toBeUndefined();
  });

  it("keeps a bare chat id working as before", async () => {
    installResolvedListeners();
    const child = await loadChild();
    const release = await child.acquireHarnessBridge();
    mocks.invoke.mockResolvedValue(42);
    await child.spawnChild("probe", "fake", [], "/repo");
    const stopped = child.stopAndWaitForSessionExit("probe", () => child.killChild("probe"));
    mocks.handlers.get("harness-exit")?.({
      payload: { sessionId: "probe", pid: 42, code: null, treeExited: true } as never,
    });
    await expect(stopped).resolves.toBeUndefined();
    await expect(
      child.stopAndWaitForSessionExit("probe", async () => undefined),
    ).resolves.toBeUndefined();
    release();
  });

  it("rejects a stop when the bridge never receives the child's exit", async () => {
    vi.useFakeTimers();
    const child = await loadChild();
    mocks.invoke.mockResolvedValue(42);
    await child.spawnChild("probe", "fake", [], "/repo");
    const stopped = child.stopAndWaitForChildExit("probe", () => child.killChild("probe"));
    const result = expect(stopped).rejects.toThrow("Child exit was not confirmed");
    await vi.runAllTimersAsync();
    await result;
  });

  it("passes stored overrides through resolution and command validation", async () => {
    vi.stubGlobal("localStorage", {
      getItem: (key: string) =>
        key === "monocode.providerBinaryPaths.v1"
          ? JSON.stringify({
              claude: "/opt/claude/bin/claude",
              codex: "/opt/codex/bin/codex",
              cursor: "/opt/cursor/bin/cursor-agent",
              grok: "/opt/grok/bin/grok",
              opencode: "/opt/opencode/bin/opencode",
              pi: "/opt/pi/bin/pi",
              omp: "/opt/omp/bin/omp",
              fx: "/opt/fx/bin/fx",
              hermes: "/opt/hermes/bin/hermes",
              antigravity: "/opt/antigravity/bin/agy_acp_server.par",
            })
          : null,
    });
    mocks.invoke.mockResolvedValue({ path: "/resolved" });
    const child = await loadChild();

    await child.resolveCodexBinary();
    expect(mocks.invoke).toHaveBeenCalledWith("harness_resolve_configured", {
      provider: "codex",
      binaryPath: "/opt/codex/bin/codex",
    });

    for (const [provider, binaryPath, resolve] of [
      ["claude", "/opt/claude/bin/claude", child.resolveClaudeBinary],
      ["cursor", "/opt/cursor/bin/cursor-agent", child.resolveCursorBinary],
      ["grok", "/opt/grok/bin/grok", child.resolveGrokBinary],
      ["pi", "/opt/pi/bin/pi", child.resolvePiBinary],
      ["omp", "/opt/omp/bin/omp", child.resolveOmpBinary],
      ["fx", "/opt/fx/bin/fx", child.resolveFxBinary],
      ["hermes", "/opt/hermes/bin/hermes", child.resolveHermesBinary],
      [
        "antigravity",
        "/opt/antigravity/bin/agy_acp_server.par",
        child.resolveAntigravityBinary,
      ],
    ] as const) {
      await resolve();
      expect(mocks.invoke).toHaveBeenLastCalledWith(
        "harness_resolve_configured",
        {
          provider,
          binaryPath,
        },
      );
    }

    await child.execChild("/resolved", ["--version"], undefined, "opencode");
    expect(mocks.invoke).toHaveBeenCalledWith("harness_exec", {
      command: "/resolved",
      args: ["--version"],
      cwd: undefined,
      binaryProvider: "opencode",
      binaryPath: "/opt/opencode/bin/opencode",
    });

    await child.execChild("/resolved", ["--version"], undefined, "codex", null);
    expect(mocks.invoke).toHaveBeenLastCalledWith("harness_exec", {
      command: "/resolved",
      args: ["--version"],
      cwd: undefined,
      binaryProvider: "codex",
      binaryPath: null,
    });
  });

  it("never routes a retired generation's stdout or exit to its replacement", async () => {
    installResolvedListeners();
    const child = await loadChild();
    const release = await child.acquireHarnessBridge();
    const emit = (name: string, payload: unknown) =>
      mocks.handlers.get(name)?.({ payload: payload as never });
    const oldLines: string[] = [];
    const oldExit = vi.fn();
    child.watchChild("thread#0", (line) => oldLines.push(line), oldExit);
    emit("harness-stdout", { sessionId: "thread#0", line: "gen0" });
    expect(oldLines).toEqual(["gen0"]);

    // Retire the generation, then register its replacement under a new key.
    child.unwatchChild("thread#0");
    const newLines: string[] = [];
    const newExit = vi.fn();
    child.watchChild("thread#1", (line) => newLines.push(line), newExit);

    // Late output from the killed process arrives under its own key and is
    // dropped — it can never reach the replacement's handlers.
    emit("harness-stdout", { sessionId: "thread#0", line: "gen0-late" });
    emit("harness-exit", { sessionId: "thread#0", code: 1, pid: 42 });
    expect(oldLines).toEqual(["gen0"]);
    expect(oldExit).not.toHaveBeenCalled();
    expect(newLines).toEqual([]);
    expect(newExit).not.toHaveBeenCalled();

    // The replacement still receives its own traffic.
    emit("harness-stdout", { sessionId: "thread#1", line: "gen1" });
    expect(newLines).toEqual(["gen1"]);
    release();
  });

  it("does not hold output for children another window owns", async () => {
    installResolvedListeners();
    const child = await loadChild();
    const release = await child.acquireHarnessBridge();
    const emit = (name: string, payload: unknown) =>
      mocks.handlers.get(name)?.({ payload: payload as never });

    // Events are broadcast to every window; this one never spawned "other".
    for (let i = 0; i < 5; i += 1) {
      emit("harness-stdout", { sessionId: "other", line: `line ${i}` });
      emit("harness-sse", { sessionId: "other", data: `event ${i}` });
    }

    const lines: string[] = [];
    const events: string[] = [];
    child.watchChild("other", (line) => lines.push(line), vi.fn());
    child.watchSse("other", (data) => events.push(data));
    expect(lines).toEqual([]);
    expect(events).toEqual([]);
    release();
  });

  it("still replays output a spawned child printed before it was watched", async () => {
    installResolvedListeners();
    const child = await loadChild();
    const release = await child.acquireHarnessBridge();
    const emit = (name: string, payload: unknown) =>
      mocks.handlers.get(name)?.({ payload: payload as never });
    mocks.invoke.mockResolvedValue(42);

    await child.spawnChild("mine", "agent", [], "/tmp");
    emit("harness-stdout", { sessionId: "mine", line: "early" });
    await child.openHarnessSse("mine", "http://127.0.0.1:1/event");
    emit("harness-sse", { sessionId: "mine", data: "early-event" });

    const lines: string[] = [];
    const events: string[] = [];
    child.watchChild("mine", (line) => lines.push(line), vi.fn());
    child.watchSse("mine", (data) => events.push(data));
    expect(lines).toEqual(["early"]);
    expect(events).toEqual(["early-event"]);
    release();
  });

  it("unpacks batched stdout and SSE in order, as if sent line by line", async () => {
    installResolvedListeners();
    const child = await loadChild();
    const release = await child.acquireHarnessBridge();
    const emit = (name: string, payload: unknown) =>
      mocks.handlers.get(name)?.({ payload: payload as never });
    mocks.invoke.mockResolvedValue(42);

    await child.spawnChild("mine", "agent", [], "/tmp");
    await child.openHarnessSse("mine", "http://127.0.0.1:1/event");
    emit("harness-stdout", { sessionId: "mine", lines: ["early1", "early2"] });
    const lines: string[] = [];
    child.watchChild(
      "mine",
      (line) => {
        lines.push(line);
        if (line === "b") child.unwatchChild("mine");
      },
      vi.fn(),
    );
    expect(lines).toEqual(["early1", "early2"]);
    // Retiring the child mid-batch drops the rest, like later single events.
    emit("harness-stdout", { sessionId: "mine", lines: ["a", "b", "c"] });
    expect(lines).toEqual(["early1", "early2", "a", "b"]);

    const events: string[] = [];
    child.watchSse("mine", (data) => events.push(data));
    emit("harness-sse", { sessionId: "mine", events: ["e1", "e2"] });
    expect(events).toEqual(["e1", "e2"]);
    release();
  });

  it("drops output a killed child prints after it was stopped", async () => {
    installResolvedListeners();
    const child = await loadChild();
    const release = await child.acquireHarnessBridge();
    const emit = (name: string, payload: unknown) =>
      mocks.handlers.get(name)?.({ payload: payload as never });
    mocks.invoke.mockResolvedValue(42);

    child.watchChild("probe", vi.fn(), vi.fn());
    await child.spawnChild("probe", "agent", [], "/tmp");
    await child.killChild("probe");
    emit("harness-stdout", { sessionId: "probe", line: "late" });

    const lines: string[] = [];
    child.watchChild("probe", (line) => lines.push(line), vi.fn());
    expect(lines).toEqual([]);
    release();
  });
});
