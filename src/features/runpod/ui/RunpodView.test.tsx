// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { openUrl } from "@tauri-apps/plugin-opener";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { powerTimer } from "../../power/model/powerTimers";
import { setSessionRefSources } from "../../sessions/model/sessionRefs";
import * as api from "../model/runpodApi";
import { runpodView, startRunpod, subscribeRunpod } from "../model/runpodStore";
import { minimiseRunpodProgress, openRunId, openRunpodProgress } from "../model/runpodProgressView";
import { requestRunpodChat } from "../model/setupChat";
import { RunpodView } from "./index";
import { RunpodChip } from "./RunpodChip";
import { RunpodProgressHost } from "./RunpodProgressHost";
import { RunpodStripSlot } from "./RunpodStripSlot";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => {}) }));
vi.mock("../model/runpodApi", () => ({
  runpodSaveKey: vi.fn(), runpodForgetKey: vi.fn(), runpodWatch: vi.fn(async () => {}),
  runpodStart: vi.fn(), runpodStop: vi.fn(), runpodStopAll: vi.fn(), runpodTogether: vi.fn(), runpodQuote: vi.fn(), runpodDropQuote: vi.fn(),
  runpodSaveSetup: vi.fn(), runpodRemoveSetup: vi.fn(), runpodQueue: vi.fn(), runpodRetryGpu: vi.fn(),
  runpodAnswerAsk: vi.fn(), runpodSetBudget: vi.fn(), runpodClearBudget: vi.fn(),
  runpodExtend: vi.fn(), runpodDeleteVolume: vi.fn(), runpodBill: vi.fn(),
  runpodGpus: vi.fn(), runpodModel: vi.fn(),
}));
vi.mock("../model/runpodStore", () => ({
  runpodView: vi.fn(), startRunpod: vi.fn(), refreshRunpod: vi.fn(), subscribeRunpod: vi.fn(),
}));
vi.mock("../model/setupChat", () => ({ requestRunpodChat: vi.fn() }));
vi.mock("../../power/model/powerTimers", () => ({
  powerTimer: vi.fn((tick: () => void, ms: number) => {
    const id = setInterval(tick, ms);
    return () => clearInterval(id);
  }),
}));
vi.mock("../../onboarding/ui/useSetupAgents", () => ({
  useSetupAgents: () => ({
    installed: [
      { harness: "codex", signIn: "in", blocked: false },
      { harness: "claude", signIn: "out", blocked: false },
      { harness: "grok", signIn: "in", blocked: true },
    ],
  }),
}));
vi.mock("../../sessions/model/models", () => ({
  defaultSessionChoice: () => ({ harness: "claude", model: "opus" }),
  preferredModelId: (harness: string) => `${harness}-best`,
}));
vi.mock("../../sessions/ui/ModelPicker", () => ({
  ModelPicker: ({ harness, model, allowedHarnesses, onChange }: {
    harness: string; model: string; allowedHarnesses?: string[]; onChange: (harness: string, model: string) => void;
  }) => (
    <button onClick={() => onChange("codex", "codex-other")}>
      {`Picker ${harness} ${model} of ${allowedHarnesses?.join()}`}
    </button>
  ),
}));
vi.mock("../../../app/shell/UsageProviderChip", () => ({
  USAGE_CHIP_CLASSES: { footer: "footer", inset: "inset", composer: "composer" },
}));

const setup: api.RunpodSetup = {
  id: "setup1", name: "My model", model: "owner/model", revision: "abc", contextTokens: 131072,
  args: [], gpus: [{ id: "NVIDIA RTX PRO 6000", count: 2 }, { id: "NVIDIA H200", count: 2 }],
  volumeGb: 250, maxMinutes: 180, quietMinutes: 20, limitUsd: 15,
};
const quote: api.RunpodQuote = {
  chat: "setup-chat",
  id: "card1", setup, madeAt: 3000, expiresAt: 4800, gpuIndex: 0, gpuName: "RTX PRO 6000",
  gpuMemoryGb: 96, stock: "medium", dataCenter: "US", modelBytes: 100, volumeId: null,
  needsDownload: true, gpuHour: 3.5, diskHour: 0.1, downloadHour: 0.2, storageMonth: 22.5,
  readyMinutes: [35, 60], estimateUsd: 11, limitUsd: 15, limitMinutes: 180, warnings: ["Tight fit."],
};
const run: api.RunpodRun = {
  localUrl: null, localPort: null, selfStopProven: false,
  chat: quote.chat, steps: [], agentUsd: 0, budgetId: null, told: false, warming: false, loaded: null,
  id: "run1", quote, phase: "ready", since: 1000, startedAt: 480, readyAt: 1000, endedAt: null,
  endBy: 5200, limitUsd: 15, lastActive: 2880, queuedId: null, progress: null,
  stopReason: null, note: null, log: null, spentUsd: 1.24, limitAt: null, offAt: 4080, offWhy: "quiet", queueAsked: null,
  pods: [{ id: "pod", name: "one", kind: "gpu", askedAt: 500, endedAt: null, rate: 3.6, stopAt: 4080 }],
  live: {
    at: 3000, running: 2, waiting: 1, tokensPerSecond: 42, gpuUse: [70, 90], gpuMemory: [80, 60],
    cacheUse: 0.4, linked: true,
  },
};
const pictures: api.RunpodSetup = {
  id: "z-image-turbo", kind: "image", name: "Z-Image-Turbo (pictures)", model: "Comfy-Org/Z-Image-Turbo",
  revision: "pinned", contextTokens: 0, args: [], gpus: [{ id: "NVIDIA GeForce RTX 4090", count: 1, args: [] }],
  temporary: true, volumeGb: 50, maxMinutes: 60, quietMinutes: 10, limitUsd: 1.5,
};
const pictureQuote = { ...quote, setup: pictures, gpuName: "RTX 4090", gpuMemoryGb: 24, limitUsd: 1.5, warnings: [] };
const pictureRun = { ...run, quote: pictureQuote, limitUsd: 1.5 };
const readyPictures = "Z-Image-Turbo is ready to make pictures";
const comfyUrl = "http://127.0.0.1:8765";
const idle: api.RunpodSnapshot = {
  rev: 1, hasKey: true, balanceUsd: 50, quotes: [], asks: [], budget: null, runs: [], past: [], setups: [setup], volumes: [],
  unknown: [], unknownAt: 3000, together: { limitUsd: 40, usedUsd: 0, leftUsd: 40 }, problem: null, now: 3000,
};
const ask: api.RunpodAsk = {
  id: "ask1", chat: "asking", runId: run.id, madeAt: 3000, expiresAt: 4800, addMinutes: 60, limitUsd: 20,
};

const offer = (id: string, memoryGb: number, priceHour: number, dataCenters = ["US"]): api.RunpodGpuOffer => ({
  id, name: id.replace("NVIDIA ", ""), memoryGb, priceHour, maxCount: 8, stock: "high",
  dataCenters: dataCenters.map((place) => ({ id: place, stock: "high" })),
});

let root: Root;
let container: HTMLDivElement;
const subscribers = new Set<() => void>();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.mocked(api.runpodGpus).mockResolvedValue([
    offer("NVIDIA RTX PRO 6000", 96, 2.69), offer("NVIDIA H200", 141, 5.29), offer("NVIDIA H100 NVL", 94, 3.19, []),
  ]);
  vi.mocked(api.runpodModel).mockResolvedValue({ repo: "", revision: "new", bytes: 100e9, files: 1, license: null });
  vi.mocked(subscribeRunpod).mockImplementation((listener) => {
    subscribers.add(listener);
    return () => { subscribers.delete(listener); };
  });
});

