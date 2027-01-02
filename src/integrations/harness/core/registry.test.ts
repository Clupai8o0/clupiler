// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearCatalogCache, markCatalogStale } from "../../../features/sessions/model/catalogCache";
import {
  resetHarnessModelOverlays,
  setHarnessModels,
} from "../../../features/sessions/model/models";
import type { HarnessId } from "../../../features/sessions/model/session";
import {
  HARNESS_IDLE_PARK_MS,
  bindHarnessSession,
  canCompactHarnessContext,
  canRunHarnessTextPrompt,
  runHarnessTextPrompt,
  canRewindHarnessLastTurn,
  compactHarnessContext,
  configureHarnessIdlePark,
  enforceHarnessIdleLimit,
  parkIdleHarnessSession,
  isLiveHarness,
  listHarnesses,
  refreshHarnessCatalogs,
  getHarness,
  registerAddedHarnesses,
  registerHarness,
  resetHarnessIdlePark,
  watchHarnessSession,
  stopHarnessJob,
  applyHarnessSettings,
  cancelHarnessTurn,
  forgetHarnessEarlyStop,
  forgetHarnessSession,
  respondHarnessApproval,
  respondHarnessQuestion,
  sendHarnessTurn,
  steerHarnessTurn,
  generateHarnessBranchName,
  generateHarnessCommitMessage,
  generateHarnessPrContent,
  generateHarnessTitle,
  type HarnessAdapter,
} from "./registry";
import { registerProjectWall } from "./projectWall";
import { pickTextHarness } from "./textHarness";
import { setHarnessAvailability } from "./availabilityState";
import type { SendTurnInput, SteerTurnInput } from "./types";
import { registerBuiltinHarnesses } from "./register";

function stub(
  id: "cursor" | "codex" | "claude" | "pi",
  extra: Partial<HarnessAdapter> = {},
): HarnessAdapter {
  return {
    id,
    live: true,
    async sendTurn(_input: SendTurnInput) {},
    async steerTurn(_input: SteerTurnInput) {},
    async cancelTurn() {},
    respondApproval() {},
    async stopSession() {},
    async forgetSession() {},
    bindSession() {},
    ...extra,
  };
}

