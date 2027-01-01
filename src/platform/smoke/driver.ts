import { invoke } from "@tauri-apps/api/core";
import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { runSmokeScript, SMOKE_SEEDED_KEY } from "./runner";
import { runSmokeStep, type StepContext, type StepOutcome } from "./steps";
import type { SmokeConfig, SmokeStep } from "./types";
import { stepTimeout } from "./validate";

const MAIN_WINDOW = "main";
const SECOND_WINDOW_GRACE_MS = 5_000;
const SECOND_WINDOW_READY_TIMEOUT_MS = 60_000;

type SmokeWindow = ReturnType<typeof getCurrentWebviewWindow>;
type ReadyPayload = { label: string };
type StepRequest = { id: number; step: SmokeStep };
type StepDone = { id: number; outcome: StepOutcome };

export async function readSmokeConfig(): Promise<SmokeConfig | null> {
  try {
    return await invoke<SmokeConfig | null>("smoke_config");
  } catch (error) {
    console.warn("smoke_config unavailable", error);
    return null;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function uiReadyMark(): number | null {
  const [entry] = performance.getEntriesByName("monocode:ui-ready");
  return entry ? performance.timeOrigin + entry.startTime : null;
}

export async function startSmokeDriverIfEnabled(configPromise = readSmokeConfig()): Promise<void> {
  const config = await configPromise;
  if (config == null) {
    return;
  }

  const current = getCurrentWebviewWindow();
  if (current.label !== MAIN_WINDOW) {
    await serveSecondWindow(current, config);
    return;
  }

  const transport = await mainWindowTransport(current);
  await runSmokeScript(config, {
    invoke: (command, args) => (args ? invoke(command, args) : invoke(command)),
    // Epoch ms with sub-ms precision, for the 50 ms speed budgets.
    now: () => performance.timeOrigin + performance.now(),
    sleep: delay,
    reload: () => location.reload(),
    sessionStorage,
    localStorage,
    hasSeeded: () => sessionStorage.getItem(SMOKE_SEEDED_KEY) === "1",
    markSeeded: () => sessionStorage.setItem(SMOKE_SEEDED_KEY, "1"),
    uiReadyAt: () => waitForUiReady(60_000),
    pageText: () => document.body.innerText,
    saveForQuit: async () => {
      const { handleQuitRequested } = await import(
        "../../app/model/appLifecycle"
      );
      return handleQuitRequested();
    },
    openWindow: transport.openWindow,
    closeWindow: transport.closeWindow,
    relay: transport.relay,
  });
}

async function mainWindowTransport(current: SmokeWindow) {
  const readyLabels = new Set<string>();
  let readyWaiter: { label: string; resolve: () => void } | null = null;
  let secondLabel: string | null = null;
  let nextId = 1;
  const pending = new Map<
    number,
    {
      resolve: (outcome: StepOutcome) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  await listenOn<ReadyPayload>(current, "smoke:ready", (event) => {
    const label = event.payload?.label;
    if (typeof label !== "string" || label.length === 0) return;
    readyLabels.add(label);
    if (readyWaiter?.label === label) {
      const waiter = readyWaiter;
      readyWaiter = null;
      waiter.resolve();
    }
  });
  await listenOn<StepDone>(current, "smoke:step-done", (event) => {
    const done = event.payload;
    if (!done || typeof done.id !== "number") return;
    const request = pending.get(done.id);
    if (!request) return;
    pending.delete(done.id);
    clearTimeout(request.timer);
    request.resolve(done.outcome);
  });

  const waitForReady = (label: string, timeoutMs: number): Promise<void> =>
    new Promise((resolve, reject) => {
      if (readyLabels.has(label)) {
        readyLabels.delete(label);
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        if (readyWaiter?.label === label) readyWaiter = null;
        reject(new Error("the second window never got ready"));
      }, timeoutMs);
      readyWaiter = {
        label,
        resolve: () => {
          clearTimeout(timer);
          readyLabels.delete(label);
          resolve();
        },
      };
    });

  const openWindow = async (timeoutMs: number): Promise<void> => {
    const label = await invoke<string>("smoke_open_window");
    if (typeof label !== "string" || label.length === 0) {
      throw new Error("smoke_open_window returned no window label");
    }
    secondLabel = label;
    try {
      await waitForReady(label, timeoutMs);
    } catch (error) {
      if (secondLabel === label) secondLabel = null;
      throw error;
    }
  };

  const relay = async (step: SmokeStep): Promise<StepOutcome> => {
    const label = secondLabel;
    if (!label) {
      throw new Error("no second window");
    }
    const id = nextId;
    nextId += 1;
    const answer = new Promise<StepOutcome>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("the second window did not answer"));
      }, stepTimeout(step) + SECOND_WINDOW_GRACE_MS);
      pending.set(id, { resolve, timer });
    });
    try {
      await emitTo(label, "smoke:step", { id, step });
    } catch (error) {
      const request = pending.get(id);
      if (request) {
        pending.delete(id);
        clearTimeout(request.timer);
      }
      throw error instanceof Error ? error : new Error(String(error));
    }
    return answer;
  };

  const closeWindow = async (): Promise<void> => {
    const label = secondLabel;
    if (!label) return;
    secondLabel = null;
    readyLabels.delete(label);
    try {
      await emitTo(label, "smoke:close");
    } catch {
      // The window may already be gone.
    }
    const deadline = Date.now() + SECOND_WINDOW_GRACE_MS;
    while (Date.now() < deadline) {
      if (!(await windowStillOpen(label))) return;
      await delay(50);
    }
    throw new Error(`the second window did not close within ${SECOND_WINDOW_GRACE_MS} ms`);
  };

  return { openWindow, closeWindow, relay };
}