afterEach(() => {
  act(() => root.unmount());
  minimiseRunpodProgress();
  setSessionRefSources([]);
  container.remove();
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function page(active = true, clientProject = false) {
  return <RunpodView active={active} projectCwd="/demo" clientProject={clientProject} />;
}

function render(state: Partial<api.RunpodSnapshot> = {}, node: ReactNode = page()) {
  vi.mocked(runpodView).mockReturnValue({ snapshot: { ...idle, ...state }, error: null, menuProblems: new Map() });
  act(() => root.render(node));
  expect(api.runpodStart).not.toHaveBeenCalled();
  expect(api.runpodExtend).not.toHaveBeenCalled();
  expect(api.runpodDeleteVolume).not.toHaveBeenCalled();
}

function update(state: Partial<api.RunpodSnapshot>, menuProblem: string | null = null) {
  vi.mocked(runpodView).mockReturnValue({ snapshot: { ...idle, ...state }, error: null, menuProblems: new Map(menuProblem ? [[run.id, menuProblem]] : []) });
  act(() => subscribers.forEach((listener) => listener()));
}

function button(label: string) {
  const match = Array.from(container.querySelectorAll("button")).find((el) =>
    (el.getAttribute("aria-label") ?? el.textContent) === label);
  if (!match) {
    throw new Error(`Missing button: ${label}`);
  }
  return match;
}

async function click(label: string) {
  await act(async () => button(label).click());
}

function gpu(id: string, count: number) {
  return container.querySelector<HTMLButtonElement>(`[data-runpod-gpu="${id}"][data-runpod-count="${count}"]`)!;
}

async function submitForm() {
  await act(async () => container.querySelector("[data-runpod-form]")!
    .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
}

function input(selector: string, value: string) {
  const el = container.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(selector)!;
  const select = el instanceof HTMLSelectElement;
  act(() => {
    const prototype = Object.getPrototypeOf(el);
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event(select ? "change" : "input", { bubbles: true }));
  });
}

it("shows only the first key form and client note, and prints a refusal below the field", async () => {
  render({ hasKey: false, quotes: [quote] }, page(true, true));
  expect(container.textContent).toContain("Client and private projects can't use rented models.");
  expect(container.textContent).toContain("It turns itself off.");
  expect(container.querySelector<HTMLInputElement>("[data-runpod-key-input]")?.type).toBe("password");
  expect(container.querySelectorAll("button")).toHaveLength(1);
  expect(button("Save").disabled).toBe(true);
  vi.mocked(api.runpodSaveKey).mockRejectedValueOnce("Check this key.");
  input("input", " test_key ");
  await click("Save");
  expect(api.runpodSaveKey).toHaveBeenCalledWith("test_key");
  expect(container.textContent).toContain("Check this key.");
});

it("sends the need, the storage choice and the chosen agent and model to the setup chat", async () => {
  render({}, page(true, true));
  await click("Start setup chat");
  expect(requestRunpodChat).toHaveBeenCalledWith({});
  input('[name="need"]', "  Sort my notes  ");
  await click("Temporary run");
  // The usual agent is signed out, so the picker starts on one that works.
  await click("Choose agent and model");
  await click("Picker codex codex-best of codex");
  await click("Start setup chat");
  expect(requestRunpodChat).toHaveBeenLastCalledWith({
    harness: "codex", model: "codex-other", modelSettings: {}, need: "Sort my notes", temporary: true,
  });
  await click("Temporary run");
  await click("Auto (by usage left)");
  await click("Start setup chat");
  expect(requestRunpodChat).toHaveBeenLastCalledWith({ need: "Sort my notes" });
  input("[data-runpod-setup] select", "1");
  await click("See cost");
  expect(api.runpodQuote).toHaveBeenCalledWith(setup, 1);
});

it("edits only the GPU, time, limit and storage for the pinned picture setup", async () => {
  vi.mocked(api.runpodGpus).mockResolvedValue([
    offer("NVIDIA GeForce RTX 4090", 24, 1), offer("Small", 15, 0.2), offer("Fits", 16, 0.5),
  ]);
  render({ setups: [pictures] });
  const row = container.querySelector('[data-runpod-setup="z-image-turbo"]')!;
  expect(row.textContent).toContain(pictures.name);
  expect(row.textContent).toContain("Limit $1.50");
  await click("See cost");
  expect(api.runpodQuote).toHaveBeenCalledExactlyOnceWith(pictures, 0);
  await click("Change");
  expect(api.runpodModel).not.toHaveBeenCalled();
  expect(api.runpodGpus).toHaveBeenCalledExactlyOnceWith(1);
  expect(row.querySelector('[aria-label="How many GPUs"]')).toBeNull();
  expect(gpu("Small", 1)).toBeNull();
  expect(gpu("Fits", 1).disabled).toBe(false);
  expect(row.textContent).not.toMatch(/Hugging Face|More settings|vLLM|context|tool call|tokens|speed/i);
  expect([...row.querySelectorAll("input")].map((el) => [el.name, el.value])).toEqual([
    ["hours", "1"], ["quiet", "10"], ["limit", "1.5"],
  ]);
  await act(async () => gpu("Fits", 1).click());
  await act(async () => row.querySelector<HTMLButtonElement>('[data-runpod-keep="storage"]')!.click());
  input('[name="hours"]', "2");
  input('[name="quiet"]', "15");
  input('[name="limit"]', "2.50");
  const changed = {
    ...pictures, temporary: false, maxMinutes: 120, quietMinutes: 15, limitUsd: 2.5,
    gpus: [{ id: "Fits", count: 1, args: [] }, ...pictures.gpus],
  };
  await submitForm();
  expect(api.runpodQuote).toHaveBeenLastCalledWith(changed, 0, undefined);
  await click("Save changes");
  expect(api.runpodSaveSetup).toHaveBeenCalledExactlyOnceWith(changed);
});

it("keeps picture card changes in the asking chat without text settings", async () => {
  render({ setups: [pictures], quotes: [pictureQuote] });
  act(() => vi.advanceTimersByTime(500));
  const card = container.querySelector("[data-runpod-card]")!;
  expect(card.textContent).toContain(pictures.name);
  expect(card.textContent).not.toMatch(/context|tokens|speed|vLLM/i);
  await act(async () => card.querySelector<HTMLButtonElement>("[data-runpod-change]")!.click());
  expect(container.querySelector("[data-runpod-form]")?.textContent).not.toMatch(/Hugging Face|More settings|tool call/);
  input('[name="limit"]', "2");
  await submitForm();
  expect(api.runpodQuote).toHaveBeenCalledExactlyOnceWith({ ...pictures, limitUsd: 2 }, 0, pictureQuote.chat);
});

it("changes limits, GPU and storage of a saved setup without starting anything", async () => {
  render();
  await click("Change");
  expect(api.runpodModel).toHaveBeenCalledWith("owner/model", "abc");
  expect(vi.mocked(api.runpodGpus).mock.calls.map(([count]) => count)).toEqual([1, 2, 4, 8]);
  input('[name="hours"]', "1.5");
  input('[name="quiet"]', "10");
  input('[name="limit"]', "9.50");
  await click("Save changes");
  expect(api.runpodSaveSetup).toHaveBeenCalledWith({
    ...setup, temporary: false, maxMinutes: 90, quietMinutes: 10, limitUsd: 9.5,
    gpus: [
      expect.objectContaining({ id: "NVIDIA RTX PRO 6000", count: 2 }),
      expect.objectContaining({ id: "NVIDIA H200", count: 2 }),
    ],
  });
  await click("Change");
  // Few places have it, so storage can't sit next to it.
  expect(gpu("NVIDIA H100 NVL", 2).disabled).toBe(true);
  await act(async () => container.querySelector<HTMLButtonElement>('[data-runpod-form] [data-runpod-keep="temporary"]')!.click());
  await act(async () => gpu("NVIDIA H100 NVL", 2).click());
  expect(container.querySelector("[data-runpod-form]")!.textContent).toContain("$6.38 an hour, $19.14 for 3 h");
  expect(container.textContent).toContain("Your limit turns it off after about 2 h 21 min.");
  await act(async () => container.querySelector<HTMLButtonElement>("[data-runpod-form] [data-runpod-quote]")!.click());
  expect(api.runpodQuote).toHaveBeenCalledWith(expect.objectContaining({
    temporary: true,
    gpus: expect.arrayContaining([expect.objectContaining({ id: "NVIDIA H100 NVL", count: 2 })]),
  }), 0, undefined);
});

it("sets up another model by hand, without the first model's version and flags", async () => {
  render();
  await click("Set it up yourself");
  await submitForm();
  expect(api.runpodQuote).not.toHaveBeenCalled();
  input('[name="model"]', "https://huggingface.co/other/small");
  await act(async () => container.querySelector('[name="model"]')!
    .dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  expect(api.runpodModel).toHaveBeenLastCalledWith("other/small", "");
  await submitForm();
  expect(container.textContent).toContain("Pick a GPU first.");
  await act(async () => gpu("NVIDIA H200", 1).click());
  await click("Save setup");
  expect(api.runpodSaveSetup).toHaveBeenCalledWith(expect.objectContaining({
    id: "", name: "small", model: "other/small", revision: "new", args: [], temporary: true, volumeGb: 130,
  }));
});

it("shows the flags only one GPU gets, keeps them as written and doesn't send the form on More settings", async () => {
  render();
  input("[data-runpod-setup] select", "1");
  await click("Change");
  await click("More settings");
  expect(api.runpodQuote).not.toHaveBeenCalled();
  input('[name="gpu-flags"]', "--tensor-parallel-size 1\n--pipeline-parallel-size 2");
  input('[name="flags"]', '--speculative-config={"method": "mtp"}');
  // Looking at another GPU doesn't lose what was typed.
  await act(async () => gpu("NVIDIA RTX PRO 6000", 2).click());
  expect(container.querySelector<HTMLTextAreaElement>('[name="gpu-flags"]')!.value).not.toContain("pipeline");
  await act(async () => gpu("NVIDIA H200", 2).click());
  await click("Save changes");
  expect(vi.mocked(api.runpodSaveSetup).mock.calls[0][0].gpus[0]).toEqual({
    id: "NVIDIA H200", count: 2, args: ["--tensor-parallel-size", "1", "--pipeline-parallel-size", "2"],
  });
  expect(vi.mocked(api.runpodSaveSetup).mock.calls[0][0].args).toEqual(['--speculative-config={"method": "mtp"}']);
  // The saved setup has that GPU first now.
  await click("See cost");
  expect(api.runpodQuote).toHaveBeenLastCalledWith(setup, 0);
  await click("Change");
  await click("More settings");
  input('[name="storage"]', "10");
  await click("Save changes");
  expect(container.textContent).toContain("GB of storage.");
  input('[name="storage"]', "");
  input('[name="flags"]', "--tensor-parallel-size 2");
  await click("Save changes");
  expect(container.textContent).toContain("Write it in the box for that GPU.");
  expect(api.runpodSaveSetup).toHaveBeenCalledTimes(1);
});

it("doesn't save a new model before its version is known", async () => {
  vi.mocked(api.runpodModel).mockRejectedValueOnce(new Error("Hugging Face is down"));
  render();
  await click("Set it up yourself");
  input('[name="model"]', "other/small");
  await act(async () => container.querySelector('[name="model"]')!
    .dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  await act(async () => gpu("NVIDIA H200", 1).click());
  await act(async () => container.querySelector<HTMLButtonElement>('[data-runpod-form] [data-runpod-keep="storage"]')!.click());
  await click("More settings");
  input('[name="storage"]', "200");
  await click("Save setup");
  expect(api.runpodSaveSetup).not.toHaveBeenCalled();
});

it("doesn't shrink saved storage while the size is unknown, and ignores the storage box on a temporary run", async () => {
  vi.mocked(api.runpodModel).mockRejectedValueOnce(new Error("Hugging Face is down"));
  render();
  await click("Change");
  await click("More settings");
  input('[name="storage"]', "10");
  await click("Save changes");
  expect(api.runpodSaveSetup).not.toHaveBeenCalled();
  input('[name="storage"]', "5000");
  await act(async () => container.querySelector<HTMLButtonElement>('[data-runpod-form] [data-runpod-keep="temporary"]')!.click());
  await submitForm();
  expect(api.runpodQuote).toHaveBeenCalledWith(expect.objectContaining({ temporary: true, volumeGb: setup.volumeGb }), 0, undefined);
});

it("removes a setup only after confirmation", async () => {
  render();
  await click("More options for My model");
  await click("Remove");
  expect(api.runpodRemoveSetup).not.toHaveBeenCalled();
  await click("Remove setup");
  expect(api.runpodRemoveSetup).toHaveBeenCalledWith(setup.id);
});

it("shows a temporary card without storage costs and lets it be changed", async () => {
  render({ quotes: [{ ...quote, setup: { ...setup, temporary: true }, dataCenter: "", storageMonth: 0, downloadHour: 0 }] });
  act(() => vi.advanceTimersByTime(500));
  const text = container.querySelector("[data-runpod-card]")!.textContent;
  expect(text).toContain("Nothing kept, nothing to pay afterwards");
  expect(text).toContain("On the GPU itself, inside the price above");
  expect(text).toContain("Wherever Runpod has the GPU");
  expect(text).not.toContain("a month");
  await click("Change");
  expect(container.querySelector("[data-runpod-form]")).not.toBeNull();
  // Saving here would leave the old card, with the old terms, ready to start.
  expect(container.querySelector("[data-runpod-form]")!.textContent).not.toContain("Save");
  await click("Cancel");
  expect(container.querySelector("[data-runpod-card]")).not.toBeNull();
});

it("shows the full cost, supersedes the last run and starts only once on a double click", async () => {
  render({ quotes: [quote], past: [{ ...run, phase: "stopped", stopReason: "user" }] });
  expect(container.querySelector("[data-runpod-phase]")).toBeNull();
  const text = container.querySelector("[data-runpod-card]")!.textContent;
  for (const phrase of [
    "About $11.00 for up to 3 h", "2x RTX PRO 6000, 192 GB", "$3.60 an hour",
    "$0.20 an hour on a small machine, before the GPU", "$22.50 a month until you delete it", "35 to 60 min, downloads the model first",
    "Tight fit.", "If this Mac goes offline, Runpod still turns it off on time.",
  ]) {
    expect(text).toContain(phrase);
  }
  expect(text).not.toContain("Save setup");
  const start = button("Start for up to $15.00");
  expect(start.disabled).toBe(true);
  act(() => vi.advanceTimersByTime(500));
  let finish!: () => void;
  vi.mocked(api.runpodStart).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  act(() => { start.click(); start.click(); });
  expect(start.disabled).toBe(true);
  expect(api.runpodStart).toHaveBeenCalledWith(quote.id);
  await act(async () => finish());
  act(() => start.click());
  expect(api.runpodStart).toHaveBeenCalledTimes(1);
});

it("expires without running a page clock and checks the same GPU again", async () => {
  render({ quotes: [{ ...quote, expiresAt: 3002, gpuIndex: 1 }] });
  expect(powerTimer).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(2000));
  expect(container.textContent).toContain("This price is old");
  const start = button("Start for up to $15.00");
  expect(start.disabled).toBe(true);
  act(() => start.click());
  expect(api.runpodStart).not.toHaveBeenCalled();
  await click("Check the price again");
  expect(api.runpodQuote).toHaveBeenCalledWith(setup, 1, quote.chat);
  await click("Change");
  await submitForm();
  expect(api.runpodQuote).toHaveBeenLastCalledWith(expect.objectContaining({ model: setup.model }), 0, quote.chat);
});

it("checks expiry at the click even if the browser delayed the timer", async () => {
  render({ quotes: [quote] });
  act(() => vi.advanceTimersByTime(500));
  vi.setSystemTime(Date.now() + 1_801_000);
  await click("Start for up to $15.00");
  expect(api.runpodStart).not.toHaveBeenCalled();
});

it("does not restart an old quote when switching from the chip to the page", () => {
  render({ quotes: [quote] }, <RunpodChip onOpen={vi.fn()} />);
  act(() => vi.advanceTimersByTime(1_800_000));
  act(() => root.render(page()));
  expect(button("Start for up to $15.00").disabled).toBe(true);
  expect(container.textContent).toContain("This price is old");
  expect(api.runpodStart).not.toHaveBeenCalled();
});

it("recognises a saved proposal after its id was assigned and skips an existing download", () => {
  render({ quotes: [{ ...quote, volumeId: "cache", needsDownload: false, setup: { ...setup, id: "" } }] });
  expect(container.textContent).toContain("Already there");
  expect(container.textContent).not.toContain("downloads the model first");
  expect(container.textContent).not.toContain("Save setup");
});

it("explains a refused start and allows another quote or dismissal", async () => {
  render({ quotes: [quote], setups: [] });
  act(() => vi.advanceTimersByTime(500));
  vi.mocked(api.runpodStart).mockRejectedValueOnce(new Error("The price went up."));
  await click("Start for up to $15.00");
  expect(container.textContent).toContain("The price went up.");
  await click("Save setup");
  expect(api.runpodSaveSetup).toHaveBeenCalledWith(setup);
  await click("Try 2x H200 instead");
  expect(api.runpodQuote).toHaveBeenCalledWith(setup, 1, quote.chat);
  await click("Not now");
  expect(api.runpodDropQuote).toHaveBeenCalledExactlyOnceWith(quote.id);
});

it("watches only an active page and keeps time with a single clock relative to the snapshot", () => {
  render({ runs: [run] });
  expect(startRunpod).toHaveBeenCalledTimes(1);
  expect(api.runpodWatch).toHaveBeenCalledWith(true);
  expect(powerTimer).toHaveBeenCalledWith(expect.any(Function), 1000, "clock");
  expect(container.textContent).toContain("Spent $1.24 of $15.00");
  expect(container.textContent).toContain("On for 42 min");
  expect(container.textContent).toContain("Turns off in 18 min if unused");
  act(() => vi.advanceTimersByTime(60_000));
  expect(container.textContent).toContain("On for 43 min");
  expect(container.textContent).toContain("Turns off in 17 min if unused");
  expect(container.textContent).toContain("Spent $1.30");
  update({ runs: [run], now: 3058 });
  expect(container.textContent).toContain("Spent $1.30");
  expect(powerTimer).toHaveBeenCalledTimes(1);
  act(() => root.render(page(false)));
  expect(api.runpodWatch).toHaveBeenLastCalledWith(false);
  expect(vi.getTimerCount()).toBe(0);
  act(() => root.render(page()));
  act(() => root.render(null));
  expect(api.runpodWatch).toHaveBeenLastCalledWith(false);
  expect(vi.getTimerCount()).toBe(0);
});

it("does not request fast readings or tick while mounted in the background", () => {
  render({ runs: [run] }, page(false));
  expect(startRunpod).toHaveBeenCalledTimes(1);
  expect(api.runpodWatch).toHaveBeenCalledExactlyOnceWith(false);
  expect(powerTimer).not.toHaveBeenCalled();
});

it.each([
  ["storage", "Making storage"], ["downloading", "Downloading the model 50%"],
  ["waitingGpu", "Waiting for a GPU"], ["queued", "In Runpod's queue"], ["starting", "Getting the machine ready"],
  ["loading", "Loading the model"], ["ready", "Ready"], ["stopping", "Turning off"],
] as const)("shows the %s stage alongside other proposals", (phase, line) => {
  render({ quotes: [quote], runs: [{ ...run, phase, progress: phase === "downloading" ? 0.5 : null }] });
  expect(container.querySelector("[data-runpod-card]")).toBeTruthy();
  expect(container.querySelectorAll("[aria-live]")).toHaveLength(1);
  expect(container.querySelector('[aria-live="polite"]')?.closest("h2")?.textContent).toBe(line);
  expect(container.querySelector("[data-runpod-stop]")).toBeTruthy();
});

it("shows the download of a temporary run on the GPU itself", () => {
  const temporary = { ...run, phase: "loading" as const, quote: { ...quote, setup: { ...setup, temporary: true } } };
  render({ runs: [{ ...temporary, progress: 0.34 }] });
  expect(container.querySelector("h2")?.textContent).toBe("Downloading the model 34%");
  expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe("Downloading the model");
  expect(container.querySelector('[aria-current="step"]')?.textContent).toContain("Downloading");
  update({ runs: [{ ...temporary, progress: null }] });
  expect(container.querySelector('[aria-current="step"]')?.textContent).toContain("Loading");
});

it("keeps how long each step took once the model is ready", () => {
  render({ runs: [{ ...run, phase: "ready", readyAt: 3000, steps: [
    { step: "waitingGpu", at: 2000 }, { step: "starting", at: 2060 }, { step: "loading", at: 2300 }, { step: "ready", at: 2425 },
  ] }] });
  const took = [...container.querySelectorAll(".runpod-timings li")].map((item) => item.textContent);
  expect(took.slice(-3)).toEqual([
    "Waiting for a GPU1 min 0 s", "Starting4 min 0 s", "Loading2 min 5 s",
  ]);
});

it("offers to save a changed setup over the saved one", () => {
  render({ quotes: [{ ...quote, setup: { ...setup, maxMinutes: 60 } }] });
  expect(button("Save changes")).toBeTruthy();
});

it("shows live readings and connection problems in plain words", () => {
  render({ runs: [run] });
  for (const phrase of ["Pick it in the model menu under OpenCode", "42 tokens per second", "2 running",
    "1 waiting", "90% in use", "80% memory", "Conversation memory 40%"]) {
    expect(container.textContent).toContain(phrase);
  }
  update({ runs: [{ ...run, live: { ...run.live, linked: false } }] }, "OpenCode is missing.");
  expect(container.textContent).toContain("Reconnecting");
  expect(container.textContent).toContain("OpenCode is missing.");
});

it("states the exact extension and spending limit before changing either", async () => {
  render({ runs: [run] });
  await click("Add time");
  expect(button("Add 1 h, limit stays $15.00")).toBeTruthy();
  await click("+30 min");
  expect(button("Add 30 min, limit stays $15.00")).toBeTruthy();
  await click("+1 h");
  input('input[type="number"]', "12");
  expect(container.querySelector<HTMLButtonElement>("[data-runpod-extend]")?.disabled).toBe(true);
  input('input[type="number"]', "20");
  expect(api.runpodExtend).not.toHaveBeenCalled();
  await click("Add 1 h and raise the limit to $20.00");
  expect(api.runpodExtend).toHaveBeenCalledExactlyOnceWith(run.id, 60, 20);
});

it("shows Turning off immediately, including before the next reading", async () => {
  render({ runs: [run] });
  let acknowledge!: () => void;
  vi.mocked(api.runpodStop).mockReturnValueOnce(new Promise((resolve) => { acknowledge = resolve; }));
  act(() => button("Stop now").click());
  expect(api.runpodStop).toHaveBeenCalledExactlyOnceWith(run.id);
  expect(container.querySelector("[aria-live]")?.textContent).toBe("Turning off");
  await act(async () => acknowledge());
  update({ runs: [run] });
  expect(button("Stop now").disabled).toBe(true);
  update({ past: [{ ...run, phase: "stopped", stopReason: "quiet" }] });
  expect(container.textContent).toContain("Turned off after 20 min without use");
  expect(container.querySelector("[data-runpod-stop]")).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps Stop available after a refusal and does not quote a replacement", async () => {
  render({ runs: [{ ...run, phase: "noStock" }] });
  vi.mocked(api.runpodStop).mockRejectedValueOnce("Could not stop the run.");
  await click("Try 2x H200 instead");
  await click("Stop, then see the cost of 2x H200");
  expect(container.textContent).toContain("Could not stop the run.");
  expect(api.runpodQuote).not.toHaveBeenCalled();
  expect(button("Stop now").disabled).toBe(false);
});

it("gates the queue and stops before quoting an alternative", async () => {
  const soldOut = { ...run, phase: "noStock" } as const;
  render({ runs: [soldOut] });
  expect(container.textContent).toContain("Sold out right now");
  expect(container.querySelector("[data-runpod-queue]")).toBeNull();
  expect(container.textContent).toContain("The queue is offered after the first download");
  await click("Try again");
  expect(api.runpodRetryGpu).toHaveBeenCalledWith(run.id);
  update({ runs: [{ ...soldOut, selfStopProven: true }] });
  await click("Wait in Runpod's queue");
  expect(api.runpodQueue).toHaveBeenCalledWith(run.id);
  await click("Try 2x H200 instead");
  expect(api.runpodStop).not.toHaveBeenCalled();
  await click("Stop, then see the cost of 2x H200");
  expect(api.runpodStop).toHaveBeenCalledBefore(vi.mocked(api.runpodQuote));
  expect(api.runpodQuote).toHaveBeenCalledWith(setup, 1, quote.chat);
  expect(api.runpodStart).not.toHaveBeenCalled();
});

it("keeps failure logs collapsed and offers to check the cost again", async () => {
  render({ past: [{ ...run, phase: "failed", note: "It ran out of memory.", log: "tail" }] });
  expect(container.textContent).toContain("It didn't work");
  expect(container.textContent).toContain("It ran out of memory.");
  expect(container.querySelector("details")?.open).toBe(false);
  expect(container.querySelector("pre")?.textContent).toBe("tail");
  await click("See cost again");
  expect(api.runpodQuote).toHaveBeenCalledWith(setup, 0, quote.chat);
});

it("requires the exact storage name and a separate click to delete", async () => {
  render({ volumes: [{ id: "v", name: "model-files", sizeGb: 250, monthUsd: 22.5, models: ["a/b"], dataCenter: "US", elsewhere: false }] });
  await click("Storage");
  await click("Delete storage");
  input('[type="text"], input:not([type])', "model");
  expect(button("Delete storage").disabled).toBe(true);
  await click("Delete storage");
  input('[type="text"], input:not([type])', "model-files");
  expect(api.runpodDeleteVolume).not.toHaveBeenCalled();
  await click("Delete storage");
  expect(api.runpodDeleteVolume).toHaveBeenCalledExactlyOnceWith("v", "model-files");
});

it("offers no delete for storage of another Runpod account", async () => {
  render({ volumes: [{ id: "v", name: "files", sizeGb: 250, monthUsd: 22.5, models: [], dataCenter: "US", elsewhere: true }] });
  await click("Storage");
  expect(container.textContent).toContain("another Runpod account");
  expect(container.textContent).not.toContain("Delete storage");
});

it("shows no running time while no GPU is on", () => {
  for (const phase of ["noStock", "queued"] as const) {
    render({ runs: [{ ...run, phase, offAt: null, offWhy: null }] });
    expect(container.textContent).toContain("No GPU is on");
    expect(container.textContent).not.toContain("On for");
    expect(container.textContent).not.toContain("Turns off");
  }
  render({ runs: [{ ...run, phase: "queued", offAt: null, offWhy: null, note: "Runpod has not said whether you are in the queue." }] });
  expect(container.textContent).toContain("has not said");
  expect(container.textContent).not.toContain("No GPU is on");
  // Runpod can't be read, so nobody knows.
  render({ runs: [{ ...run, phase: "queued", offAt: null, offWhy: null }], problem: "No network." });
  expect(container.textContent).toContain("No network.");
  expect(container.textContent).not.toContain("No GPU is on");
});

it("offers the bill of the newest run as soon as it is over", async () => {
  render({ runs: [run] });
  expect(container.textContent).not.toContain("Past runs");
  render({ past: [{ ...run, phase: "stopped", stopReason: "quiet" }] });
  await click("Past runs");
  expect(button("Compare with the bill")).toBeTruthy();
});

it("shows other running pods without controls and compares a past run with its bill", async () => {
  render({
    unknown: [{ id: "other", name: "Elsewhere", status: "RUNNING", costHour: 1.2 }],
    past: [{ ...run, phase: "stopped", stopReason: "user" }],
  });
  expect(container.querySelector("[data-runpod-unknown]")?.textContent).toContain("Elsewhere");
  expect(container.querySelector("[data-runpod-unknown] button")).toBeNull();
  expect(container.textContent).toContain("Pods started outside Clupiler");
  expect(container.textContent).toContain("still cost money");
  expect(container.textContent).toContain("only turn them off where you started them");
  expect(container.textContent).not.toContain("Compare with the bill");
  await click("Past runs");
  const bill = { runId: run.id, estimateUsd: 1.24, billedUsd: null, note: "Check later." };
  vi.mocked(api.runpodBill).mockResolvedValueOnce(bill).mockResolvedValueOnce({ ...bill, billedUsd: 1.19 });
  await click("Compare with the bill");
  expect(api.runpodBill).toHaveBeenCalledWith(run.id);
  expect(container.textContent).toContain(bill.note);
  await click("Compare with the bill");
  expect(container.textContent).toContain("Estimate $1.24, Runpod billed $1.19");
  // A part of the bill keeps its note, so it is not read as the whole.
  expect(container.textContent).toContain(bill.note);
});

it("requires two clicks to forget the key and shows refusals", async () => {
  render();
  await click("Key");
  await click("Forget key");
  expect(api.runpodForgetKey).not.toHaveBeenCalled();
  vi.mocked(api.runpodForgetKey).mockRejectedValueOnce("Turn off the model first.");
  await click("Forget key");
  expect(container.textContent).toContain("Turn off the model first.");
  await click("Cancel");
  await click("Replace key");
  expect(container.querySelector("[data-runpod-key-input]")).toBeTruthy();
});

it("opens the page for a cost card, hides it on expiry and opens progress for a run", async () => {
  const open = vi.fn();
  render({}, <RunpodChip variant="inset" onOpen={open} />);
  expect(container.childElementCount).toBe(0);
  update({ quotes: [quote] });
  await click("Runpod cost ready");
  expect(open).toHaveBeenCalledTimes(1);
  expect(container.querySelector("[data-runpod-chip]")?.classList.contains("inset")).toBe(true);
  act(() => vi.advanceTimersByTime(1_800_000));
  expect(container.childElementCount).toBe(0);
  update({ runs: [run] });
  expect(container.textContent).toBe("GPU $1.24 · 18 min left");
  expect(powerTimer).toHaveBeenCalledWith(expect.any(Function), 15_000, "clock");
  act(() => vi.advanceTimersByTime(60_000));
  expect(container.textContent).toBe("GPU $1.30 · 17 min left");
  update({ runs: [{ ...run, phase: "noStock" }] });
  expect(container.textContent).toBe("GPU sold out");
  update({ runs: [{ ...run, phase: "storage", since: 3000 }] });
  expect(container.textContent).toContain("GPU · making storage");
  update({ runs: [{ ...run, id: "new", phase: "starting", since: 3000, spentUsd: 0.1 }] });
  expect(container.textContent).toContain("GPU · starting, about");
  update({ runs: [{ ...run, phase: "downloading", progress: 0.42, since: 3000 }] });
  expect(container.textContent).toContain("GPU 42% · downloading, about");
  const chip = container.querySelector<HTMLButtonElement>("[data-runpod-chip]")!;
  expect(chip.title).toContain("$1.24 of $15.00");
  act(() => chip.click());
  expect(openRunId()).toBe(run.id);
  expect(open).toHaveBeenCalledTimes(1);
  update({ past: [{ ...run, phase: "failed" }] });
  expect(container.childElementCount).toBe(0);
});

const host = (footerHidden: boolean, runpodViewOpen = false, onOpenRunpod = vi.fn()) =>
  <RunpodProgressHost footerHidden={footerHidden} runpodViewOpen={runpodViewOpen} onOpenRunpod={onOpenRunpod} />;

function modalButton(text: string) {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
    .find((button) => button.textContent === text)!;
}

it("starts once without a footer and only floats for a live run away from its page", () => {
  render({ quotes: [quote] }, host(true));
  expect(container.querySelector("[data-runpod-pill]")).toBeNull();
  act(() => vi.advanceTimersByTime(1999));
  expect(startRunpod).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(1));
  expect(startRunpod).toHaveBeenCalledOnce();
  update({ runs: [run] });
  expect(container.querySelector("[data-runpod-pill]")?.textContent).toBe("GPU $1.24 · 18 min left");
  act(() => root.render(host(false)));
  expect(container.childElementCount).toBe(0);
  act(() => root.render(host(true, true)));
  expect(container.childElementCount).toBe(0);
  act(() => root.render(host(true)));
  update({ past: [{ ...run, phase: "stopped" }] });
  expect(container.childElementCount).toBe(0);
});

it("opens only the local ComfyUI page from the ready run and its modal", async () => {
  const warning = "Pictures you make there go away with the GPU. Save the ones you want.";
  render({ runs: [{ ...pictureRun, localUrl: comfyUrl }] }, <>{page()}{host(false, true)}</>);
  const check = (surface: Element) => {
    expect(surface.textContent).toContain(readyPictures);
    expect(surface.textContent).toContain(warning);
    expect(surface.textContent).toContain("1 waiting");
    expect(surface.textContent).not.toMatch(/OpenCode|model menu|tokens|Conversation memory|Use this model/i);
    expect(surface.querySelector("[data-runpod-comfy]")?.textContent).toBe("Open ComfyUI");
  };
  check(container);
  expect(openUrl).not.toHaveBeenCalled();
  await click("Open ComfyUI");
  expect(openUrl).toHaveBeenCalledExactlyOnceWith(comfyUrl);
  act(openRunpodProgress);
  check(document.querySelector("[data-runpod-modal]")!);
  const next = "http://127.0.0.1:9123";
  update({ runs: [{ ...pictureRun, localUrl: next }] }, "Old model menu error");
  await act(async () => modalButton("Open ComfyUI").click());
  expect(openUrl).toHaveBeenLastCalledWith(next);
  for (const localUrl of [null, "https://example.com", "http://127.0.0.1:9123/v1"]) {
    update({ runs: [{ ...pictureRun, localUrl }] });
    expect(modalButton("Open ComfyUI").disabled).toBe(true);
  }
  update({ runs: [{ ...pictureRun, phase: "loading", localUrl: next }] });
  expect(document.querySelector("[data-runpod-comfy]")).toBeNull();
  expect(container.textContent).toContain("Starting ComfyUI");
  expect(openUrl).toHaveBeenCalledTimes(2);
});

it("shows picture readiness on the chip and chat strip with no token speed", async () => {
  render({ runs: [pictureRun] }, host(true));
  const chip = container.querySelector<HTMLButtonElement>("[data-runpod-chip]")!;
  expect(chip.title).toContain(readyPictures);
  expect(chip.textContent).toContain(readyPictures);
  await showStrip("setup-chat");
  expect(container.textContent).toContain(readyPictures);
  expect(container.textContent).toContain("$1.24 of $1.50");
  expect(container.textContent).not.toContain("tokens per second");
});

it("opens the full run and minimises on Escape, backdrop and button without stopping", async () => {
  const openPage = vi.fn();
  render({ runs: [run] }, host(true, false, openPage));
  const modal = () => document.querySelector('[role="dialog"]');
  button("GPU $1.24 · 18 min left").focus();
  await click("GPU $1.24 · 18 min left");
  expect(modal()?.textContent).toContain("Stop now");
  expect(document.activeElement).toBe(modalButton("Minimise"));
  modalButton("Open Runpod page").focus();
  const tab = (shiftKey: boolean) => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true }));
  };
  tab(true);
  expect(document.activeElement).toBe(modalButton("Add time"));
  tab(false);
  expect(document.activeElement).toBe(modalButton("Open Runpod page"));
  expect(modal()?.textContent).toContain("42 tokens per second");
  expect(container.querySelector("[data-runpod-pill]")).toBeNull();
  act(() => modalButton("Add time").click());
  expect(modal()?.querySelector('input[type="number"]')).toBeTruthy();
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })); });
  expect(modal()).toBeNull();
  expect(container.querySelector("[data-runpod-pill]")).toBeTruthy();
  expect(document.activeElement).toBe(button("GPU $1.24 · 18 min left"));
  act(openRunpodProgress);
  act(() => { document.querySelector(".modal-backdrop")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
  expect(modal()).toBeNull();
  act(openRunpodProgress);
  act(() => modalButton("Minimise").click());
  expect(modal()).toBeNull();
  act(openRunpodProgress);
  act(() => modalButton("Open Runpod page").click());
  expect(openPage).toHaveBeenCalledOnce();
  expect(modal()).toBeNull();
  expect(api.runpodStop).not.toHaveBeenCalled();
  expect(api.runpodExtend).not.toHaveBeenCalled();
});

