import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

// Shapes match src-tauri/src/runpod/types.rs. Times are Unix seconds, money is US dollars.

export type RunpodGpuChoice = { id: string; count: number; args?: string[] };

export type RunpodSetup = {
  /** Rust defaults older setups and proposals to text. */
  kind?: "text" | "image";
  id: string;
  name: string;
  model: string;
  revision: string;
  contextTokens: number;
  args: string[];
  gpus: RunpodGpuChoice[];
  /** 0 in a proposal: the quote picks a size that fits. */
  volumeGb: number;
  /** Nothing is kept: the GPU pod downloads the model to its own disk, which goes away with it. */
  temporary?: boolean;
  maxMinutes: number;
  quietMinutes: number;
  limitUsd: number;
};

/** What an agent may propose: the app fills in the id and the exact model commit. */
export type RunpodProposal = Omit<RunpodSetup, "id" | "revision" | "args"> & { args?: string[] };

export type RunpodStock = "none" | "low" | "medium" | "high";

export type RunpodGpuOffer = {
  id: string;
  name: string;
  memoryGb: number;
  maxCount: number;
  priceHour: number;
  stock: RunpodStock;
  dataCenters: { id: string; stock: RunpodStock }[];
};

export type RunpodModelFacts = {
  repo: string;
  revision: string;
  bytes: number;
  files: number;
  license: string | null;
};

export type RunpodQuote = {
  id: string;
  chat: string | null;
  madeAt: number;
  expiresAt: number;
  setup: RunpodSetup;
  gpuIndex: number;
  gpuName: string;
  gpuMemoryGb: number;
  stock: RunpodStock;
  /** Empty for a temporary run: Runpod picks the place. */
  dataCenter: string;
  modelBytes: number;
  volumeId: string | null;
  needsDownload: boolean;
  gpuHour: number;
  diskHour: number;
  downloadHour: number;
  storageMonth: number;
  readyMinutes: [number, number];
  estimateUsd: number;
  limitUsd: number;
  limitMinutes: number;
  warnings: string[];
};

export type RunpodPhase =
  | "storage"
  | "downloading"
  | "waitingGpu"
  | "noStock"
  | "queued"
  | "starting"
  | "loading"
  | "ready"
  | "stopping"
  | "stopped"
  | "failed";

export type RunpodStopReason = "user" | "quiet" | "time" | "limit" | "runpod" | "failed";
export type RunpodStep = Exclude<RunpodPhase, "noStock" | "stopped" | "failed">;

export type RunpodPod = {
  name: string;
  id: string | null;
  kind: "download" | "gpu";
  askedAt: number;
  endedAt: number | null;
  rate: number;
  stopAt: number | null;
};

export type RunpodLive = {
  at: number;
  running: number;
  waiting: number;
  tokensPerSecond: number;
  gpuUse: number[];
  gpuMemory: number[];
  cacheUse: number | null;
  linked: boolean;
};

export type RunpodRun = {
  id: string;
  localUrl: string | null;
  localPort: number | null;
  selfStopProven: boolean;
  stopWanted?: RunpodStopReason | null;
  unseen?: boolean;
  legacyModelKey?: boolean;
  chat: string | null;
  agentUsd: number;
  budgetId: string | null;
  told: boolean;
  quote: RunpodQuote;
  phase: RunpodPhase;
  steps: { step: RunpodStep; at: number }[];
  loaded: number | null;
  warming: boolean;
  since: number;
  startedAt: number;
  readyAt: number | null;
  endedAt: number | null;
  endBy: number;
  limitUsd: number;
  lastActive: number;
  pods: RunpodPod[];
  queuedId: string | null;
  progress: number | null;
  stopReason: RunpodStopReason | null;
  note: string | null;
  log: string | null;
  live: RunpodLive;
  spentUsd: number;
  /** When the spending limit turns it off at today's rate. */
  limitAt: number | null;
  offAt: number | null;
  /** What `offAt` comes from: no use, the time or the limit. Known once the model is ready. */
  offWhy: RunpodStopReason | null;
  /** When the queue was last asked for a place. */
  queueAsked: number | null;
};

export type RunpodVolume = {
  id: string;
  name: string;
  sizeGb: number;
  dataCenter: string;
  monthUsd: number;
  models: string[];
  /** Made with a key of another Runpod account, so it can't be used or deleted with this one. */
  elsewhere: boolean;
};

export type RunpodUnknownPod = { id: string; name: string; status: string; costHour: number };

export type RunpodBudgetView = {
  amountUsd: number;
  usedUsd: number;
  leftUsd: number;
  setAt: number;
};

export type RunpodAsk = {
  id: string;
  chat: string;
  madeAt: number;
  expiresAt: number;
  runId: string;
  addMinutes: number;
  limitUsd: number;
};

export type RunpodStartAnswer = { started: boolean; runId: string | null; why: string | null };
export type RunpodExtendAnswer = { done: boolean; askId: string | null; why: string | null };

export type RunpodPictureRequest = {
  prompt: string;
  width?: number;
  height?: number;
  count?: number;
  seed?: number;
  name?: string;
  folder?: string;
};

export type RunpodPictureAnswer = {
  job: string;
  state: "queued" | "running" | "done" | "failed";
  files: string[];
  ahead: number;
  why: string | null;
};

