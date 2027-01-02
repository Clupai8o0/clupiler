import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, vi } from "vitest";
import * as api from "../model/runpodApi";
import { runpodView, subscribeRunpod } from "../model/runpodStore";
import { minimiseRunpodProgress } from "../model/runpodProgressView";
import { RunpodProgressHost } from "./RunpodProgressHost";
import { RunpodStripSlot } from "./RunpodStripSlot";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => {}) }));
vi.mock("../model/runpodApi", () => ({
  runpodSaveKey: vi.fn(), runpodWatch: vi.fn(async () => {}), runpodAnswerAsk: vi.fn(),
  runpodStart: vi.fn(), runpodStop: vi.fn(), runpodStopAll: vi.fn(), runpodQuote: vi.fn(),
  runpodDropQuote: vi.fn(), runpodQueue: vi.fn(), runpodRetryGpu: vi.fn(),
}));
vi.mock("../model/runpodNotices", () => ({ tellRunpodChat: vi.fn(async () => {}) }));
vi.mock("../model/runpodStore", async (original) => ({
  runpodTrouble: (await original<typeof import("../model/runpodStore")>()).runpodTrouble,
  runpodView: vi.fn(), startRunpod: vi.fn(), refreshRunpod: vi.fn(), subscribeRunpod: vi.fn(),
}));
vi.mock("../../power/model/powerTimers", () => ({
  powerTimer: vi.fn((tick: () => void, ms: number) => {
    const id = setInterval(tick, ms);
    return () => clearInterval(id);
  }),
}));
vi.mock("../../../app/shell/UsageProviderChip", () => ({
  USAGE_CHIP_CLASSES: { footer: "footer", inset: "inset", composer: "composer" },
}));

export const setup: api.RunpodSetup = {
  id: "setup1", name: "My model", model: "owner/model", revision: "abc", contextTokens: 131072,
  args: [], gpus: [{ id: "NVIDIA RTX PRO 6000", count: 2 }, { id: "NVIDIA H200", count: 2 }],
  volumeGb: 250, maxMinutes: 180, quietMinutes: 20, limitUsd: 15,
};
export const quote: api.RunpodQuote = {
  chat: "setup-chat",
  id: "card1", setup, madeAt: 3000, expiresAt: 4800, gpuIndex: 0, gpuName: "RTX PRO 6000",
  gpuMemoryGb: 96, stock: "medium", dataCenter: "US", modelBytes: 100, volumeId: null,
  needsDownload: true, gpuHour: 3.5, diskHour: 0.1, downloadHour: 0.2, storageMonth: 22.5,
  readyMinutes: [35, 60], estimateUsd: 11, limitUsd: 15, limitMinutes: 180, warnings: ["Tight fit."],
};
export const run: api.RunpodRun = {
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
export const pictures: api.RunpodSetup = {
  id: "z-image-turbo", kind: "image", name: "Z-Image-Turbo (pictures)", model: "Comfy-Org/Z-Image-Turbo",
  revision: "pinned", contextTokens: 0, args: [], gpus: [{ id: "NVIDIA GeForce RTX 4090", count: 1, args: [] }],
  temporary: true, volumeGb: 50, maxMinutes: 60, quietMinutes: 10, limitUsd: 1.5,
};
export const pictureQuote = { ...quote, setup: pictures, gpuName: "RTX 4090", gpuMemoryGb: 24, limitUsd: 1.5, warnings: [] };
export const pictureRun = { ...run, quote: pictureQuote, limitUsd: 1.5 };
export const readyPictures = "Z-Image-Turbo is ready to make pictures";
export const comfyUrl = "http://127.0.0.1:8765";
export const idle: api.RunpodSnapshot = {
  rev: 1, hasKey: true, balanceUsd: 50, quotes: [], asks: [], budget: null, runs: [], past: [], setups: [setup], volumes: [],
  unknown: [], unknownAt: 3000, together: { limitUsd: 40, usedUsd: 0, leftUsd: 40 }, problem: null, now: 3000,
};
export const ask: api.RunpodAsk = {
  id: "ask1", kind: "extend", volume: null, chat: "asking", runId: run.id, madeAt: 3000, expiresAt: 4800, addMinutes: 60, limitUsd: 20,
};

export const second = {
  ...pictureRun, id: "two", localUrl: comfyUrl, offAt: 3300, spentUsd: 0.25,
  quote: { ...pictureQuote, id: "card2" },
  pods: [{ ...run.pods[0], id: "pod2", rate: 0.8 }],
};
export const third = {
  ...run, id: "three", phase: "loading" as const,
  quote: { ...quote, id: "card3", setup: { ...setup, model: "other/Writer" } },
};

export let root: Root;
export let container: HTMLDivElement;
const subscribers = new Set<() => void>();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.mocked(subscribeRunpod).mockImplementation((listener) => {
    subscribers.add(listener);
    return () => { subscribers.delete(listener); };
  });
});

afterEach(() => {
  act(() => root.unmount());
  minimiseRunpodProgress();
  container.remove();
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

export function render(state: Partial<api.RunpodSnapshot>, node: ReactNode = null) {
  vi.mocked(runpodView).mockReturnValue({ snapshot: { ...idle, ...state }, error: null, menuProblems: new Map() });
  act(() => root.render(node));
  expect(api.runpodStart).not.toHaveBeenCalled();
  expect(api.runpodAnswerAsk).not.toHaveBeenCalled();
  expect(api.runpodSaveKey).not.toHaveBeenCalled();
}

export function update(state: Partial<api.RunpodSnapshot>, menuProblem: string | null = null) {
  vi.mocked(runpodView).mockReturnValue({ snapshot: { ...idle, ...state }, error: null, menuProblems: new Map(menuProblem ? [[run.id, menuProblem]] : []) });
  act(() => subscribers.forEach((listener) => listener()));
}

/** The app could not read Runpod's file, or an old model is stuck in the menu. */
export function trouble(view: Partial<ReturnType<typeof runpodView>>) {
  vi.mocked(runpodView).mockReturnValue({ snapshot: null, error: null, menuProblems: new Map(), ...view });
  act(() => subscribers.forEach((listener) => listener()));
}

export function button(label: string) {
  const match = Array.from(container.querySelectorAll("button")).find((el) =>
    (el.getAttribute("aria-label") ?? el.textContent) === label);
  if (!match) {
    throw new Error(`Missing button: ${label}`);
  }
  return match;
}

export async function click(label: string) {
  await act(async () => button(label).click());
}

export function host(footerHidden: boolean, onOpenChat: (chat: string) => void = vi.fn()) {
  return <RunpodProgressHost footerHidden={footerHidden} onOpenChat={onOpenChat} />;
}

export function modalButton(text: string) {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
    .find((button) => button.textContent === text)!;
}

export async function showStrip(chat: string) {
  await act(async () => {
    root.render(<RunpodStripSlot chat={chat} />);
  });
  await act(async () => vi.dynamicImportSettled());
}