it("follows the next run and closes when the last one ends, with no leftover clock", () => {
  render({ runs: [run] }, host(false));
  act(openRunpodProgress);
  expect(document.querySelector("[data-runpod-modal]")).toBeTruthy();
  update({ runs: [{ ...run, id: "another" }] });
  expect(openRunId()).toBe("another");
  update({ runs: [] });
  expect(openRunId()).toBeNull();
  act(() => vi.advanceTimersByTime(2000));
  expect(vi.getTimerCount()).toBe(0);
});

it("shares fast readings with the open page and shows one accessible bar with stage times", () => {
  const starting: api.RunpodRun = {
    ...run, phase: "starting", since: 2970,
    steps: [{ step: "downloading", at: 2850 }, { step: "waitingGpu", at: 2922 }, { step: "starting", at: 2970 }],
  };
  render({ runs: [starting] }, <>{page()}{host(false, true)}</>);
  act(openRunpodProgress);
  const modal = document.querySelector("[data-runpod-modal]")!;
  expect(modal.querySelectorAll('[role="progressbar"]')).toHaveLength(1);
  const bar = modal.querySelector('[role="progressbar"]')!;
  expect(bar.getAttribute("aria-valuetext")).toContain("Getting the machine ready");
  expect(bar.getAttribute("aria-valuetext")).toContain("estimated");
  expect(bar.querySelectorAll("[data-estimated]")).toHaveLength(1);
  expect(bar.childElementCount).toBe(4);
  expect(modal.textContent).toContain("1 min 12 s");
  expect(modal.textContent).toContain("Spent $1.24");
  act(minimiseRunpodProgress);
  expect(api.runpodWatch).toHaveBeenLastCalledWith(true);
});