export type RunpodSnapshot = {
  /** Goes up with every snapshot, so a late one is never shown over a newer one. */
  rev: number;
  hasKey: boolean;
  balanceUsd: number | null;
  quotes: RunpodQuote[];
  asks: RunpodAsk[];
  budget: RunpodBudgetView | null;
  together: { limitUsd: number; usedUsd: number; leftUsd: number };
  /** Oldest first. A finished run moves to past. */
  runs: RunpodRun[];
  past: RunpodRun[];
  setups: RunpodSetup[];
  volumes: RunpodVolume[];
  unknown: RunpodUnknownPod[];
  /** When `unknown` was last read, 0 for never. */
  unknownAt: number;
  problem: string | null;
  now: number;
};

export type RunpodBill = { runId: string; estimateUsd: number; billedUsd: number | null; note: string };

export const RUNPOD_CHANGED = "runpod-changed";

// Agent commands. Only the app supplies the source chat and its working folder.
export const runpodState = () => invoke<RunpodSnapshot>("runpod_state");
export const runpodBalance = () => invoke<number>("runpod_balance");
export const runpodGpus = (count: number) => invoke<RunpodGpuOffer[]>("runpod_gpus", { count });
export const runpodQuote = (setup: RunpodSetup, gpuIndex: number, chat?: string | null) =>
  invoke<RunpodQuote>("runpod_quote", { setup, gpuIndex, chat });
export const runpodBill = (runId?: string) => invoke<RunpodBill>("runpod_bill", { runId });
export const runpodStop = (runId?: string) => invoke<void>("runpod_stop", { runId });
export const runpodAgentStart = (quoteId: string, chat: string) =>
  invoke<RunpodStartAnswer>("runpod_agent_start", { quoteId, chat });
export const runpodAgentExtend = (runId: string | undefined, addMinutes: number, limitUsd: number | undefined, chat: string) =>
  invoke<RunpodExtendAnswer>("runpod_agent_extend", { runId, addMinutes, limitUsd, chat });
export const runpodPicture = (runId: string | undefined, request: RunpodPictureRequest, root: string) =>
  invoke<RunpodPictureAnswer>("runpod_picture", { runId, request, root });
export const runpodPictureResult = (runId: string | undefined, job: string) =>
  invoke<RunpodPictureAnswer>("runpod_picture_result", { runId, job });

// Window only. Spending outside the budget, approving requests, changing the
// budget, keys and saved data require a click. runpodAgent.test.ts checks this boundary.
export const runpodAnswerAsk = (runId: string, askId: string, yes: boolean) =>
  invoke<void>("runpod_answer_ask", { runId, askId, yes });
export const runpodTogether = (limitUsd: number) => invoke<void>("runpod_together", { limitUsd });
export const runpodStopAll = () => invoke<void>("runpod_stop_all");
export const runpodChatUse = (runId: string) => invoke<void>("runpod_chat_use", { runId });
export const runpodSetBudget = (amountUsd: number) => invoke<void>("runpod_set_budget", { amountUsd });
export const runpodClearBudget = () => invoke<void>("runpod_clear_budget");
/** First a claim for this window, then, once the chat has the message, `done`. */
export const runpodTold = (runId: string, done: boolean) => invoke<boolean>("runpod_told", { runId, done });
/** Size and newest version of a public Hugging Face model. An empty revision means the newest. */
export const runpodModel = (model: string, revision: string) =>
  invoke<RunpodModelFacts>("runpod_model", { model, revision });
export const runpodSaveKey = (key: string) => invoke<void>("runpod_save_key", { key });
export const runpodForgetKey = () => invoke<void>("runpod_forget_key");
export const runpodStart = (quoteId: string) => invoke<void>("runpod_start", { quoteId });
export const runpodQueue = (runId: string) => invoke<void>("runpod_queue", { runId });
export const runpodRetryGpu = (runId: string) => invoke<void>("runpod_retry_gpu", { runId });
export const runpodExtend = (runId: string, addMinutes: number, limitUsd: number) =>
  invoke<void>("runpod_extend", { runId, addMinutes, limitUsd });
export const runpodDropQuote = (quoteId: string) => invoke<void>("runpod_drop_quote", { quoteId });
export const runpodSaveSetup = (setup: RunpodSetup) => invoke<RunpodSetup>("runpod_save_setup", { setup });
export const runpodRemoveSetup = (id: string) => invoke<void>("runpod_remove_setup", { id });
export const runpodDeleteVolume = (volumeId: string, typedName: string) =>
  invoke<void>("runpod_delete_volume", { volumeId, typedName });
export const runpodRefresh = () => invoke<void>("runpod_refresh");
/** Omit the id to watch the whole page. */
export const runpodWatch = (on: boolean, runId?: string) => invoke<void>("runpod_watch", { on, runId });

export type RunpodEndpointInfo = {
  id: string;
  /** "Runpod", with the model's owner when two models that are on share a name. */
  name: string;
  runId: string;
  url: string;
  key: string;
  model: string;
  contextTokens: number;
  images: boolean;
  mine: boolean;
};

/** Only the window with mine set may write the model's key. */
export const runpodEndpoint = (runId: string) =>
  invoke<RunpodEndpointInfo | null>("runpod_endpoint", { runId });

export const onRunpodChanged = (apply: (snapshot: RunpodSnapshot) => void): Promise<UnlistenFn> =>
  listen<RunpodSnapshot>(RUNPOD_CHANGED, (event) => apply(event.payload));
