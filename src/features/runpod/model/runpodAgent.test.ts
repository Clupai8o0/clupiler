import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { RUNPOD_GUIDE } from "./runpodGuide";
import { appRunpodDeps, handleRunpodAction, type RunpodAgentDeps } from "./runpodAgent";
import type {
  RunpodGpuOffer,
  RunpodQuote,
  RunpodSnapshot,
} from "./runpodApi";

const setupInput = {
  name: "DeepSeek",
  model: "owner/model",
  contextTokens: 131072,
  gpus: [{ id: "NVIDIA H200", count: 2 }],
  volumeGb: 250,
  maxMinutes: 180,
  quietMinutes: 30,
  limitUsd: 5,
};

const quote: RunpodQuote = {
  id: "quote-1",
  chat: "chat-1",
  madeAt: 100,
  expiresAt: 1900,
  setup: {
    ...setupInput,
    id: "",
    revision: "",
    args: [],
    gpus: [{ id: "NVIDIA H200", count: 2 }],
  },
  gpuIndex: 0,
  gpuName: "NVIDIA H200",
  gpuMemoryGb: 141,
  stock: "medium",
  dataCenter: "US",
  modelBytes: 1,
  volumeId: null,
  needsDownload: true,
  gpuHour: 4,
  diskHour: 0.1,
  downloadHour: 0.2,
  storageMonth: 10,
  readyMinutes: [5, 10],
  estimateUsd: 12,
  limitUsd: 5,
  limitMinutes: 60,
  warnings: [],
};

const offer: RunpodGpuOffer = {
  id: "NVIDIA H200",
  name: "NVIDIA H200",
  memoryGb: 141,
  maxCount: 8,
  priceHour: 2,
  stock: "medium",
  dataCenters: [{ id: "US", stock: "medium" }],
};

const snapshot: RunpodSnapshot = {
  rev: 1,
  hasKey: true,
  balanceUsd: 40,
  quotes: [],
  asks: [],
  budget: null,
  together: { limitUsd: 40, usedUsd: 5, leftUsd: 35 },
  runs: [{
    id: "run-1",
    localUrl: "http://127.0.0.1:8000/v1", localPort: 8000, selfStopProven: true,
    agentUsd: 0,
    budgetId: null,
    told: false,
    chat: quote.chat,
    steps: [],
    loaded: null,
    warming: false,
    quote,
    phase: "ready",
    since: 100,
    startedAt: 90,
    readyAt: 110,
    endedAt: null,
    endBy: 300,
    limitUsd: 5,
    lastActive: 120,
    pods: [
      {
        name: "pod-name",
        id: "pod-secret-id",
        kind: "gpu",
        askedAt: 80,
        endedAt: null,
        rate: 2,
        stopAt: 130,
      },
    ],
    queuedId: null,
    progress: 1,
    stopReason: null,
    note: "Ready to use",
    log: null,
    live: {
      at: 125,
      running: 1,
      waiting: 0,
      tokensPerSecond: 42,
      gpuUse: [70, 60],
      gpuMemory: [80, 50],
      cacheUse: 0.4,
      linked: true,
    },
    spentUsd: 1.25,
    limitAt: null,
    offAt: 200,
    offWhy: "quiet",
    queueAsked: null,
  }],
  past: [],
  setups: [],
  volumes: [],
  unknown: [],
  unknownAt: 120,
  problem: null,
  now: 120,
};

function deps(overrides: Partial<RunpodAgentDeps> = {}): RunpodAgentDeps {
  return {
    state: vi.fn(async () => snapshot),
    gpus: vi.fn(async () => [offer]),
    quote: vi.fn(async () => quote),
    balance: vi.fn(async () => 40),
    stop: vi.fn(async () => {}),
    agentStart: vi.fn(async () => ({ started: true, runId: "run-1", why: null })),
    agentExtend: vi.fn(async () => ({ done: true, askId: null, why: null })),
    agentAsk: vi.fn(async () => ({ done: false, askId: "ask-1", why: null })),
    picture: vi.fn(),
    pictureResult: vi.fn(),
    bill: vi.fn(async (runId: string) => ({ runId, estimateUsd: 1, billedUsd: 1.1, note: "" })),
    ...overrides,
  };
}