async function showStrip(chat: string) {
  await act(async () => {
    root.render(<RunpodStripSlot chat={chat} />);
  });
  await act(async () => vi.dynamicImportSettled());
}

it("loads the strip only for the right chat and samples the latest progress on one clock", async () => {
  const downloading = { ...run, phase: "downloading" as const, progress: 0.42, since: 3000 };
  render({ runs: [downloading] }, <RunpodStripSlot chat="unrelated" />);
  expect(container.childElementCount).toBe(0);
  expect(powerTimer).not.toHaveBeenCalled();
  await showStrip("setup-chat");
  expect(container.textContent).toContain("Downloading the model 42%");
  expect(container.textContent).toContain("about 48 min left");
  expect(container.textContent).toContain("$1.24 of $15.00");
  expect(container.textContent).toContain("off in 37 min");
  expect(powerTimer).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 1000, "clock");
  update({ runs: [{ ...downloading, progress: 0.52 }] });
  update({ runs: [run] });
  expect(container.textContent).toContain("42%");
  act(() => vi.advanceTimersByTime(1000));
  expect(container.textContent).toContain("model is ready");
  expect(container.textContent).toContain("42 tokens per second");
  expect(container.textContent).toContain("off in 18 min");
  act(() => container.querySelector("button")!.click());
  expect(openRunId()).toBe(run.id);
  await showStrip("other");
  expect(container.childElementCount).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps a failure until closed and remembers the close only for that run", async () => {
  const failed = { ...run, id: "failed1", phase: "failed" as const, note: "Out of memory." };
  render({ past: [failed] }, null);
  await showStrip("setup-chat");
  expect(container.textContent).toContain("Out of memory.");
  expect(vi.getTimerCount()).toBe(0);
  await click("Close Runpod notice");
  await showStrip("another");
  await showStrip("setup-chat");
  expect(container.childElementCount).toBe(0);
  update({ past: [{ ...failed, id: "failed2" }] });
  expect(container.textContent).toContain("Out of memory.");
  expect(api.runpodStop).not.toHaveBeenCalled();
});