describe("harness registry", () => {
  afterEach(() => {
    clearCatalogCache();
    resetHarnessModelOverlays();
    resetHarnessIdlePark();
    vi.useRealTimers();
  });

  it("tracks live adapters", () => {
    registerHarness(stub("cursor"));
    registerHarness(stub("codex"));
    registerHarness(stub("claude"));
    expect(isLiveHarness("cursor")).toBe(true);
    expect(isLiveHarness("codex")).toBe(true);
    expect(isLiveHarness("claude")).toBe(true);
    expect(
      listHarnesses()
        .map((a) => a.id)
        .filter((id) => id === "claude" || id === "codex" || id === "cursor")
        .sort(),
    ).toEqual(["claude", "codex", "cursor"]);
  });

  it("checks the original turn again after waiting behind another steer", async () => {
    let finish!: () => void;
    const steerTurn = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    registerHarness(stub("codex", { steerTurn }));
    const input = { sessionId: "late", harness: "codex" as const, cwd: "/repo", model: "m", text: "more" };
    const first = steerHarnessTurn(input);
    await vi.waitFor(() => expect(steerTurn).toHaveBeenCalledOnce());
    let current = true;
    const later = steerHarnessTurn(input, () => current);
    current = false;
    finish();
    await first;
    await expect(later).rejects.toThrow("The original turn has ended");
    expect(steerTurn).toHaveBeenCalledOnce();
  });

  it("announces readiness when the provider accepts, while preserving the caller's acceptance callback", async () => {
    let accepted!: () => void;
    let finish!: () => void;
    registerHarness(
      stub("codex", {
        async sendTurn(input) {
          accepted = () => input.onAccepted?.();
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
        },
      }),
    );
    const onEvent = vi.fn();
    const onAccepted = vi.fn();
    const sending = sendHarnessTurn({
      harness: "codex",
      sessionId: "readiness",
      cwd: "/tmp",
      model: "codex:gpt-5.4",
      runtimeMode: "supervised",
      text: "Hello",
      onEvent,
      onAccepted,
    });
    await vi.waitFor(() => expect(accepted).toBeDefined());
    expect(onEvent).not.toHaveBeenCalled();
    accepted();
    expect(onEvent).toHaveBeenCalledExactlyOnceWith({ type: "turn.ready" });
    expect(onAccepted).toHaveBeenCalledOnce();
    finish();
    await sending;
  });

  it("advertises isolated text prompt support by harness", () => {
    registerBuiltinHarnesses();
    const ids: HarnessId[] = [
      "claude",
      "codex",
      "cursor",
      "grok",
      "opencode",
      "pi",
      "omp",
      "fx",
      "hermes",
      "antigravity",
    ];

    expect(
      Object.fromEntries(ids.map((id) => [id, canRunHarnessTextPrompt(id)])),
    ).toEqual({
      claude: true,
      codex: true,
      cursor: true,
      grok: true,
      opencode: true,
      pi: true,
      omp: true,
      fx: false,
      hermes: false,
      antigravity: false,
    });
  });

  it("exposes the native compaction support matrix", () => {
    registerBuiltinHarnesses();
    const ids: HarnessId[] = [
      "claude",
      "codex",
      "cursor",
      "grok",
      "opencode",
      "pi",
      "omp",
      "fx",
      "antigravity",
    ];

    expect(
      Object.fromEntries(ids.map((id) => [id, canCompactHarnessContext(id)])),
    ).toEqual({
      claude: true,
      codex: true,
      cursor: false,
      grok: true,
      opencode: true,
      pi: true,
      omp: true,
      fx: false,
      antigravity: false,
    });
  });
  it("advertises and dispatches compaction only when an adapter supports it", async () => {
    const compactContext = vi.fn(async () => undefined);
    registerHarness(stub("codex", { compactContext }));
    registerHarness(stub("claude"));

    expect(canCompactHarnessContext("codex")).toBe(true);
    expect(canCompactHarnessContext("claude")).toBe(false);

    await compactHarnessContext({
      harness: "codex",
      sessionId: "compact-1",
      cwd: "/tmp",
      model: "codex:gpt-5.4",
      runtimeMode: "supervised",
      onEvent: () => undefined,
    });

    expect(compactContext).toHaveBeenCalledOnce();
    await expect(
      compactHarnessContext({
        harness: "claude",
        sessionId: "compact-2",
        cwd: "/tmp",
        model: "claude:sonnet",
        runtimeMode: "supervised",
        onEvent: () => undefined,
      }),
    ).rejects.toThrow("does not support manual compaction");
  });
  it("cancels an isolated text prompt through the adapter lifecycle", async () => {
    const runTextPrompt = vi.fn(() => new Promise<string>(() => undefined));
    const stopTextPrompt = vi.fn(async () => undefined);
    registerHarness(stub("claude", { runTextPrompt, stopTextPrompt }));
    const controller = new AbortController();
    const request = runHarnessTextPrompt({
      harness: "claude",
      cwd: "/tmp",
      prompt: "read-only question",
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(runTextPrompt).toHaveBeenCalledOnce());

    controller.abort();

    await expect(request).rejects.toThrow("By-the-way request cancelled");
    expect(stopTextPrompt).not.toHaveBeenCalled();
  });

  it("does not stop the shared text backend while another prompt is active", async () => {
    const runTextPrompt = vi.fn(() => new Promise<string>(() => undefined));
    const stopTextPrompt = vi.fn(async () => undefined);
    registerHarness(stub("claude", { runTextPrompt, stopTextPrompt }));
    const first = new AbortController();
    const second = new AbortController();
    const firstRequest = runHarnessTextPrompt({
      harness: "claude",
      cwd: "/tmp",
      prompt: "first",
      signal: first.signal,
    });
    const secondRequest = runHarnessTextPrompt({
      harness: "claude",
      cwd: "/tmp",
      prompt: "second",
      signal: second.signal,
    });
    await vi.waitFor(() => expect(runTextPrompt).toHaveBeenCalledTimes(2));
    first.abort();
    await expect(firstRequest).rejects.toThrow("By-the-way request cancelled");
    expect(stopTextPrompt).not.toHaveBeenCalled();
    second.abort();
    await expect(secondRequest).rejects.toThrow("By-the-way request cancelled");
    expect(stopTextPrompt).not.toHaveBeenCalled();
  });

  it("exposes the edit-last-turn support matrix", () => {
    registerBuiltinHarnesses();
    const ids: HarnessId[] = [
      "claude",
      "codex",
      "cursor",
      "grok",
      "opencode",
      "pi",
      "omp",
      "fx",
    ];

    expect(
      Object.fromEntries(ids.map((id) => [id, canRewindHarnessLastTurn(id)])),
    ).toEqual({
      claude: false,
      codex: true,
      cursor: false,
      grok: false,
      opencode: true,
      pi: true,
      omp: true,
      fx: false,
    });
  });

  it("registers Antigravity as a live fx-tier harness", () => {
    registerBuiltinHarnesses();
    expect(isLiveHarness("antigravity")).toBe(true);
    const adapter = listHarnesses().find(
      (adapter) => adapter.id === "antigravity",
    )!;
    expect(adapter.canSteer).toBe(false);
    expect(adapter.bindSession).toBeTypeOf("function");
    expect(adapter.refreshCatalog).toBeTypeOf("function");
    expect(adapter.generateTitle).toBeUndefined();
    expect(adapter.generateCommitMessage).toBeUndefined();
  });

  it("refreshes only the requested catalogs", async () => {
    const pi = vi.fn(async () => undefined);
    const claude = vi.fn(async () => undefined);
    registerHarness(stub("pi", { refreshCatalog: pi }));
    registerHarness(stub("claude", { refreshCatalog: claude }));

    await refreshHarnessCatalogs(["claude"]);

    expect(claude).toHaveBeenCalledOnce();
    expect(pi).not.toHaveBeenCalled();
  });

  it("does not spawn a catalog probe twice after a live list lands", async () => {
    const pi = vi.fn(async () => {
      setHarnessModels("pi", [
        {
          id: "pi:opus",
          harness: "pi",
          name: "Opus",
          nativeId: "anthropic/opus",
        },
      ]);
    });
    registerHarness(stub("pi", { refreshCatalog: pi }));

    await refreshHarnessCatalogs(["pi"]);
    await refreshHarnessCatalogs(["pi"]);

    expect(pi).toHaveBeenCalledOnce();
  });

  it("forces a catalog probe past the live-list skip on request", async () => {
    const pi = vi.fn(async () => {
      setHarnessModels("pi", [
        {
          id: "pi:opus",
          harness: "pi",
          name: "Opus",
          nativeId: "anthropic/opus",
        },
      ]);
    });
    registerHarness(stub("pi", { refreshCatalog: pi }));

    await refreshHarnessCatalogs(["pi"]);
    await refreshHarnessCatalogs(["pi"], { force: true });

    expect(pi).toHaveBeenCalledTimes(2);
  });

  it("skips catalog refresh when no harness is in use", async () => {
    const pi = vi.fn(async () => undefined);
    registerHarness(stub("pi", { refreshCatalog: pi }));
    await refreshHarnessCatalogs([]);
    expect(pi).not.toHaveBeenCalled();
  });

  it("refreshes a live catalog again once its saved timestamp becomes stale", async () => {
    const refreshCatalog = vi.fn(async () => {
      setHarnessModels("pi", [{ id: "pi:live", harness: "pi", name: "Live" }]);
    });
    registerHarness(stub("pi", { refreshCatalog }));
    await refreshHarnessCatalogs(["pi"]);
    markCatalogStale("pi");
    await refreshHarnessCatalogs(["pi"]);
    expect(refreshCatalog).toHaveBeenCalledTimes(2);
  });

  it("deduplicates concurrent catalog probes and backs off failures for ten minutes", async () => {
    vi.useFakeTimers();
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const refreshCatalog = vi.fn(async () => { throw new Error("fake CLI unavailable"); });
    registerHarness(stub("pi", { refreshCatalog }));
    await Promise.all([refreshHarnessCatalogs(["pi"]), refreshHarnessCatalogs(["pi"])]);
    await refreshHarnessCatalogs(["pi"]);
    expect(refreshCatalog).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(10 * 60_000);
    await refreshHarnessCatalogs(["pi"]);
    expect(refreshCatalog).toHaveBeenCalledTimes(2);
    // Even explicit refreshes respect a broken CLI's failure cooldown.
    await refreshHarnessCatalogs(["pi"], { force: true });
    expect(refreshCatalog).toHaveBeenCalledTimes(2);
    debug.mockRestore();
  });

  it("backs off adapters that swallow CLI errors without updating the catalog", async () => {
    vi.useFakeTimers();
    const refreshCatalog = vi.fn(async () => undefined);
    registerHarness(stub("pi", { refreshCatalog }));
    await refreshHarnessCatalogs(["pi"]);
    await refreshHarnessCatalogs(["pi"]);
    expect(refreshCatalog).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(10 * 60_000);
    await refreshHarnessCatalogs(["pi"]);
    expect(refreshCatalog).toHaveBeenCalledTimes(2);
  });

  it("does not mistake another harness's publication for a successful refresh", async () => {
    const pi = vi.fn(async () => undefined);
    registerHarness(stub("pi", { refreshCatalog: pi }));
    registerHarness(stub("cursor", { refreshCatalog: async () => {
      setHarnessModels("cursor", [{ id: "cursor:live", harness: "cursor", name: "Live" }]);
    } }));
    await refreshHarnessCatalogs(["pi", "cursor"]);
    await refreshHarnessCatalogs(["pi"]);
    expect(pi).toHaveBeenCalledOnce();
  });

  it("parks a live child a few minutes after the turn settles", async () => {
    vi.useFakeTimers();
    const stopSession = vi.fn(async () => undefined);
    registerHarness(stub("cursor", { stopSession }));

    await sendHarnessTurn({
      harness: "cursor",
      sessionId: "s1",
      cwd: "/tmp",
      model: "cursor:composer-2.5",
      text: "hi",
      runtimeMode: "supervised",
      onEvent: () => undefined,
    });

    expect(stopSession).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(HARNESS_IDLE_PARK_MS - 1);
    expect(stopSession).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(stopSession).toHaveBeenCalledWith("s1");
  });

  it("reschedules parking while a job or provider turn is alive and skips the idle limit", async () => {
    vi.useFakeTimers();
    let working = true;
    const stopSession = vi.fn(async () => undefined);
    registerHarness(stub("claude", { stopSession, hasLiveWork: () => working }));
    await sendHarnessTurn({ harness: "claude", sessionId: "job-session", cwd: "/tmp",
      model: "claude:sonnet", text: "background", runtimeMode: "supervised", onEvent: () => undefined });
    configureHarnessIdlePark({ limit: () => 0, keep: () => false });
    enforceHarnessIdleLimit();
    await vi.advanceTimersByTimeAsync(HARNESS_IDLE_PARK_MS);
    expect(stopSession).not.toHaveBeenCalled();
    working = false;
    await vi.advanceTimersByTimeAsync(HARNESS_IDLE_PARK_MS);
    expect(stopSession).toHaveBeenCalledExactlyOnceWith("job-session");
  });

  it("routes session watchers, job stops and live settings through the adapter", async () => {
    const unsubscribe = vi.fn(); const stopJob = vi.fn(async () => undefined);
    const applySettings = vi.fn(async () => ({ status: "applied" as const }));
    const watchSession = vi.fn(() => unsubscribe);
    registerHarness(stub("claude", { stopJob, applySettings, watchSession }));
    const watcher = { jobs: vi.fn(), turnStarted: vi.fn(() => vi.fn()), turnEnded: vi.fn() };
    expect(watchHarnessSession("claude", "s1", watcher)).toBe(unsubscribe);
    expect(watchSession).toHaveBeenCalledWith("s1", expect.any(Object));
    await stopHarnessJob("claude", "s1", "job1");
    expect(stopJob).toHaveBeenCalledWith("s1", "job1");
    const input = { harness: "claude" as const, sessionId: "s1", cwd: "/repo", model: "claude:sonnet",
      runtimeMode: "supervised" as const, onEvent: vi.fn() };
    expect(await applyHarnessSettings(input)).toEqual({ status: "applied" });
    expect(applySettings).toHaveBeenCalledWith(input);
    registerHarness(stub("claude"));
    expect(await applyHarnessSettings(input)).toEqual({ status: "applied" });
  });
  describe("idle limit", () => {
    const turn = (sessionId: string) =>
      sendHarnessTurn({
        harness: "cursor",
        sessionId,
        cwd: "/tmp",
        model: "cursor:composer-2.5",
        text: "hi",
        runtimeMode: "supervised",
        onEvent: () => undefined,
      });

    it("parks a hidden idle child once, preserving resume state and live work", async () => {
      vi.useFakeTimers();
      const stopSession = vi.fn(async () => undefined);
      const forgetSession = vi.fn(async () => undefined);
      let working = true;
      registerHarness(stub("cursor", { stopSession, forgetSession, hasLiveWork: () => working }));
      await turn("waiting");
      await vi.advanceTimersByTimeAsync(250);
      parkIdleHarnessSession("waiting");
      expect(stopSession).not.toHaveBeenCalled();

      working = false;
      parkIdleHarnessSession("waiting");
      expect(stopSession).toHaveBeenCalledExactlyOnceWith("waiting");
      parkIdleHarnessSession("waiting");
      await vi.advanceTimersByTimeAsync(HARNESS_IDLE_PARK_MS);
      expect(stopSession).toHaveBeenCalledTimes(1);
      expect(forgetSession).not.toHaveBeenCalled();
    });

    it("parks the longest-idle child once too many are warm", async () => {
      vi.useFakeTimers();
      const stopSession = vi.fn(async () => undefined);
      registerHarness(stub("cursor", { stopSession }));
      configureHarnessIdlePark({ limit: () => 2, keep: () => false });

      for (const id of ["s1", "s2", "s3"]) await turn(id);
      await vi.advanceTimersByTimeAsync(0);
      expect(stopSession.mock.calls).toEqual([["s1"]]);

      // The rest still park on the idle timer.
      await vi.advanceTimersByTimeAsync(HARNESS_IDLE_PARK_MS);
      expect(stopSession.mock.calls.flat().sort()).toEqual(["s1", "s2", "s3"]);
    });

    it("spares the conversation on screen and never counts a running turn", async () => {
      vi.useFakeTimers();
      const stopSession = vi.fn(async () => undefined);
      let finishRunning!: () => void;
      registerHarness(
        stub("cursor", {
          stopSession,
          async sendTurn(input) {
            if (input.sessionId !== "running") return;
            await new Promise<void>((resolve) => {
              finishRunning = resolve;
            });
          },
        }),
      );
      configureHarnessIdlePark({
        limit: () => 1,
        keep: (id) => id === "viewed",
      });

      const running = turn("running");
      await turn("viewed");
      await turn("other");
      await vi.advanceTimersByTimeAsync(0);
      expect(stopSession.mock.calls).toEqual([["other"]]);

      finishRunning();
      await running;
      await vi.advanceTimersByTimeAsync(0);
      expect(stopSession.mock.calls).toEqual([["other"], ["running"]]);
    });

    it("parks every idle child at a limit of zero, including the one on screen", async () => {
      vi.useFakeTimers();
      const stopSession = vi.fn(async () => undefined);
      registerHarness(stub("cursor", { stopSession }));
      configureHarnessIdlePark({ limit: () => 0, keep: () => true });

      await turn("viewed");
      await vi.advanceTimersByTimeAsync(0);
      expect(stopSession).toHaveBeenCalledWith("viewed");
    });

    it("applies a lowered limit straight away", async () => {
      vi.useFakeTimers();
      const stopSession = vi.fn(async () => undefined);
      registerHarness(stub("cursor", { stopSession }));
      let limit = 3;
      configureHarnessIdlePark({ limit: () => limit, keep: () => false });

      for (const id of ["s1", "s2", "s3"]) await turn(id);
      await vi.advanceTimersByTimeAsync(0);
      expect(stopSession).not.toHaveBeenCalled();

      limit = 1;
      enforceHarnessIdleLimit();
      expect(stopSession.mock.calls).toEqual([["s1"], ["s2"]]);
    });
  });

  it("serializes provider-state operations per session", async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const compactContext = vi.fn(async (input: { sessionId: string }) => {
      order.push(`start:${input.sessionId}`);
      if (input.sessionId === "s1") {
        markFirstStarted();
        await firstGate;
      }
      order.push(`end:${input.sessionId}`);
    });
    registerHarness(stub("codex", { compactContext }));

    const compact1 = compactHarnessContext({
      harness: "codex",
      sessionId: "s1",
      cwd: "/tmp",
      model: "codex:gpt-5.4",
      runtimeMode: "supervised",
      onEvent: () => undefined,
    });
    await firstStarted;
    const compact2 = compactHarnessContext({
      harness: "codex",
      sessionId: "s1",
      cwd: "/tmp",
      model: "codex:gpt-5.4",
      runtimeMode: "supervised",
      onEvent: () => undefined,
    });
    const independent = compactHarnessContext({
      harness: "codex",
      sessionId: "s2",
      cwd: "/tmp",
      model: "codex:gpt-5.4",
      runtimeMode: "supervised",
      onEvent: () => undefined,
    });

    await independent;
    expect(order).toEqual(["start:s1", "start:s2", "end:s2"]);
    releaseFirst();
    await Promise.all([compact1, compact2]);
    expect(order).toEqual([
      "start:s1",
      "start:s2",
      "end:s2",
      "end:s1",
      "start:s1",
      "end:s1",
    ]);
  });

  it("asks the project wall before anything leaves for an agent", async () => {
    const reached = vi.fn(async () => null as never);
    registerHarness(stub("cursor", {
      sendTurn: reached, steerTurn: reached, compactContext: reached, runTextPrompt: reached,
      generateTitle: reached, generateCommitMessage: reached, generatePrContent: reached, generateBranchName: reached,
    }));
    const check = vi.fn(async () => { throw new Error("walled"); });
    const unregister = registerProjectWall({ check, limits: () => true, blocks: () => true });
    const turn = {
      harness: "cursor" as const, sessionId: "walled", cwd: "/clients/acme", model: "cursor:auto",
      runtimeMode: "supervised" as const, text: "Client detail", onEvent: () => undefined,
    };
    try {
      for (const attempt of [
        () => sendHarnessTurn(turn),
        () => steerHarnessTurn(turn),
        () => compactHarnessContext(turn),
        () => runHarnessTextPrompt({ harness: "cursor", cwd: turn.cwd, prompt: "Client detail" }),
        () => generateHarnessTitle("cursor", { sessionId: "walled", cwd: turn.cwd, message: "Client detail" }),
        () => generateHarnessCommitMessage("cursor", turn.cwd),
        () => generateHarnessPrContent("cursor", turn.cwd),
        () => generateHarnessBranchName("cursor", turn.cwd, "Client detail"),
      ]) {
        await expect(attempt()).rejects.toThrow("walled");
      }
      expect(check).toHaveBeenCalledTimes(8);
      expect(check).toHaveBeenCalledWith("cursor", "/clients/acme", "walled");
      expect(reached).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it.each([
    ["a Stop", () => cancelHarnessTurn("cursor", "starting")],
    ["a deleted chat", () => forgetHarnessSession("cursor", "starting")],
  ])("does not start a turn after %s during its wall check", async (_name, stop) => {
    const reached = vi.fn(async () => {});
    registerHarness(stub("cursor", { sendTurn: reached, compactContext: reached }));
    let pass!: () => void;
    const check = vi.fn(() => new Promise<void>(resolve => { pass = resolve; }));
    const unregister = registerProjectWall({ check, limits: () => true, blocks: () => false });
    const turn = {
      harness: "cursor" as const, sessionId: "starting", cwd: "/repo", model: "cursor:auto",
      runtimeMode: "supervised" as const, text: "Go", onEvent: () => undefined,
    };
    try {
      for (const start of [() => sendHarnessTurn(turn), () => compactHarnessContext(turn)]) {
        check.mockClear();
        const starting = start();
        await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
        await stop();
        pass();
        await starting;
        expect(reached).not.toHaveBeenCalled();
      }
      const next = sendHarnessTurn(turn);
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(2));
      pass();
      await next;
      expect(reached).toHaveBeenCalledOnce();
    } finally {
      unregister();
    }
  });

  it("keeps a steer out of the turn that starts during its wall check", async () => {
    const steerTurn = vi.fn(async () => {});
    const ends: (() => void)[] = [];
    registerHarness(stub("cursor", { steerTurn, sendTurn: () => new Promise<void>(resolve => { ends.push(resolve); }) }));
    const turn = {
      harness: "cursor" as const, sessionId: "steered", cwd: "/repo", model: "cursor:auto",
      runtimeMode: "supervised" as const, text: "Go", onEvent: () => undefined,
    };
    const first = sendHarnessTurn(turn);
    await vi.waitFor(() => expect(ends).toHaveLength(1));
    let pass!: () => void;
    let held = true;
    const unregister = registerProjectWall({
      check: () => held ? new Promise<void>(resolve => { held = false; pass = resolve; }) : Promise.resolve(),
      limits: () => true,
      blocks: () => false,
    });
    try {
      const steer = steerHarnessTurn(turn);
      const refused = expect(steer).rejects.toThrow("The original turn has ended");
      await vi.waitFor(() => expect(held).toBe(false));
      ends[0]();
      await first;
      const second = sendHarnessTurn(turn);
      await vi.waitFor(() => expect(ends).toHaveLength(2));
      pass();
      await refused;
      expect(steerTurn).not.toHaveBeenCalled();
      ends[1]();
      await second;
    } finally {
      unregister();
    }
  });

  it("keeps an answer from an agent whose project became a client's mid-turn, and stops it", async () => {
    const ends: (() => void)[] = [];
    const respondApproval = vi.fn();
    const respondQuestion = vi.fn();
    const cancelTurn = vi.fn(async () => ends.at(-1)!());
    registerHarness(stub("cursor", {
      respondApproval, respondQuestion, cancelTurn, sendTurn: () => new Promise<void>(resolve => { ends.push(resolve); }),
    }));
    let walled = false;
    const check = vi.fn(async () => {
      if (walled) {
        throw new Error("walled");
      }
    });
    const unregister = registerProjectWall({ check, limits: () => true, blocks: () => false });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const answer = { kind: "answered" as const, answers: {} };
    const start = () => sendHarnessTurn({
      harness: "cursor", sessionId: "asked", cwd: "/repo", model: "cursor:auto",
      runtimeMode: "supervised", text: "Go", onEvent: () => undefined,
    });
    try {
      let turn = start();
      await vi.waitFor(() => expect(ends).toHaveLength(1));
      respondHarnessApproval("cursor", "asked", 1, "allow");
      expect(await respondHarnessQuestion("cursor", "asked", 2, answer)).toBe(true);
      expect(respondApproval).toHaveBeenCalledWith("asked", 1, "allow");
      expect(respondQuestion).toHaveBeenCalledWith("asked", 2, answer);
      expect(check).toHaveBeenLastCalledWith("cursor", "/repo", "asked");

      walled = true;
      respondHarnessApproval("cursor", "asked", 3, "deny");
      respondHarnessQuestion("cursor", "asked", 4, { kind: "skipped" });
      expect(respondApproval).toHaveBeenLastCalledWith("asked", 3, "deny");
      expect(respondQuestion).toHaveBeenLastCalledWith("asked", 4, { kind: "skipped" });
      expect(cancelTurn).not.toHaveBeenCalled();

      respondHarnessApproval("cursor", "asked", 5, "allow");
      await turn;
      expect(cancelTurn).toHaveBeenCalledOnce();
      walled = false;
      turn = start();
      await vi.waitFor(() => expect(ends).toHaveLength(2));
      walled = true;
      expect(await respondHarnessQuestion("cursor", "asked", 6, answer)).toBe(false);
      await turn;
      expect(cancelTurn).toHaveBeenCalledTimes(2);
      expect(respondApproval).toHaveBeenCalledTimes(2);
      expect(respondQuestion).toHaveBeenCalledTimes(2);
    } finally {
      unregister();
      warn.mockRestore();
    }
  });

  it("drops an answer whose turn ended while the wall was checked", async () => {
    const ends: (() => void)[] = [];
    const respondApproval = vi.fn();
    const cancelTurn = vi.fn();
    registerHarness(stub("cursor", {
      respondApproval, cancelTurn, sendTurn: () => new Promise<void>(resolve => { ends.push(resolve); }),
    }));
    let held: { pass(): void; fail(error: Error): void } | undefined;
    let hold = false;
    const check = vi.fn(() => hold
      ? new Promise<void>((pass, fail) => { held = { pass, fail }; })
      : Promise.resolve());
    const unregister = registerProjectWall({ check, limits: () => true, blocks: () => false });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const start = () => sendHarnessTurn({
      harness: "cursor", sessionId: "late", cwd: "/repo", model: "cursor:auto",
      runtimeMode: "supervised", text: "Go", onEvent: () => undefined,
    });
    try {
      for (const outcome of ["pass", "fail"] as const) {
        hold = false;
        const first = start();
        const at = ends.length;
        await vi.waitFor(() => expect(ends).toHaveLength(at + 1));
        hold = true;
        respondHarnessApproval("cursor", "late", 1, "allow");
        ends.at(-1)!();
        await first;
        hold = false;
        const second = start();
        await vi.waitFor(() => expect(ends).toHaveLength(at + 2));
        // The next turn may ask under the same number.
        held![outcome](new Error("walled"));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(respondApproval).not.toHaveBeenCalled();
        expect(cancelTurn).not.toHaveBeenCalled();
        ends.at(-1)!();
        await second;
      }
    } finally {
      unregister();
      warn.mockRestore();
    }
  });

  it("answers Claude and Codex at once, without asking the wall", () => {
    const respondApproval = vi.fn();
    const respondQuestion = vi.fn(() => undefined);
    registerHarness(stub("claude", { respondApproval, respondQuestion }));
    const check = vi.fn(async () => {});
    const unregister = registerProjectWall({ check, limits: (harness) => harness !== "claude", blocks: () => false });
    try {
      respondHarnessApproval("claude", "s1", 1, "allow");
      expect(respondApproval).toHaveBeenCalledWith("s1", 1, "allow");
      expect(respondHarnessQuestion("claude", "s1", 2, { kind: "answered", answers: {} })).toBeUndefined();
      expect(check).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it("keeps a steer out of a turn that Stop reached during its wall check", async () => {
    const steerTurn = vi.fn(async () => {});
    let end!: () => void;
    registerHarness(stub("cursor", { steerTurn, sendTurn: () => new Promise<void>(resolve => { end = resolve; }) }));
    const turn = {
      harness: "cursor" as const, sessionId: "stopped", cwd: "/repo", model: "cursor:auto",
      runtimeMode: "supervised" as const, text: "Go", onEvent: () => undefined,
    };
    const running = sendHarnessTurn(turn);
    await vi.waitFor(() => expect(end).toBeDefined());
    let pass!: () => void;
    const check = vi.fn(() => new Promise<void>(resolve => { pass = resolve; }));
    const unregister = registerProjectWall({ check, limits: () => true, blocks: () => false });
    try {
      const refused = expect(steerHarnessTurn(turn)).rejects.toThrow("The original turn has ended");
      await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
      await cancelHarnessTurn("cursor", "stopped");
      pass();
      await refused;
      expect(steerTurn).not.toHaveBeenCalled();
    } finally {
      unregister();
      end();
      await running;
    }
  });

  it("passes on that the app starts a new message, to agents that keep an early Stop", () => {
    const forgetEarlyStop = vi.fn();
    registerHarness(stub("cursor", { forgetEarlyStop }));
    registerHarness(stub("grok"));
    forgetHarnessEarlyStop("cursor", "chat");
    forgetHarnessEarlyStop("grok", "chat");
    expect(forgetEarlyStop).toHaveBeenCalledExactlyOnceWith("chat");
  });

  it("tells the adapter whether the turn Stop reached was still held back", async () => {
    const cancelTurn = vi.fn(async () => {});
    const ends: (() => void)[] = [];
    const sendTurn = vi.fn(() => new Promise<void>(resolve => { ends.push(resolve); }));
    registerHarness(stub("cursor", { cancelTurn, sendTurn }));
    const turn = {
      harness: "cursor" as const, sessionId: "early", cwd: "/repo", model: "cursor:auto",
      runtimeMode: "supervised" as const, text: "Go", onEvent: () => undefined,
    };
    // Nothing sent yet: the app is still preparing the message.
    await cancelHarnessTurn("cursor", "early");
    expect(cancelTurn).toHaveBeenLastCalledWith("early", { heldBack: false });
    let pass!: () => void;
    const check = vi.fn(() => new Promise<void>(resolve => { pass = resolve; }));
    const unregister = registerProjectWall({ check, limits: () => true, blocks: () => false });
    try {
      // Held at the wall check: the registry stops it; the adapter never sees it.
      const held = sendHarnessTurn(turn);
      await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
      await cancelHarnessTurn("cursor", "early");
      expect(cancelTurn).toHaveBeenLastCalledWith("early", { heldBack: true });
      pass();
      await held;
      expect(sendTurn).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
    // Handed to the adapter: the cancel is the adapter's to act on.
    const running = sendHarnessTurn(turn);
    await vi.waitFor(() => expect(sendTurn).toHaveBeenCalledOnce());
    await cancelHarnessTurn("cursor", "early");
    expect(cancelTurn).toHaveBeenLastCalledWith("early", { heldBack: false });
    ends[0]();
    await running;
  });

  it("writes a client project's commit messages with an agent its wall lets in", () => {
    setHarnessAvailability({ claude: true, cursor: true } as Record<HarnessId, boolean>);
    const unregister = registerProjectWall({
      check: async () => {},
      limits: (harness) => harness === "cursor",
      blocks: (harness, cwd) => cwd === "/clients/acme" && harness === "cursor",
    });
    try {
      expect(pickTextHarness("cursor", "/clients/acme")).toBe("claude");
      expect(pickTextHarness("cursor", "/repo")).toBe("cursor");
    } finally {
      unregister();
      setHarnessAvailability({} as Record<HarnessId, boolean>);
    }
  });

  it("binds a restored session and forwards its task panels", () => {
    const bindSession = vi.fn();
    const restoreTaskLists = vi.fn();
    registerHarness(stub("claude", { bindSession, restoreTaskLists }));
    const taskList = {
      key: "claude-tasks",
      items: [{ id: "1", text: "Write tests", status: "pending" as const }],
    };

    bindHarnessSession("claude", "s1", "sess_1", "/repo", "work", [
      { id: "b1", role: "user", text: "go" },
      { id: "b2", role: "tasks", text: "Write tests", taskList },
    ]);
    bindHarnessSession("claude", "s2", "sess_2", "/repo");

    expect(bindSession).toHaveBeenCalledWith("s1", "sess_1", "/repo", "work");
    expect(bindSession).toHaveBeenCalledWith(
      "s2",
      "sess_2",
      "/repo",
      undefined,
    );
    expect(restoreTaskLists).toHaveBeenCalledTimes(1);
    expect(restoreTaskLists).toHaveBeenCalledWith("s1", [taskList]);
  });
});

describe("an added agent's adapter", () => {
  it("is made when a chat first needs it, once, and only for an added agent's id", async () => {
    const bindSession = vi.fn();
    const make = vi.fn((id) => ({ ...stub("codex", { bindSession }), id }));
    registerAddedHarnesses(make);
    // Saved chats come back before the list of agents is read.
    bindHarnessSession("acp-mine", "chat-1", "native-1", "/repo");
    expect(isLiveHarness("acp-mine")).toBe(true);
    expect(getHarness("acp-mine")).toBe(getHarness("acp-mine"));
    expect(make.mock.calls).toEqual([["acp-mine"]]);
    expect(bindSession).toHaveBeenCalledTimes(1);
    expect(getHarness("made-up" as HarnessId)).toBeUndefined();
    expect(getHarness("acp-" as HarnessId)).toBeUndefined();
  });

  it("is asked for its models even when no chat used it yet", async () => {
    const refreshCatalog = vi.fn(async () => {});
    registerAddedHarnesses((id) => ({ ...stub("codex", { refreshCatalog }), id }));
    await refreshHarnessCatalogs(["acp-unused"], { force: true });
    expect(refreshCatalog).toHaveBeenCalledTimes(1);
  });
});