describe("runpod agent actions", () => {
  it("returns the guide with both storage options and what can change on the card", async () => {
    expect(await handleRunpodAction("runpod.guide", {}, deps())).toEqual({
      text: RUNPOD_GUIDE,
    });
    expect(RUNPOD_GUIDE).toMatch(/\| temporary \| .*true/);
    expect(RUNPOD_GUIDE).toMatch(/\| volumeGb \| Optional/);
    for (const words of ["any data centre", "paid GPU", "several days", "AMD", "30 minutes",
      "runpod.start", "runpod.extend", "runpod.stop", "runpod.bill", "runpod.key", "runpod.budget",
      "runpod.limit", "runpod.delete", "Same as last time"]) {
      expect(RUNPOD_GUIDE).toContain(words);
    }
    // The whole thing is a chat: nothing to open, and the key never goes through it.
    expect(RUNPOD_GUIDE).not.toMatch(/Runpod page|See all details|Settings/);
    expect(RUNPOD_GUIDE).toContain("Never ask for the Runpod key in a message");
    const pictures = RUNPOD_GUIDE.split("## Pictures")[1].split("## ")[0];
    expect(pictures).toContain("monocode app runpod.image --json");
    expect(pictures).toContain("runpod.image.result");
    expect(pictures).toContain("pictures folder inside this chat's folder");
  });

  it("does not expose a model lookup action", async () => {
    await expect(handleRunpodAction("runpod.model", {}, deps())).rejects.toThrow(/Unknown runpod action/);
  });

  it("summarizes status without the key, local address or pod ids", async () => {
    const secret = { ...snapshot, key: "runpod-secret-key" } as RunpodSnapshot;
    const result = await handleRunpodAction(
      "runpod.status",
      {},
      deps({ state: vi.fn(async () => secret) }),
    );
    expect(result).toEqual({
      together: snapshot.together,
      budget: null,
      waiting: null,
      balanceUsd: 40,
      coversHours: 20,
      hasKey: true,
      setups: [],
      recent: [],
      storage: [],
      unknownPods: [],
      note: null,
      runs: [{
        id: "run-1", kind: "text", modelName: "model", startedByThisChat: false,
        progress: { headline: "Ready", percent: null, minutesLeft: null },
        phase: "ready",
        note: "Ready to use",
        spent: 1.25,
        limit: 5,
        offAt: 200,
        gpu: "NVIDIA H200",
        model: "owner/model",
        live: {
          at: 125,
          running: 1,
          waiting: 0,
          tokensPerSecond: 42,
          gpuUse: [70, 60],
          gpuMemory: [80, 50],
          cacheUse: 0.4,
          linked: true,
        },
      }],
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain("runpod-secret-key");
    expect(text).not.toContain("127.0.0.1");
    expect(text).not.toContain("pod-secret-id");
    expect(text).not.toContain("pod-name");
  });

  it("reports status before a run from the problem and quote", async () => {
    expect(
      await handleRunpodAction(
        "runpod.status",
        {},
        deps({
          state: vi.fn(async () => ({
            ...snapshot,
            runs: [],
            quotes: [quote],
            problem: "No key saved",
          })),
        }),
        "chat-1",
      ),
    ).toMatchObject({
      runs: [], coversHours: null, note: "No key saved", waiting: quote,
    });
  });

  it("counts live pods, reports measurements and only lists models on this account", async () => {
    const volume = { id: "v", name: "v", sizeGb: 80, dataCenter: "us", monthUsd: 9, elsewhere: false };
    const state = {
      ...snapshot,
      runs: [{ ...snapshot.runs[0], phase: "loading" as const, progress: null, loaded: 0.6,
        quote: { ...quote, modelBytes: 60e9 } }],
      setups: [quote.setup],
      volumes: [
        { ...volume, models: ["org/one@abc", "org/one@def"] },
        { ...volume, elsewhere: true, models: ["org/another@abc"] },
      ],
      unknown: [
        { id: "u1", name: "one", status: "RUNNING", costHour: 3 },
        { id: "u2", name: "two", status: "EXITED", costHour: 7 },
      ],
    };
    const d = deps({ state: async () => state });
    expect(await handleRunpodAction("runpod.status", {}, d)).toMatchObject({
      balanceUsd: 40, coversHours: 8,
      runs: [{ progress: { headline: "Loading the model 60%", percent: 60, minutesLeft: { min: 1, max: 2 } } }],
      storage: [{ id: "v", name: "v", sizeGb: 80, monthUsd: 9, models: ["org/one", "org/one"] }],
      setups: [{ name: "DeepSeek", id: "", model: "owner/model", temporary: false, limitUsd: 5 }],
      unknownPods: [{ name: "one", status: "RUNNING", costHour: 3 }, { name: "two", status: "EXITED", costHour: 7 }],
    });
    expect(JSON.stringify(await handleRunpodAction("runpod.status", {}, d))).not.toContain("u1");
    const proposed = await handleRunpodAction("runpod.propose", { setup: setupInput }, d);
    expect(proposed).toMatchObject({ coversHours: 40 / 9.1 });
  });

  it("never passes on an old balance, or a time that leaves out other pods", async () => {
    const offline = deps({ balance: vi.fn().mockRejectedValue("Offline"), state: async () => ({ ...snapshot, balanceUsd: 50 }) });
    const unknown = { balanceUsd: null, coversHours: null };
    expect(await handleRunpodAction("runpod.status", {}, offline)).toMatchObject(unknown);
    expect(await handleRunpodAction("runpod.propose", { setup: setupInput }, offline)).toMatchObject(unknown);
    // Another account's key was set after the balance was read.
    const switched = deps({ state: async () => ({ ...snapshot, balanceUsd: null }) });
    expect(await handleRunpodAction("runpod.status", {}, switched)).toMatchObject(unknown);
    const old = deps({ state: async () => ({ ...snapshot, unknownAt: snapshot.now - 121 }) });
    expect(await handleRunpodAction("runpod.status", {}, old)).toMatchObject({ balanceUsd: 40, coversHours: null, unknownPods: null });
    const unpriced = { ...snapshot, unknown: [{ id: "u", name: "new", status: "RUNNING", costHour: 0 }] };
    const unconfirmed = { ...snapshot, runs: [{ ...snapshot.runs[0], phase: "starting" as const,
      pods: [{ ...snapshot.runs[0].pods[0], id: null, endedAt: null }] }] };
    for (const state of [unpriced, unconfirmed]) {
      expect(await handleRunpodAction("runpod.status", {}, deps({ state: async () => state })))
        .toMatchObject({ balanceUsd: 40, coversHours: null });
    }
  });

  it("stops only the current run and can read an older bill", async () => {
    const d = deps();
    for (const action of ["runpod.stop", "runpod.bill"]) {
      await expect(handleRunpodAction(action, { run: "", other: 1 }, d)).rejects.toThrow(/Unknown/);
    }
    await expect(handleRunpodAction("runpod.stop", { run: "old" }, d)).rejects.toThrow("That GPU is not on");
    expect(d.stop).not.toHaveBeenCalled();
    expect(await handleRunpodAction("runpod.stop", { run: "run-1" }, d)).toEqual({ stopping: true });
    expect(d.stop).toHaveBeenCalledExactlyOnceWith("run-1");
    expect(await handleRunpodAction("runpod.bill", { run: "old" }, d))
      .toEqual({ runId: "old", estimateUsd: 1, billedUsd: 1.1, note: "" });
    expect(d.bill).toHaveBeenCalledExactlyOnceWith("old");
    for (const phase of ["stopped", "failed", null] as const) {
      const off = deps({ state: async () => ({ ...snapshot, runs: [], past: phase ? [{ ...snapshot.runs[0], phase }] : [] }) });
      await expect(handleRunpodAction("runpod.stop", { run: "run-1" }, off)).rejects.toThrow("That GPU is not on");
      expect(off.stop).not.toHaveBeenCalled();
    }
  });

  it("pins an omitted id to the only run at the time of the request", async () => {
    const d = deps();
    await handleRunpodAction("runpod.stop", {}, d);
    await handleRunpodAction("runpod.extend", { addMinutes: 30 }, d, "chat");
    await handleRunpodAction("runpod.bill", {}, d);
    expect(d.stop).toHaveBeenCalledWith("run-1");
    expect(d.agentExtend).toHaveBeenCalledWith("run-1", 30, undefined, "chat");
    expect(d.bill).toHaveBeenCalledWith("run-1");
  });

  it("asks for live GPU offers with an optional count", async () => {
    const one = deps();
    expect(await handleRunpodAction("runpod.gpus", {}, one)).toEqual([offer]);
    expect(one.gpus).toHaveBeenCalledWith(1);
    const two = deps();
    expect(await handleRunpodAction("runpod.gpus", { count: 2 }, two)).toEqual([offer]);
    expect(two.gpus).toHaveBeenCalledWith(2);
    await expect(
      handleRunpodAction("runpod.gpus", { count: 0 }, deps()),
    ).rejects.toThrow(/count/);
    await expect(
      handleRunpodAction("runpod.gpus", { extra: true }, deps()),
    ).rejects.toThrow(/Unknown/);
  });

  it("proposes a setup with empty id and revision and returns the cost card", async () => {
    const d = deps();
    const result = await handleRunpodAction(
      "runpod.propose",
      { setup: setupInput, gpuIndex: 0 },
      d,
      "chat-1",
    );
    expect(d.quote).toHaveBeenCalledWith(
      {
        ...setupInput,
        id: "",
        revision: "",
        args: [],
      },
      0,
      "chat-1",
    );
    expect(result).toEqual({
      card: quote,
      balanceUsd: 40,
      coversHours: 40 / 6.1,
      fitsBudget: false,
      next: "Already on",
    });
  });

  it.each([true, false])("passes temporary %s and lets the app size the storage", async (temporary) => {
    const d = deps();
    const { volumeGb: _size, ...rest } = setupInput;
    await handleRunpodAction("runpod.propose", { setup: { ...rest, temporary } }, d);
    expect(d.quote).toHaveBeenCalledWith({ ...quote.setup, volumeGb: 0, temporary }, 0, undefined);
  });

  it("accepts an explicit zero for automatic sizing", async () => {
    const d = deps();
    await handleRunpodAction("runpod.propose", { setup: { ...setupInput, volumeGb: 0 } }, d);
    expect(d.quote).toHaveBeenCalledWith({ ...quote.setup, volumeGb: 0 }, 0, undefined);
  });

  it("refuses non-boolean storage choices and invalid sizes before asking for a quote", async () => {
    const d = deps();
    for (const temporary of ["true", 0, null]) {
      await expect(handleRunpodAction("runpod.propose", { setup: { ...setupInput, temporary } }, d))
        .rejects.toThrow(/temporary must be a boolean/);
    }
    for (const volumeGb of [-1, 1.5, null, "0"]) {
      await expect(handleRunpodAction("runpod.propose", { setup: { ...setupInput, volumeGb } }, d))
        .rejects.toThrow(/volumeGb/);
    }
    expect(d.quote).not.toHaveBeenCalled();
  });

  it("keeps proposed args and passes a chosen GPU index", async () => {
    const d = deps();
    await handleRunpodAction(
      "runpod.propose",
      {
        setup: {
          ...setupInput,
          args: ["--max-model-len=131072"],
          gpus: [{ id: "NVIDIA H200", count: 2, args: ["--tensor-parallel-size=2"] }],
        },
        gpuIndex: 0,
      },
      d,
    );
    expect(d.quote).toHaveBeenCalledWith(
      {
        ...setupInput,
        args: ["--max-model-len=131072"],
        gpus: [{ id: "NVIDIA H200", count: 2, args: ["--tensor-parallel-size=2"] }],
        id: "",
        revision: "",
      },
      0,
      undefined,
    );
  });

  it("refuses unknown fields at every level and never passes them through", async () => {
    const d = deps();
    await expect(
      handleRunpodAction("runpod.propose", { setup: setupInput, image: "evil" }, d),
    ).rejects.toThrow(/Unknown runpod\.propose field: image/);
    await expect(
      handleRunpodAction(
        "runpod.propose",
        { setup: { ...setupInput, id: "mine", revision: "abc", ports: [22] } },
        d,
      ),
    ).rejects.toThrow(/Unknown setup field/);
    await expect(
      handleRunpodAction(
        "runpod.propose",
        { setup: { ...setupInput, gpus: [{ id: "NVIDIA H200", count: 1, ports: [22] }] } },
        d,
      ),
    ).rejects.toThrow(/Unknown setup\.gpus\[0\] field: ports/);
    await expect(
      handleRunpodAction("runpod.propose", { setup: { ...setupInput, gpuIndex: 1 } }, d),
    ).rejects.toThrow(/Unknown setup field: gpuIndex/);
    expect(d.quote).not.toHaveBeenCalled();
  });

  it("validates proposal fields and the GPU index", async () => {
    const d = deps();
    await expect(
      handleRunpodAction(
        "runpod.propose",
        { setup: { ...setupInput, contextTokens: 0 } },
        d,
      ),
    ).rejects.toThrow(/contextTokens/);
    await expect(
      handleRunpodAction(
        "runpod.propose",
        { setup: { ...setupInput, name: " " } },
        d,
      ),
    ).rejects.toThrow(/name/);
    await expect(
      handleRunpodAction(
        "runpod.propose",
        { setup: { ...setupInput, gpus: [] } },
        d,
      ),
    ).rejects.toThrow(/gpus/);
    await expect(
      handleRunpodAction(
        "runpod.propose",
        { setup: setupInput, gpuIndex: 1 },
        d,
      ),
    ).rejects.toThrow(/gpuIndex/);
    expect(d.quote).not.toHaveBeenCalled();
  });

  const budget = { amountUsd: 10, usedUsd: 5, leftUsd: 5, setAt: 123 };
  const saved = { ...quote.setup, id: "s", revision: "abc", temporary: true };
  const card = { ...quote, setup: saved };
  const state = { ...snapshot, runs: [{ ...snapshot.runs[0], quote: { ...quote, setup: { ...quote.setup, model: "other/Text" } } }], budget, setups: [saved], quotes: [card] };

  it("shows only this chat's live request and the budget totals", async () => {
    const ask = { id: "a", runId: "run-1", addMinutes: 60, limitUsd: 6, chat: "chat-2", madeAt: 100, expiresAt: 1900 };
    const d = deps({ state: async () => ({ ...state, asks: [ask] }) });
    const read = (chat?: string) => handleRunpodAction("runpod.status", {}, d, chat);
    expect(await read("chat-1")).toMatchObject({ waiting: card });
    expect(await read("chat-2")).toMatchObject({ waiting: ask });
    expect(await read("chat-3")).toMatchObject({ waiting: null });
    expect(await read()).toMatchObject({ waiting: null });
    expect((await read() as { budget: unknown }).budget).toEqual({ amountUsd: 10, usedUsd: 5, leftUsd: 5 });
    d.state = async () => ({ ...state, asks: [ask], now: 1900, runs: [] });
    expect(await read("chat-1")).toMatchObject({ waiting: null, runs: [] });
    expect(await read("chat-2")).toMatchObject({ waiting: null });
  });

  it.each([
    [card, 5, true], [{ ...quote, volumeId: "here" }, 5, true], [quote, 5, false],
    [card, 4.99, false], [{ ...card, expiresAt: 120 }, 5, false],
  ] as const)("checks the limit, expiry and new storage for a saved setup %#", async (price, leftUsd, fitsBudget) => {
    const d = deps({ state: async () => ({ ...state, budget: { ...budget, leftUsd } }), quote: vi.fn(async () => price) });
    const result = await handleRunpodAction("runpod.propose", { setupId: "s" }, d, "chat-1");
    expect(d.quote).toHaveBeenCalledExactlyOnceWith(saved, 0, "chat-1");
    expect(result).toMatchObject({ fitsBudget, next: expect.stringContaining(fitsBudget ? "runpod.start" : "Start button") });
    expect(d.agentStart).not.toHaveBeenCalled();
  });

  it("never suggests an automatic start for a duplicate model or when the shared limit is too low", async () => {
    const d = deps({ state: async () => ({ ...state, runs: [{ ...snapshot.runs[0], phase: "noStock" }] }), quote: async () => card });
    const offer = () => handleRunpodAction("runpod.propose", { setupId: "s" }, d, "chat-1");
    expect(await offer()).toMatchObject({ fitsBudget: false });
    d.state = async () => ({ ...state, together: { limitUsd: 9, usedUsd: 5, leftUsd: 4 } });
    expect(await offer()).toMatchObject({ fitsBudget: false, next: expect.stringContaining("all GPUs") });
  });

  it("starts from a saved setup, a new setup or its own card, leaving the decision to Rust", async () => {
    const d = deps({ state: async () => state, quote: vi.fn(async () => card) });
    const start = (input: Record<string, unknown>) => handleRunpodAction("runpod.start", input, d, "chat-1");
    expect(await start({ card: card.id })).toEqual({
      started: true, run: "run-1", runId: "run-1", why: null, card, next: "It is starting. Clupiler writes here when it is ready. Stop now; don't poll.",
    });
    expect(d.quote).not.toHaveBeenCalled();
    expect(d.agentStart).toHaveBeenCalledExactlyOnceWith(card.id, "chat-1");
    await start({ setup: setupInput });
    expect(d.quote).toHaveBeenCalledWith(quote.setup, 0, "chat-1");
    vi.mocked(d.agentStart).mockResolvedValueOnce({ started: false, runId: null, why: "Budget used up." });
    expect(await start({ setupId: "s" })).toEqual({
      started: false, run: null, runId: null, why: "Budget used up.", card, next: "A Start button is in the chat. Stop now; Clupiler writes here after the click.",
    });
    expect(d.quote).toHaveBeenLastCalledWith(saved, 0, "chat-1");
    vi.mocked(d.agentStart).mockRejectedValueOnce(new Error("Price went up"));
    await expect(start({ card: card.id })).rejects.toThrow("Price went up");
  });

  it("extends the named run with its current limit by default, or requests approval", async () => {
    const d = deps();
    const extend = (input: Record<string, unknown>) => handleRunpodAction("runpod.extend", input, d, "chat-1");
    const add = { run: "run-1", addMinutes: 60 };
    expect(await extend(add)).toMatchObject({ done: true });
    expect(d.agentExtend).toHaveBeenCalledExactlyOnceWith("run-1", 60, undefined, "chat-1");
    vi.mocked(d.agentExtend).mockResolvedValueOnce({ done: false, askId: "a", why: "Outside budget" });
    expect(await extend({ ...add, limitUsd: 6 })).toMatchObject({ done: false, askId: "a", why: "Outside budget", next: expect.stringContaining("chat") });
    expect(d.agentExtend).toHaveBeenLastCalledWith("run-1", 60, 6, "chat-1");
    for (const input of [{ run: "r" }, { ...add, run: "old" }, { ...add, addMinutes: -1 },
      { ...add, limitUsd: null }, { ...add, yes: true }, { ...add, chat: "other" }]) {
      await expect(extend(input)).rejects.toThrow();
    }
    expect(d.agentExtend).toHaveBeenCalledTimes(2);
  });

  it("refuses missing source chats, conflicting inputs and foreign or expired cards before spending", async () => {
    const d = deps({ state: async () => state });
    for (const name of ["runpod.start", "runpod.extend"]) {
      await expect(handleRunpodAction(name, {}, d)).rejects.toThrow(/Clupiler chat/);
    }
    for (const input of [{ setupId: "s", setup: setupInput }, { setupId: "missing" }, { setupId: "s", gpuIndex: 2 },
      { card: card.id, setupId: "s" }, { card: card.id, gpuIndex: 0 }, { chat: "other" }, { card: 42 }]) {
      await expect(handleRunpodAction("runpod.start", input, d, "chat-1")).rejects.toThrow();
    }
    await expect(handleRunpodAction("runpod.start", { card: card.id }, d, "chat-2")).rejects.toThrow(/card/);
    d.state = async () => ({ ...state, now: card.expiresAt });
    await expect(handleRunpodAction("runpod.start", { card: card.id }, d, "chat-1")).rejects.toThrow(/card/);
    expect(d.agentStart).not.toHaveBeenCalled();
    expect(d.agentExtend).not.toHaveBeenCalled();
    expect(d.quote).not.toHaveBeenCalled();
  });

  it("offers the last runs as setups that can be proposed again", async () => {
    const run = snapshot.runs[0];
    const past = Array.from({ length: 7 }, (_, n) => ({ ...run, id: `old-${n}`, phase: "ended" as const,
      endedAt: 90 - n, stopReason: "You turned it off.", quote: { ...quote, setup: { ...quote.setup, id: "s", revision: "pin" } } }));
    const d = deps({ state: async () => ({ ...snapshot, runs: [], past }) });
    const { recent } = await handleRunpodAction("runpod.status", {}, d, "chat-1") as { recent: { run: string; gpuIndex: number; setup: Record<string, unknown> }[] };
    expect(recent.map((item) => item.run)).toEqual(["old-0", "old-1", "old-2", "old-3", "old-4"]);
    expect(recent[0]).toMatchObject({ gpuIndex: 0, spentUsd: 1.25, why: "You turned it off." });
    expect(recent[0].setup).not.toHaveProperty("id");
    expect(recent[0].setup).not.toHaveProperty("revision");
    await handleRunpodAction("runpod.propose", { setup: recent[0].setup, gpuIndex: recent[0].gpuIndex }, d, "chat-1");
    expect(d.quote).toHaveBeenCalledOnce();
  });

  it("puts a card in the chat for the key, budget, limit, storage and forgetting", async () => {
    const d = deps();
    const call = (action: string, input: Record<string, unknown>) => handleRunpodAction(action, input, d, "chat-1");
    for (const [action, input, request] of [
      ["runpod.key", {}, { kind: "key" }],
      ["runpod.key", { forget: false }, { kind: "key" }],
      ["runpod.key", { forget: true }, { kind: "forget" }],
      ["runpod.budget", { amountUsd: 25 }, { kind: "budget", amountUsd: 25 }],
      ["runpod.limit", { amountUsd: 60 }, { kind: "together", amountUsd: 60 }],
      ["runpod.delete", { storage: "vol-1" }, { kind: "delete", volumeId: "vol-1" }],
    ] as const) {
      expect(await call(action, input)).toMatchObject({ done: false, next: expect.stringContaining("card") });
      expect(d.agentAsk).toHaveBeenLastCalledWith("chat-1", request);
    }
    vi.mocked(d.agentAsk).mockResolvedValue({ done: true, askId: null, why: null });
    expect(await call("runpod.budget", { amountUsd: 0 })).toMatchObject({ done: true, next: expect.stringContaining("off") });
    expect(await call("runpod.limit", { amountUsd: 5 })).toMatchObject({ done: true, next: "The limit is set." });
    const asked = vi.mocked(d.agentAsk).mock.calls.length;
    for (const [action, input] of [
      ["runpod.key", { key: "rpa_secret" }], ["runpod.key", { forget: "yes" }],
      ["runpod.budget", {}], ["runpod.budget", { amountUsd: -1 }], ["runpod.budget", { amountUsd: "25" }],
      ["runpod.limit", { amountUsd: 0 }], ["runpod.limit", { amountUsd: Infinity }],
      ["runpod.delete", {}], ["runpod.delete", { storage: " " }], ["runpod.delete", { storage: "v", yes: true }],
    ] as const) {
      await expect(call(action, input)).rejects.toThrow();
    }
    for (const chat of [undefined, " "]) {
      await expect(handleRunpodAction("runpod.key", {}, d, chat)).rejects.toThrow(/Clupiler chat/);
    }
    expect(d.agentAsk).toHaveBeenCalledTimes(asked);
  });

  it("asks for the key with a card before anything that needs one", async () => {
    const d = deps({ state: async () => ({ ...snapshot, hasKey: false, runs: [] }) });
    for (const [action, input] of [["runpod.gpus", {}], ["runpod.propose", { setup: setupInput }],
      ["runpod.start", { setup: setupInput }], ["runpod.budget", { amountUsd: 25 }],
      ["runpod.limit", { amountUsd: 60 }], ["runpod.delete", { storage: "vol-1" }]] as const) {
      expect(await handleRunpodAction(action, input, d, "chat-1"))
        .toEqual({ needsKey: true, next: expect.stringContaining("Runpod key") });
      expect(d.agentAsk).toHaveBeenLastCalledWith("chat-1", { kind: "key" });
    }
    expect(d.agentAsk).toHaveBeenCalledTimes(6);
    expect(await handleRunpodAction("runpod.budget", { amountUsd: 0 }, d, "chat-1")).toMatchObject({ done: true });
    expect(d.agentAsk).toHaveBeenCalledTimes(6);
    expect(d.gpus).not.toHaveBeenCalled();
    expect(d.quote).not.toHaveBeenCalled();
    expect(d.agentStart).not.toHaveBeenCalled();
  });

  it("uses no window-only action calls", () => {
    expect(Object.keys(appRunpodDeps).sort()).toEqual([
      "agentAsk", "agentExtend", "agentStart", "balance", "bill", "gpus", "picture", "pictureResult", "quote", "state", "stop",
    ]);
    const source = readFileSync(new URL("./runpodAgent.ts", import.meta.url), "utf8");
    for (const name of [
      "invoke(",
      "runpodAnswerAsk",
      "runpodTogether",
      "runpodChatUse",
      "runpodStopAll",
      "runpodSetBudget",
      "runpodClearBudget",
      "runpodTold",
      "runpodModel",
      "runpodStart",
      "runpodQueue",
      "runpodRetryGpu",
      "runpodSaveSetup",
      "runpodRemoveSetup",
      "runpodDropQuote",
      "runpodWatch",
      "runpodRefresh",
      "runpodExtend",
      "runpodDeleteVolume",
      "runpodSaveKey",
      "runpodForgetKey",
      "runpodEndpoint",
    ]) {
      expect(source, `runpodAgent.ts mentions ${name}`).not.toContain(name);
    }
  });
});

describe("Runpod pictures", () => {
  const setup = {
    ...quote.setup, kind: "image" as const, id: "z-image-turbo", model: "Comfy-Org/Z-Image-Turbo",
    name: "Z-Image-Turbo (pictures)", contextTokens: 0, gpus: [{ id: "RTX 4090", count: 1 }],
    revision: "pinned", temporary: true,
  };
  const run = { ...snapshot.runs[0], id: "picture-run", quote: { ...quote, setup } };
  const state = { ...snapshot, runs: [{ ...run, localUrl: "http://127.0.0.1:9876" }], setups: [quote.setup, setup] };
  const call = (d: RunpodAgentDeps, input: Record<string, unknown>, action = "runpod.image") =>
    handleRunpodAction(action, input, d, "chat", "/project/checkout");
  const prompt = "A wren";

  it("identifies the run and picture setup without sharing ComfyUI's address", async () => {
    const d = deps({ state: async () => state });
    const status = await call(d, {}, "runpod.status");
    expect(status).toMatchObject({
      runs: [{ id: run.id, kind: "image", modelName: "Z-Image-Turbo",
        progress: { headline: "Z-Image-Turbo is ready to make pictures" } }],
      setups: [{ kind: "text" }, { id: setup.id, kind: "image" }],
    });
    expect(JSON.stringify(status)).not.toContain("127.0.0.1");
    expect(status).not.toHaveProperty("runs.0.live.tokensPerSecond");
    expect(status).not.toHaveProperty("runs.0.live.cacheUse");
    await call(d, { setupId: setup.id }, "runpod.start");
    expect(d.quote).toHaveBeenCalledWith(setup, 0, "chat");
    expect(d.agentStart).toHaveBeenCalledWith(quote.id, "chat");
  });

  it("pins new picture proposals to a listed version and refuses text settings", async () => {
    const d = deps({ state: async () => state });
    const { id, revision, ...input } = setup;
    const propose = (changes: Record<string, unknown>) =>
      call(d, { setup: { ...input, ...changes } }, "runpod.propose");
    await propose({});
    expect(d.quote).toHaveBeenCalledExactlyOnceWith({ ...setup, id: "" }, 0, "chat");
    for (const changes of [
      { kind: "video" }, { model: "unknown/model" }, { contextTokens: 2048 }, { revision },
      { args: ["--flag"] }, { gpus: [{ id, count: 2 }] }, { gpus: [{ id, count: 1, args: ["--flag"] }] },
    ]) {
      await expect(propose(changes)).rejects.toThrow();
    }
    expect(d.quote).toHaveBeenCalledOnce();
  });

  it("uses the current picture run and passes only the request and trusted root, then waits again", async () => {
    const d = deps({ state: async () => state });
    const queued = { job: "abc", state: "queued" as const, ahead: 1, files: [], why: null };
    const done = { ...queued, state: "done" as const, ahead: 0, files: ["/project/checkout/art/bird-1.png"] };
    vi.mocked(d.picture).mockResolvedValue(queued);
    vi.mocked(d.pictureResult).mockResolvedValueOnce(queued).mockResolvedValueOnce(done);
    const request = { prompt, width: 256, height: 2048, count: 1, seed: 0, name: "bird", folder: "art" };
    expect(await call(d, { run: run.id, ...request })).toEqual(queued);
    expect(d.picture).toHaveBeenCalledExactlyOnceWith(run.id, request, "/project/checkout");
    for (const [chat, root] of [["other", "/project/checkout"], ["chat", "/another"]]) {
      await expect(handleRunpodAction("runpod.image.result", { job: queued.job }, d, chat, root))
        .rejects.toThrow(/this chat and folder/);
    }
    expect(d.pictureResult).not.toHaveBeenCalled();
    for (const answer of [queued, done]) {
      expect(await call(d, { job: "abc" }, "runpod.image.result")).toEqual(answer);
      expect(d.pictureResult).toHaveBeenLastCalledWith(run.id, "abc");
    }
    await call(d, { prompt });
    expect(d.picture).toHaveBeenLastCalledWith(run.id, { prompt }, "/project/checkout");
  });

  it("points to the saved setup when no picture GPU is on, without spending", async () => {
    for (const inactive of [null, snapshot.runs[0], { ...run, phase: "stopped" as const }]) {
      const d = deps({ state: async () => ({ ...state, runs: inactive ? [inactive] : [] }) });
      expect(await call(d, { prompt })).toMatchObject({
        setupId: setup.id, next: expect.stringContaining('runpod.start {"setupId":"z-image-turbo"}'),
      });
      expect(d.picture).not.toHaveBeenCalled();
      expect(d.agentStart).not.toHaveBeenCalled();
    }
    const d = deps({ state: async () => ({ ...state, runs: [{ ...run, phase: "loading" }] }) });
    expect(await call(d, { prompt })).toMatchObject({ phase: "loading", next: expect.stringContaining("not ready") });
    expect(d.picture).not.toHaveBeenCalled();
  });

  it("keeps work and spend tied to the chosen run with text and pictures on together", async () => {
    const runs = [snapshot.runs[0], { ...run, chat: "chat" }];
    const d = deps({ state: async () => ({ ...state, runs }) });
    expect(await call(d, {}, "runpod.status")).toMatchObject({
      coversHours: 10, together: state.together, runs: [
        { id: "run-1", kind: "text", model: "owner/model", startedByThisChat: false },
        { id: run.id, kind: "image", model: setup.model, startedByThisChat: true },
      ],
    });
    for (const action of ["runpod.stop", "runpod.bill", "runpod.extend"]) {
      const fields = action === "runpod.extend" ? { addMinutes: 60 } : {};
      await expect(call(d, fields, action)).rejects.toThrow(/run.*id/i);
    }
    expect(d.stop).not.toHaveBeenCalled();
    expect(d.agentExtend).not.toHaveBeenCalled();
    expect(d.picture).not.toHaveBeenCalled();
    const queued = { job: "pair", state: "queued" as const, ahead: 1, files: [], why: null };
    vi.mocked(d.picture).mockResolvedValue(queued);
    vi.mocked(d.pictureResult).mockResolvedValue(queued);
    await call(d, { prompt });
    expect(vi.mocked(d.picture).mock.lastCall?.[0]).toBe(run.id);
    await call(d, { job: "pair", run: run.id }, "runpod.image.result");
    expect(d.pictureResult).toHaveBeenCalledWith(run.id, "pair");
    const two = deps({ state: async () => ({ ...state, runs: [...runs, { ...run, id: "other" }] }) });
    await expect(call(two, { prompt })).rejects.toThrow(/run.*id/i);
    expect(two.picture).not.toHaveBeenCalled();
    await call(d, { run: run.id, addMinutes: 15 }, "runpod.extend");
    expect(d.agentExtend).toHaveBeenCalledWith(run.id, 15, undefined, "chat");
    await call(d, { run: run.id }, "runpod.stop");
    expect(d.stop).toHaveBeenCalledWith(run.id);
    expect(RUNPOD_GUIDE).toContain("one text model and one picture model");
  });

  it("needs a chat with a local working folder for both actions", async () => {
    const d = deps();
    for (const [action, input] of [["runpod.image", { prompt }], ["runpod.image.result", { job: "abc" }]] as const) {
      for (const [chat, root] of [[undefined, "/repo"], [" ", "/repo"], ["chat", undefined], ["chat", "remote://other/repo"]]) {
        await expect(handleRunpodAction(action, input, d, chat, root)).rejects.toThrow(/Clupiler chat/);
      }
    }
    expect(d.state).not.toHaveBeenCalled();
  });

  it("rejects a wrong run, invalid settings, unknown fields and overrides on result", async () => {
    const d = deps({ state: async () => state });
    for (const fields of [
      { run: "wrong" }, { prompt: "" }, { prompt: "x".repeat(4001) }, { width: 255 }, { height: 1000 },
      { width: 2064 }, { seed: -1 }, { seed: 2 ** 53 }, { count: 9 }, { count: 1.5 }, { folder: 1 },
      { name: false }, { root: "/other" }, { chat: "another" }, { workflow: {} },
    ]) {
      await expect(call(d, { prompt, ...fields })).rejects.toThrow();
    }
    for (const input of [{}, { job: "" }, { job: "abc", run: "wrong" }, { job: "abc", folder: "elsewhere" }]) {
      await expect(call(d, input, "runpod.image.result")).rejects.toThrow();
    }
    expect(d.picture).not.toHaveBeenCalled();
    expect(d.pictureResult).not.toHaveBeenCalled();
  });
});