it("does not open a replacement run from another chat during a pending strip update", async () => {
  render({ runs: [run] }, null);
  await showStrip("setup-chat");
  const trigger = container.querySelector("button")!;
  act(() => {
    vi.mocked(runpodView).mockReturnValue({
      snapshot: { ...idle, runs: [{ ...run, id: "new", chat: "other" }] }, error: null, menuProblems: new Map(),
    });
    trigger.click();
  });
  expect(openRunId()).toBeNull();
});

it("pauses the strip while hidden and drops the clock on failure", async () => {
  render({ runs: [run] }, null);
  await showStrip("setup-chat");
  const hidden = vi.spyOn(document, "hidden", "get");
  try {
    hidden.mockReturnValue(true);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(vi.getTimerCount()).toBe(0);
    hidden.mockReturnValue(false);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(container.textContent).toContain("model is ready");
    update({ past: [{ ...run, phase: "failed", note: "No GPU" }] });
    act(() => vi.advanceTimersByTime(1000));
    expect(container.textContent).toContain("No GPU");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    hidden.mockRestore();
  }
});

it("keeps the stopped cost for just an hour even if another chat starts a run", async () => {
  const ended = { ...run, id: "ended", phase: "stopped" as const, stopReason: "limit" as const, endedAt: 3000 };
  render({ runs: [{ ...run, chat: "other" }], past: [ended] }, null);
  await showStrip("setup-chat");
  expect(container.textContent).toContain("Reached the limit");
  expect(container.textContent).toContain("$1.24");
  expect(powerTimer).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(3_599_000));
  expect(container.childElementCount).toBe(1);
  act(() => vi.advanceTimersByTime(1000));
  expect(container.childElementCount).toBe(0);
});