async function listenOn<T>(
  current: SmokeWindow,
  event: string,
  handler: (event: { payload: T }) => void,
): Promise<void> {
  if (typeof current.listen !== "function") return;
  try {
    await current.listen<T>(event, (wrapped) => handler(wrapped));
  } catch (error) {
    console.warn(`smoke: could not listen for ${event}`, error);
  }
}

async function windowStillOpen(label: string): Promise<boolean> {
  try {
    const api = await import("@tauri-apps/api/webviewWindow");
    const getAll = api.getAllWebviewWindows;
    if (typeof getAll !== "function") return false;
    const windows = await getAll();
    return windows.some((window) => window.label === label);
  } catch {
    // Not known: it counts as open, so the step asks again and fails in the
    // end instead of passing on a guess.
    return true;
  }
}

async function serveSecondWindow(
  current: SmokeWindow,
  config: SmokeConfig,
): Promise<void> {
  const ctx: StepContext = {
    launchedAtMs: config.launchedAtMs,
    now: () => performance.timeOrigin + performance.now(),
    sleep: delay,
    invoke: (command, args) => (args ? invoke(command, args) : invoke(command)),
  };
  await Promise.all([
    listenOn<StepRequest>(current, "smoke:step", (event) => {
      void answerStep(event.payload, ctx).catch((error: unknown) => {
        console.warn("smoke: could not answer a step", error);
      });
    }),
    listenOn<unknown>(current, "smoke:close", () => {
      void Promise.resolve(getCurrentWindow().close()).catch(() => undefined);
    }),
  ]);
  if (uiReadyMark() !== null) {
    await emitTo(MAIN_WINDOW, "smoke:ready", { label: current.label });
    return;
  }
  if (typeof window === "undefined") return;
  void waitForUiReady(SECOND_WINDOW_READY_TIMEOUT_MS)
    .then(async (ready) => {
      if (ready === null) return;
      await emitTo(MAIN_WINDOW, "smoke:ready", { label: current.label });
    })
    .catch((error: unknown) => {
      console.warn("smoke: could not announce the second window", error);
    });
}

async function answerStep(
  payload: StepRequest,
  ctx: StepContext,
): Promise<void> {
  let outcome: StepOutcome;
  try {
    outcome = await runSmokeStep(payload.step, ctx);
  } catch (error) {
    outcome = {
      ok: false,
      ms: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  await emitTo(MAIN_WINDOW, "smoke:step-done", {
    id: payload.id,
    outcome,
  });
}

/** Waits for the mark `main.tsx` sets when the boot splash is removed. */
async function waitForUiReady(timeoutMs: number): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = uiReadyMark();
    if (ready !== null) return ready;
    await delay(50);
  }
  return null;
}
