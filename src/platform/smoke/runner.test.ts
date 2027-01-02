import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  runSmokeScript,
  SMOKE_RESUME_KEY,
  SMOKE_SEEDED_KEY,
  type SmokeRunnerDeps,
} from "./runner";

function storage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

describe("runSmokeScript", () => {
  let session: Storage;
  let local: Storage;
  let reload: ReturnType<typeof vi.fn>;
  let invoke: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    session = storage();
    local = storage();
    reload = vi.fn();
    invoke = vi.fn(async (command: string) => {
      if (command === "smoke_snapshot") return "/tmp/out/01-start.png";
      if (command === "smoke_rss") return 1000;
      return undefined;
    });
  });

  function deps(overrides: Partial<SmokeRunnerDeps> = {}): SmokeRunnerDeps {
    return {
      invoke,
      now: () => 5000,
      sleep: async () => undefined,
      reload,
      sessionStorage: session,
      localStorage: local,
      hasSeeded: () => session.getItem(SMOKE_SEEDED_KEY) === "1",
      markSeeded: () => session.setItem(SMOKE_SEEDED_KEY, "1"),
      ...overrides,
    };
  }

  it("seeds localStorage then reloads once", async () => {
    await runSmokeScript(
      {
        launchedAtMs: 1,
        script: {
          name: "seeded",
          steps: [{ do: "quit" }],
          seed: { localStorage: { demo: "1" } },
        },
      },
      deps(),
    );
    expect(local.getItem("demo")).toBe("1");
    expect(session.getItem(SMOKE_SEEDED_KEY)).toBe("1");
    expect(reload).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalledWith("smoke_exit", expect.anything());
  });

  it("saves like a real quit before exiting when quit has save", async () => {
    session.setItem(SMOKE_SEEDED_KEY, "1");
    const saveForQuit = vi.fn(async () => true);
    await runSmokeScript(
      {
        launchedAtMs: 1,
        script: { name: "q", steps: [{ do: "quit", save: true }] },
      },
      deps({ saveForQuit }),
    );
    expect(saveForQuit).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("smoke_exit", { code: 0 });
  });

  it("writes the result before ending with kill instead of smoke_exit", async () => {
    session.setItem(SMOKE_SEEDED_KEY, "1");
    await runSmokeScript(
      {
        launchedAtMs: 1,
        script: { name: "q", steps: [{ do: "quit", kill: true }] },
      },
      deps(),
    );
    const commands = invoke.mock.calls.map(([command]) => command);
    expect(commands.indexOf("smoke_write")).toBeGreaterThanOrEqual(0);
    expect(commands.indexOf("smoke_kill")).toBeGreaterThan(
      commands.indexOf("smoke_write"),
    );
    expect(commands).not.toContain("smoke_exit");
    const payload = invoke.mock.calls.find(
      ([command]) => command === "smoke_write",
    )?.[1]?.contents as string;
    expect(JSON.parse(payload).ok).toBe(true);
  });

  it("fails the run when the quit save fails", async () => {
    session.setItem(SMOKE_SEEDED_KEY, "1");
    await runSmokeScript(
      {
        launchedAtMs: 1,
        script: { name: "q", steps: [{ do: "quit", save: true }] },
      },
      deps({ saveForQuit: async () => false }),
    );
    expect(invoke).toHaveBeenCalledWith("smoke_exit", { code: 1 });
  });

  describe("a second window", () => {
    const result = () =>
      JSON.parse(
        invoke.mock.calls.find(([command, args]) => command === "smoke_write" && args?.name === "result.json")?.[1]
          ?.contents as string,
      );

    it("opens it, sends the steps aimed at it there, and keeps the others here", async () => {
      session.setItem(SMOKE_SEEDED_KEY, "1");
      const order: string[] = [];
      const openWindow = vi.fn(async () => {
        order.push("open");
      });
      const closeWindow = vi.fn(async () => {
        order.push("close");
      });
      const relay = vi.fn(async (step: { do: string }) => {
        order.push(`relay ${step.do}`);
        return { ok: true, ms: 7, timings: step.do === "measure" ? { sent: 12 } : undefined };
      });
      await runSmokeScript(
        {
          launchedAtMs: 1,
          script: {
            name: "two",
            steps: [
              { do: "openWindow", timeout: 20000 },
              { do: "click", text: "Send", window: "second" },
              {
                do: "measure",
                name: "sent",
                text: "done",
                action: { do: "click", text: "Send" },
                window: "second",
              },
              { do: "mark", name: "here" },
              { do: "closeWindow" },
              { do: "quit" },
            ],
          },
        },
        deps({ openWindow, closeWindow, relay }),
      );
      expect(order).toEqual(["open", "relay click", "relay measure", "close"]);
      expect(openWindow).toHaveBeenCalledWith(20000);
      // The other window gets the step without the field that sent it there.
      expect(relay).toHaveBeenNthCalledWith(1, { do: "click", text: "Send" });
      const saved = result();
      expect(saved.ok).toBe(true);
      expect(saved.steps.map((step: { do: string; ok: boolean }) => [step.do, step.ok])).toEqual([
        ["openWindow", true],
        ["click", true],
        ["measure", true],
        ["mark", true],
        ["closeWindow", true],
        ["quit", true],
      ]);
      expect(saved.steps[1].ms).toBe(7);
      expect(saved.timings.sent).toBe(12);
      expect(invoke).toHaveBeenCalledWith("smoke_exit", { code: 0 });
    });

    it("fails the run with what the second window answered", async () => {
      session.setItem(SMOKE_SEEDED_KEY, "1");
      await runSmokeScript(
        {
          launchedAtMs: 1,
          script: {
            name: "two",
            steps: [
              { do: "openWindow" },
              { do: "expect", text: "gone", window: "second" },
              { do: "quit" },
            ],
          },
        },
        deps({
          openWindow: async () => undefined,
          relay: async () => ({ ok: false, ms: 4, error: "not on screen: gone" }),
        }),
      );
      const saved = result();
      expect(saved.ok).toBe(false);
      expect(saved.steps.at(-1)).toMatchObject({
        do: "expect",
        ok: false,
        error: "second window: not on screen: gone",
      });
      expect(invoke).toHaveBeenCalledWith("smoke_exit", { code: 1 });
    });

    it("fails when the window does not open, a step is aimed at a window never opened, or it does not answer", async () => {
      const run = async (steps: object[], extra: Partial<SmokeRunnerDeps>) => {
        invoke.mockClear();
        session.setItem(SMOKE_SEEDED_KEY, "1");
        await runSmokeScript({ launchedAtMs: 1, script: { name: "two", steps } }, deps(extra));
        return result();
      };
      const noOpen = await run([{ do: "openWindow" }, { do: "quit" }], {
        openWindow: async () => {
          throw new Error("the second window never got ready");
        },
      });
      expect(noOpen.steps.at(-1)).toMatchObject({
        do: "openWindow",
        ok: false,
        error: "the second window never got ready",
      });
      const relay = vi.fn(async () => ({ ok: true, ms: 1 }));
      const never = await run([{ do: "click", text: "Send", window: "second" }, { do: "quit" }], {
        openWindow: async () => undefined,
        relay,
      });
      expect(never.steps.at(-1)).toMatchObject({ do: "click", ok: false });
      expect(never.steps.at(-1).error).toMatch(/no second window/);
      expect(relay).not.toHaveBeenCalled();
      const silent = await run(
        [{ do: "openWindow" }, { do: "click", text: "Send", window: "second" }, { do: "quit" }],
        {
          openWindow: async () => undefined,
          relay: async () => {
            throw new Error("the second window did not answer");
          },
        },
      );
      expect(silent.steps.at(-1)).toMatchObject({
        do: "click",
        ok: false,
        error: "second window: the second window did not answer",
      });
    });
  });

  it("saves per-chat processMemory samples across reload alongside app rss", async () => {
    const config = {
      launchedAtMs: 1000,
      script: {
        name: "memory",
        steps: [
          { do: "processMemory", name: "busy" },
          { do: "reload" },
          { do: "processMemory", name: "idle" },
          { do: "rss", name: "idle" },
          { do: "quit" },
        ],
      },
    };
    const busy = { chat: { pids: [3, 4], appBytes: 1000, psBytes: 1024 } };
    invoke.mockResolvedValueOnce(busy).mockResolvedValueOnce({});
    await runSmokeScript(config, deps());
    await runSmokeScript(config, deps());
    expect(invoke.mock.calls.slice(0, 2)).toEqual([["smoke_process_memory"], ["smoke_process_memory"]]);
    const payload = invoke.mock.calls.find(([cmd]) => cmd === "smoke_write")?.[1].contents;
    expect(JSON.parse(payload)).toMatchObject({
      ok: true, processMemory: { busy, idle: {} }, rss: { idle: 1000 },
    });
  });

  it("runs steps after the seed flag is set", async () => {
    session.setItem(SMOKE_SEEDED_KEY, "1");
    await runSmokeScript(
      {
        launchedAtMs: 1000,
        script: {
          name: "hello",
          steps: [
            { do: "mark", name: "ready" },
            { do: "rss", name: "idle" },
            { do: "quit" },
          ],
        },
      },
      deps(),
    );
    expect(reload).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith(
      "smoke_write",
      expect.objectContaining({ name: "result.json" }),
    );
    const payload = invoke.mock.calls.find(
      ([cmd]) => cmd === "smoke_write",
    )?.[1]?.contents as string;
    const result = JSON.parse(payload);
    expect(result.marks.ready).toBe(4000);
    expect(result.rss.idle).toBe(1000);
    expect(invoke).toHaveBeenCalledWith("smoke_exit", { code: 0 });
  });

  it("reloads mid-script, then resumes after the reload step with its results", async () => {
    session.setItem(SMOKE_SEEDED_KEY, "1");
    const config = {
      launchedAtMs: 1000,
      script: {
        name: "reloading",
        steps: [
          { do: "mark", name: "before" },
          { do: "reload" },
          { do: "mark", name: "after" },
          { do: "quit" },
        ],
      },
    };
    await runSmokeScript(config, deps({ uiReadyAt: async () => 2000 }));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalledWith("smoke_exit", expect.anything());
    expect(session.getItem(SMOKE_RESUME_KEY)).not.toBeNull();

    await runSmokeScript(
      config,
      deps({ now: () => 7000, uiReadyAt: async () => 6500 }),
    );
    expect(session.getItem(SMOKE_RESUME_KEY)).toBeNull();
    const payload = invoke.mock.calls.find(
      ([cmd]) => cmd === "smoke_write",
    )?.[1]?.contents as string;
    const result = JSON.parse(payload);
    expect(result.steps.map((s: { i: number }) => s.i)).toEqual([0, 1, 2, 3]);
    expect(result.marks).toMatchObject({
      "ui-ready": 1000,
      before: 4000,
      "reload-1-ui-ready": 1500,
      after: 6000,
    });
    expect(invoke).toHaveBeenCalledWith("smoke_exit", { code: 0 });
  });

  it("keeps the steps before a reload when the app is not ready after it", async () => {
    session.setItem(SMOKE_SEEDED_KEY, "1");
    const config = {
      launchedAtMs: 1000,
      script: {
        name: "reload-stuck",
        steps: [
          { do: "mark", name: "before" },
          { do: "reload" },
          { do: "quit" },
        ],
      },
    };
    await runSmokeScript(config, deps({ uiReadyAt: async () => 2000 }));
    await runSmokeScript(config, deps({ uiReadyAt: async () => null }));
    const payload = invoke.mock.calls.find(
      ([cmd]) => cmd === "smoke_write",
    )?.[1]?.contents as string;
    const result = JSON.parse(payload);
    expect(result.ok).toBe(false);
    expect(result.marks).toMatchObject({ before: expect.any(Number) });
    expect(result.steps.at(-1)).toMatchObject({
      i: 1,
      do: "reload",
      ok: false,
      error: "the app never signalled monocode:ui-ready",
    });
    expect(invoke).toHaveBeenCalledWith("smoke_exit", { code: 1 });
  });

  it("writes a failed result and exits when the script is invalid", async () => {
    await runSmokeScript(
      { launchedAtMs: 1, script: { name: "bad", steps: [{ do: "typo" }] } },
      deps(),
    );
    const payload = invoke.mock.calls.find(
      ([cmd]) => cmd === "smoke_write",
    )?.[1]?.contents as string;
    expect(JSON.parse(payload).ok).toBe(false);
    expect(invoke).toHaveBeenCalledWith("smoke_exit", { code: 1 });
  });

  it("marks ui-ready and fails when the app never becomes ready", async () => {
    session.setItem(SMOKE_SEEDED_KEY, "1");
    const script = { name: "ready", steps: [{ do: "quit" }] };
    await runSmokeScript(
      { launchedAtMs: 1000, script },
      deps({ uiReadyAt: async () => 2500 }),
    );
    const first = invoke.mock.calls.find(([cmd]) => cmd === "smoke_write")?.[1]
      ?.contents as string;
    expect(JSON.parse(first).marks["ui-ready"]).toBe(1500);
    invoke.mockClear();
    await runSmokeScript(
      { launchedAtMs: 1000, script },
      deps({ uiReadyAt: async () => null }),
    );
    expect(invoke).toHaveBeenCalledWith("smoke_exit", { code: 1 });
  });
});