it("counts the hour from shutdown even if the chat and footer were hidden", async () => {
  const ended = { ...run, id: "off-screen", phase: "stopped" as const, endedAt: 3000 };
  render({ past: [ended] }, host(true));
  act(() => vi.advanceTimersByTime(3_601_000));
  await showStrip("setup-chat");
  expect(container.childElementCount).toBe(0);
});

it("keeps the composer focused, shows only its own cost, and protects replacement cards for 500 ms", async () => {
  const other = { ...quote, id: "other", chat: "elsewhere", limitUsd: 100 };
  const own = { ...quote, setup: { ...setup, temporary: true } };
  const node = <><RunpodStripSlot chat="setup-chat" /><textarea /></>;
  render({ quotes: [other, { ...quote, chat: null }] }, node);
  expect(container.querySelector("button")).toBeNull();
  const composer = container.querySelector("textarea")!;
  composer.focus();
  update({ quotes: [other, own] });
  await act(async () => vi.dynamicImportSettled());
  const card = container.querySelector("[data-runpod-cost]")!;
  expect(document.activeElement).toBe(composer);
  for (const line of ["Start model for up to $15.00?", "2x RTX PRO 6000", "$3.60 an hour",
    "Ready in 35 to 60 min", "Turns off after 20 min without use", "Temporary storage", "Tight fit."]) {
    expect(card.textContent).toContain(line);
  }
  expect(card.textContent).not.toContain("$100.00");
  for (const control of card.querySelectorAll("button")) {
    expect(control.type).toBe("button");
    expect(control.disabled).toBe(true);
  }
  act(() => vi.advanceTimersByTime(499));
  await click("Start for up to $15.00");
  expect(api.runpodStart).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(1));
  expect(button("Start for up to $15.00").disabled).toBe(false);
  act(() => { composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(api.runpodStart).not.toHaveBeenCalled();
  update({ quotes: [{ ...quote, id: "replacement" }] });
  expect(container.textContent).toContain("$22.50 a month until you delete it");
  await click("Start for up to $15.00");
  await click("Not now");
  expect(api.runpodStart).not.toHaveBeenCalled();
  expect(api.runpodDropQuote).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(500));
  await click("Not now");
  expect(api.runpodDropQuote).toHaveBeenCalledExactlyOnceWith("replacement");
});

it("starts from the chat only once and opens progress when the matching snapshot arrives", async () => {
  render({ quotes: [quote] }, <><RunpodStripSlot chat="setup-chat" />{host(false)}</>);
  await act(async () => vi.dynamicImportSettled());
  act(() => vi.advanceTimersByTime(500));
  const start = button("Start for up to $15.00");
  await act(async () => { start.click(); start.click(); });
  expect(api.runpodStart).toHaveBeenCalledExactlyOnceWith("card1");
  expect(document.querySelector("[data-runpod-modal]")).toBeNull();
  update({ runs: [{ ...run, phase: "starting" }] });
  expect(document.querySelector("[data-runpod-modal]")?.textContent).toContain("Stop now");
  expect(openRunId()).toBe(run.id);
  await act(async () => vi.dynamicImportSettled());
});

it("shows full details for that chat, checks the price again and opens progress even if the event comes first", async () => {
  const other = { ...quote, id: "else", chat: null, limitUsd: 25 };
  render({ quotes: [other, quote] }, <><RunpodStripSlot chat="setup-chat" />{host(false)}</>);
  await act(async () => vi.dynamicImportSettled());
  act(() => vi.advanceTimersByTime(500));
  await click("See all details");
  expect(api.runpodWatch).not.toHaveBeenCalled();
  const details = () => document.querySelector("[data-runpod-modal] [data-runpod-card]");
  expect(details()?.getAttribute("data-runpod-card")).toBe(quote.id);
  expect(details()?.textContent).toContain("About $11.00");
  expect(modalButton("Start for up to $15.00").disabled).toBe(true);
  act(() => vi.advanceTimersByTime(500));
  vi.mocked(api.runpodStart).mockRejectedValueOnce("The price went up.");
  await act(async () => modalButton("Start for up to $15.00").click());
  expect(details()?.textContent).toContain("The price went up.");
  await act(async () => modalButton("Check the price again").click());
  expect(api.runpodQuote).toHaveBeenCalledExactlyOnceWith(setup, 0, quote.chat);
  const fresh = { ...quote, id: "fresh" };
  update({ quotes: [other, fresh] });
  expect(details()?.getAttribute("data-runpod-card")).toBe("fresh");
  expect(api.runpodStart).toHaveBeenCalledOnce();
  act(() => vi.advanceTimersByTime(500));
  let finish!: () => void;
  vi.mocked(api.runpodStart).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  act(() => modalButton("Start for up to $15.00").click());
  update({ quotes: [other], runs: [{ ...run, quote: fresh }] });
  await act(async () => finish());
  expect(openRunId()).toBe(run.id);
  expect(details()).toBeNull();
  expect(api.runpodStart).toHaveBeenLastCalledWith("fresh");
  await act(async () => vi.dynamicImportSettled());
});

it("keeps chat prices for 30 minutes and offers a new price at expiry", async () => {
  render({ quotes: [quote] }, null);
  await showStrip("setup-chat");
  act(() => vi.advanceTimersByTime(1_799_999));
  expect(button("Start for up to $15.00").disabled).toBe(false);
  act(() => vi.advanceTimersByTime(1));
  expect(button("Start for up to $15.00").disabled).toBe(true);
  await click("Check the price again");
  expect(api.runpodQuote).toHaveBeenCalledExactlyOnceWith(setup, 0, quote.chat);
});

it("shows the request only to the chat asking, accepts or declines by id and never applies it twice", async () => {
  render({ runs: [run], asks: [ask] }, null);
  await showStrip("setup-chat");
  expect(container.querySelector("[data-runpod-ask]")).toBeNull();
  await showStrip("asking");
  expect(container.textContent).toContain("Give model 1 h more, up to $20.00?");
  await click("Give 1 h more");
  await click("No");
  expect(api.runpodAnswerAsk).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(500));
  const yes = button("Give 1 h more");
  await act(async () => { yes.click(); yes.click(); });
  expect(api.runpodAnswerAsk).toHaveBeenCalledExactlyOnceWith(ask.runId, ask.id, true);
  expect(api.runpodExtend).not.toHaveBeenCalled();
  update({ runs: [run], asks: [{ ...ask, id: "raise", addMinutes: 0 }] });
  act(() => vi.advanceTimersByTime(500));
  expect(button("Raise to $20.00")).toBeTruthy();
  await click("No");
  expect(api.runpodAnswerAsk).toHaveBeenLastCalledWith(ask.runId, "raise", false);
});

it("drops stale and expired asks and checks the clock again on click", async () => {
  render({ runs: [run], asks: [ask] }, null);
  await showStrip("asking");
  act(() => vi.advanceTimersByTime(1_799_999));
  expect(button("Give 1 h more").disabled).toBe(false);
  act(() => vi.advanceTimersByTime(1));
  expect(container.querySelector("[data-runpod-ask]")).toBeNull();
  update({ runs: [run], asks: [{ ...ask, id: "new" }] });
  act(() => vi.advanceTimersByTime(500));
  vi.setSystemTime(Date.now() + 1_800_000);
  await click("Give 1 h more");
  expect(api.runpodAnswerAsk).not.toHaveBeenCalled();
  update({ runs: [{ ...run, id: "other" }], asks: [ask] });
  expect(container.querySelector("[data-runpod-ask]")).toBeNull();
});

it("shows the page's card, each chat's cost and the extension with known titles and a fallback", async () => {
  setSessionRefSources([{ id: "setup-chat", title: "Summarise notes" }, { id: "asking", title: "Writing" }]);
  const pageQuote = { ...quote, id: "page", chat: null };
  const other = { ...quote, id: "else", chat: "elsewhere" };
  render({ quotes: [pageQuote, other, quote], asks: [ask], runs: [{ ...run, quote: { ...quote, id: "live" } }] });
  expect(container.querySelectorAll("[data-runpod-card]")).toHaveLength(3);
  expect(container.textContent).toContain("Summarise notes");
  expect(container.textContent).toContain("From a chat");
  expect(container.querySelector("[data-runpod-ask]")?.textContent).toContain("Writing");
  act(() => vi.advanceTimersByTime(500));
  expect(container.querySelector("[data-runpod-start]")).toBeNull();
  expect(container.textContent).toContain("Already on");
  await click("No");
  expect(api.runpodAnswerAsk).toHaveBeenCalledExactlyOnceWith(ask.runId, ask.id, false);
  await act(async () => container.querySelector<HTMLButtonElement>('[data-runpod-card="else"] [data-runpod-dismiss]')!.click());
  expect(api.runpodDropQuote).toHaveBeenCalledExactlyOnceWith("else");
});

it("sets, changes and turns off the budget only by click, with validation and visible refusals", async () => {
  render();
  const block = () => container.querySelector("[data-runpod-budget]")!;
  const amount = "[data-runpod-budget-amount]";
  expect(block().textContent).toContain("Budget is off");
  expect(block().textContent).toContain("Inside this, agents start GPUs without asking. Outside it, they ask you.");
  expect(container.querySelector<HTMLInputElement>(amount)?.value).toBe("10");
  for (const value of ["0.99", "1.111", "500.01", ""]) {
    input(amount, value);
    expect(button("Set budget").disabled).toBe(true);
  }
  expect(api.runpodSetBudget).not.toHaveBeenCalled();
  input(amount, "10");
  vi.mocked(api.runpodSetBudget).mockRejectedValueOnce("Check the account.");
  await click("Set budget");
  expect(block().textContent).toContain("Check the account.");
  await click("Set budget");
  expect(api.runpodSetBudget).toHaveBeenLastCalledWith(10);
  update({ budget: { amountUsd: 10, usedUsd: 3.2, leftUsd: 6.8, setAt: 3001 } });
  expect(block().textContent).toContain("$3.20 of $10.00 used");
  expect(block().textContent).toContain("$6.80 left");
  expect(block().querySelector<HTMLElement>(".runpod-bar div")?.style.width).toBe("32%");
  await act(async () => block().querySelector<HTMLButtonElement>("[data-runpod-budget-change]")!.click());
  input(amount, "12.25");
  await click("Set budget");
  expect(api.runpodSetBudget).toHaveBeenLastCalledWith(12.25);
  expect(api.runpodClearBudget).not.toHaveBeenCalled();
  await click("Turn off");
  expect(api.runpodClearBudget).toHaveBeenCalledOnce();
  update({ budget: null });
  expect(block().textContent).toContain("Budget is off");
});

const second = {
  ...pictureRun, id: "two", localUrl: comfyUrl, offAt: 3300, spentUsd: 0.25,
  quote: { ...pictureQuote, id: "card2" },
  pods: [{ ...run.pods[0], id: "pod2", rate: 0.8 }],
};
const third = {
  ...run, id: "three", phase: "loading" as const,
  quote: { ...quote, id: "card3", setup: { ...setup, model: "other/Writer" } },
};

it("keeps live costs and controls separate while another model can start", async () => {
  const state = {
    runs: [run, second], setups: [setup, pictures, third.quote.setup].map((s, i) => ({ ...s, id: String(i) })),
    together: { limitUsd: 40, usedUsd: 24, leftUsd: 16 }, quotes: [third.quote],
  };
  render(state);
  const cards = container.querySelectorAll("[data-runpod-run]");
  expect(cards).toHaveLength(2);
  expect(cards[0].textContent).toContain("Spent $1.24 of $15.00");
  expect(cards[1].textContent).toContain("Spent $0.25 of $1.50");
  expect(container.querySelector('[data-runpod-setup="0"]')!.textContent).toContain("Already on");
  expect(container.querySelector('[data-runpod-setup="2"] [data-runpod-quote]')).toBeTruthy();
  act(() => vi.advanceTimersByTime(500));
  expect(button("Start for up to $15.00").disabled).toBe(false);
  await act(async () => cards[1].querySelector<HTMLButtonElement>("[data-runpod-add-time]")!.click());
  await act(async () => cards[1].querySelector<HTMLButtonElement>("[data-runpod-extend]")!.click());
  expect(api.runpodExtend).toHaveBeenCalledExactlyOnceWith("two", 60, 1.5);
  await act(async () => cards[0].querySelector<HTMLButtonElement>("[data-runpod-stop]")!.click());
  expect(api.runpodStop).toHaveBeenCalledExactlyOnceWith("run1");
  expect(cards[1].querySelector<HTMLButtonElement>("[data-runpod-stop]")!.disabled).toBe(false);
  expect(container.textContent).toContain("All GPUs together: $24.00 of $40.00");
  await act(async () => container.querySelector<HTMLButtonElement>("[data-runpod-together-change]")!.click());
  input("[data-runpod-together-amount]", "0.49");
  expect(button("Set limit").disabled).toBe(true);
  input("[data-runpod-together-amount]", "8.25");
  await click("Set limit");
  expect(api.runpodTogether).toHaveBeenCalledExactlyOnceWith(8.25);
  expect(api.runpodStopAll).not.toHaveBeenCalled();
  update({ ...state, together: { limitUsd: 8.25, usedUsd: 24, leftUsd: 0 } });
  expect(button("Start for up to $15.00").disabled).toBe(true);
});

it("shows the two newest runs in the starting chat with a shortcut to the rest", async () => {
  const runs = [run, second, third, { ...third, id: "other", chat: "elsewhere" }];
  render({ runs }, null);
  await showStrip("setup-chat");
  const rows = container.querySelectorAll<HTMLElement>("[data-runpod-strip]");
  expect([...rows].map((row) => row.dataset.runpodStrip)).toEqual(["three", "two"]);
  expect(rows[0].textContent).toContain("Writer");
  await act(async () => rows[1].querySelector("button")!.click());
  expect(openRunId()).toBe("two");
  await click("and 1 more");
  expect(openRunId()).toBe("run1");
  update({ runs: [run] });
  expect(container.querySelectorAll("[data-runpod-strip]")).toHaveLength(1);
});

it.each([false, true])("sums the hourly rate, watches the selected tab and confirms Stop all once (pill %s)", async (pill) => {
  render({ runs: [run, second] }, <>{!pill && <RunpodChip onOpen={vi.fn()} />}{host(pill)}</>);
  const chip = container.querySelector<HTMLButtonElement>("[data-runpod-chip]")!;
  expect(chip.textContent).toContain("2 models on");
  expect(chip.textContent).toContain("$4.40");
  expect(chip.textContent).toContain("5 min");
  await act(async () => chip.click());
  const tabs = document.querySelectorAll<HTMLButtonElement>('[role="tab"]');
  expect(tabs).toHaveLength(2);
  expect(tabs[0].getAttribute("aria-selected")).toBe("true");
  act(() => modalButton("Add time").click());
  act(() => tabs[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  expect(document.activeElement).toBe(tabs[1]);
  expect(openRunId()).toBe("two");
  expect(api.runpodWatch).toHaveBeenCalledWith(false, "run1");
  expect(api.runpodWatch).toHaveBeenLastCalledWith(true, "two");
  expect(modalButton("Open ComfyUI")).toBeTruthy();
  expect(document.querySelector("[data-runpod-extend]")).toBeNull();
  act(() => tabs[0].click());
  expect(openRunId()).toBe("run1");
  act(() => modalButton("Stop all").click());
  expect(api.runpodStopAll).not.toHaveBeenCalled();
  act(() => modalButton("Cancel").click());
  act(() => modalButton("Stop all").click());
  await act(async () => document.querySelector<HTMLButtonElement>("[data-runpod-stop-all-confirm]")!.click());
  expect(api.runpodStopAll).toHaveBeenCalledOnce();
  expect(api.runpodStop).not.toHaveBeenCalled();
  update({ runs: [second] });
  expect(openRunId()).toBe("two");
  expect(document.querySelector('[role="tablist"]')).toBeNull();
  update({ runs: [] });
  expect(document.querySelector("[data-runpod-modal]")).toBeNull();
});

it("opens the newly started run by card and advances to the next surviving tab", async () => {
  render({ runs: [run], quotes: [second.quote] }, <>{page()}{host(false, true)}</>);
  act(() => vi.advanceTimersByTime(500));
  await click("Start for up to $1.50");
  update({ runs: [run, second, third] });
  expect(openRunId()).toBe("two");
  update({ runs: [run, third] });
  expect(openRunId()).toBe("three");
});

it("answers each run's own request in the same chat", async () => {
  render({ runs: [run, second], asks: [ask, { ...ask, id: "ask2", runId: second.id }] }, null);
  await showStrip("asking");
  act(() => vi.advanceTimersByTime(500));
  const yes = container.querySelectorAll<HTMLButtonElement>("[data-runpod-yes]");
  expect(yes).toHaveLength(2);
  await act(async () => yes[1].click());
  expect(api.runpodAnswerAsk).toHaveBeenCalledExactlyOnceWith("two", "ask2", true);
});

it("checks the shared limit again when a sold-out run can be replaced", () => {
  const runs = [{ ...run, phase: "noStock" as const, pods: [] }];
  const state = { runs, quotes: [quote], together: { usedUsd: 15, limitUsd: 15, leftUsd: 0 } };
  render(state);
  act(() => vi.advanceTimersByTime(500));
  expect(button("Start for up to $15.00").disabled).toBe(false);
  update({ ...state, together: { ...state.together, limitUsd: 14 } });
  expect(button("Start for up to $15.00").disabled).toBe(true);
  update({ ...state, runs: [run] });
  expect(container.querySelector("[data-runpod-start]")).toBeNull();
  expect(container.querySelector("[data-runpod-card] [data-runpod-already-on]")).toBeTruthy();
});

it("clears a Stop all confirmation when the set of runs changes", () => {
  render({ runs: [run, second] }, host(true));
  act(() => openRunpodProgress(second.id));
  act(() => modalButton("Stop all").click());
  expect(document.querySelector("[data-runpod-stop-all-confirm]")).toBeTruthy();
  update({ runs: [run, second, third] });
  expect(document.querySelector("[data-runpod-stop-all-confirm]")).toBeNull();
  expect(api.runpodStopAll).not.toHaveBeenCalled();
});

it("names the owner on requests for two models with the same name", async () => {
  const other = { ...third, quote: { ...third.quote, setup: { ...setup, model: "other/model" } } };
  render({ runs: [run, other], asks: [ask, { ...ask, id: "ask2", runId: other.id }] }, null);
  await showStrip("asking");
  const cards = container.querySelectorAll("[data-runpod-ask]");
  expect(cards[0].textContent).toContain("owner/model");
  expect(cards[1].textContent).toContain("other/model");
});
