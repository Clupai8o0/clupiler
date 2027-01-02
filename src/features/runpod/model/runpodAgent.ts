import { RUNPOD_GUIDE } from "./runpodGuide";
import { RUNPOD_FIELDS } from "./runpodActions";
import { isOn, runModelName, runProgress, runRate } from "./runpodProgress";
import {
  runpodAgentExtend,
  runpodAgentStart,
  runpodBalance,
  runpodBill,
  runpodGpus,
  runpodQuote,
  runpodState,
  runpodStop,
  type RunpodGpuChoice,
  type RunpodGpuOffer,
  type RunpodSetup,
  type RunpodSnapshot,
} from "./runpodApi";

export type RunpodAgentDeps = {
  state: () => Promise<RunpodSnapshot>;
  gpus: (count: number) => Promise<RunpodGpuOffer[]>;
  quote: typeof runpodQuote;
  balance: typeof runpodBalance;
  bill: typeof runpodBill;
  stop: typeof runpodStop;
  agentStart: typeof runpodAgentStart;
  agentExtend: typeof runpodAgentExtend;
};

export const appRunpodDeps: RunpodAgentDeps = {
  state: runpodState,
  gpus: runpodGpus,
  quote: runpodQuote,
  balance: runpodBalance,
  bill: runpodBill,
  stop: runpodStop,
  agentStart: runpodAgentStart,
  agentExtend: runpodAgentExtend,
};

const WAITING = "A Start button is in the chat. Stop now; Clupiler writes here after the click.";
const STARTING = "It is starting. Clupiler writes here when it is ready. Stop now; don't poll.";

const PROPOSAL_FIELDS = [
  "name",
  "model",
  "contextTokens",
  "gpus",
  "volumeGb",
  "temporary",
  "maxMinutes",
  "quietMinutes",
  "limitUsd",
  "args",
];

const GPU_FIELDS = ["id", "count", "args"];

function asObject(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be a JSON object.`);
  }
  return value as Record<string, unknown>;
}

function refuseUnknown(
  value: Record<string, unknown>,
  allowed: readonly string[],
  name: string,
) {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length) {
    throw new Error(
      `Unknown ${name} field${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`,
    );
  }
}

function text(value: unknown, name: string, max = 400): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`${name} must be a non-empty string under ${max} characters.`);
  }
  return value.trim();
}

function whole(value: unknown, name: string, min: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw new Error(`${name} must be a whole number of at least ${min}.`);
  }
  return value;
}

function positive(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number.`);
  }
  return value;
}

function flags(value: unknown, name: string): string[] {
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string" || !item.trim())
  ) {
    throw new Error(`${name} must be a list of non-empty strings.`);
  }
  return [...value];
}

function parseGpus(value: unknown): RunpodGpuChoice[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("setup.gpus must be a non-empty list.");
  }
  return value.map((item, index) => {
    const name = `setup.gpus[${index}]`;
    const raw = asObject(item, name);
    refuseUnknown(raw, GPU_FIELDS, name);
    const gpu: RunpodGpuChoice = {
      id: text(raw.id, `${name}.id`),
      count: whole(raw.count, `${name}.count`, 1),
    };
    if (raw.args !== undefined) {
      gpu.args = flags(raw.args, `${name}.args`);
    }
    return gpu;
  });
}

function proposal(value: unknown): RunpodSetup {
  const raw = asObject(value, "setup");
  refuseUnknown(raw, PROPOSAL_FIELDS, "setup");
  if (raw.temporary !== undefined && typeof raw.temporary !== "boolean") {
    throw new Error("setup.temporary must be a boolean.");
  }
  return {
    id: "",
    name: text(raw.name, "setup.name", 200),
    model: text(raw.model, "setup.model"),
    revision: "",
    contextTokens: whole(raw.contextTokens, "setup.contextTokens", 1),
    args: raw.args === undefined ? [] : flags(raw.args, "setup.args"),
    gpus: parseGpus(raw.gpus),
    volumeGb: raw.volumeGb === undefined ? 0 : whole(raw.volumeGb, "setup.volumeGb", 0),
    ...(raw.temporary !== undefined ? { temporary: raw.temporary } : {}),
    maxMinutes: whole(raw.maxMinutes, "setup.maxMinutes", 1),
    quietMinutes: whole(raw.quietMinutes, "setup.quietMinutes", 1),
    limitUsd: positive(raw.limitUsd, "setup.limitUsd"),
  };
}

/** No old numbers: an agent plans its spending with these. Null means we can't tell now. */
async function balance(deps: RunpodAgentDeps, extraHour = 0) {
  // Reading the balance also refreshes the list of other pods in the snapshot.
  const read = await deps.balance().then(() => true, () => false);
  const snapshot = await deps.state();
  // From the snapshot, so the balance and the pods are of the same account.
  const balanceUsd = read ? snapshot.balanceUsd : null;
  const run = isOn(snapshot.run) ? snapshot.run : null;
  const running = snapshot.unknown.filter((pod) => pod.status === "RUNNING");
  const hour = (run ? runRate(run) : 0) + running.reduce((sum, pod) => sum + pod.costHour, 0) + extraHour;
  // A pod Runpod hasn't confirmed, or one without a price, may cost anything.
  const podsKnown = snapshot.now - snapshot.unknownAt <= 120;
  const known = balanceUsd !== null && podsKnown &&
    !run?.pods.some((pod) => pod.endedAt === null && !pod.id) && running.every((pod) => pod.costHour > 0);
  return { snapshot, podsKnown, money: { balanceUsd, coversHours: known && hour > 0 ? balanceUsd / hour : null } };
}

async function status(deps: RunpodAgentDeps, chat?: string) {
  const { snapshot, podsKnown, money } = await balance(deps);
  const { run, budget, now } = snapshot;
  const own = chat && snapshot.quotes.find((card) => card.chat === chat && card.expiresAt > now);
  const ask = chat && isOn(run) && snapshot.asks.find((item) =>
    item.chat === chat && item.runId === run.id && item.expiresAt > now);
  const quote = run?.quote ?? (own || undefined);
  const progress = run && runProgress(run, snapshot.now);
  const stored = snapshot.volumes.filter((volume) => !volume.elsewhere)
    .flatMap((volume) => volume.models.map((key) => key.split("@")[0]));
  return {
    run: run?.id ?? null,
    runModelName: run ? runModelName(run) : null,
    budget: budget && { amountUsd: budget.amountUsd, usedUsd: budget.usedUsd, leftUsd: budget.leftUsd },
    waiting: ask || own || null,
    ...money,
    progress: progress && {
      headline: progress.headline, percent: progress.percent, minutesLeft: progress.left,
    },
    setups: snapshot.setups.map(({ id, name, model, temporary, limitUsd }) =>
      ({ id, name, model, temporary: !!temporary, limitUsd })),
    storedModels: [...new Set(stored)],
    unknownPods: podsKnown ? snapshot.unknown.map(({ name, status, costHour }) => ({ name, status, costHour })) : null,
    phase: run?.phase ?? null,
    note: run?.note ?? snapshot.problem ?? null,
    spent: run?.spentUsd ?? 0,
    limit: run?.limitUsd ?? quote?.limitUsd ?? null,
    offAt: run?.offAt ?? null,
    gpu: quote?.gpuName ?? null,
    model: quote?.setup.model ?? null,
    live: run
      ? {
          at: run.live.at,
          running: run.live.running,
          waiting: run.live.waiting,
          tokensPerSecond: run.live.tokensPerSecond,
          gpuUse: [...run.live.gpuUse],
          gpuMemory: [...run.live.gpuMemory],
          cacheUse: run.live.cacheUse,
          linked: run.live.linked,
        }
      : null,
  };
}

async function makeCard(fields: Record<string, unknown>, deps: RunpodAgentDeps, chat?: string) {
  if (fields.setup !== undefined && fields.setupId !== undefined) {
    throw new Error("Give either setup or setupId.");
  }
  const gpuIndex = fields.gpuIndex === undefined ? 0 : whole(fields.gpuIndex, "gpuIndex", 0);
  let setup: RunpodSetup;
  if (fields.setupId !== undefined) {
    const id = text(fields.setupId, "setupId");
    const saved = (await deps.state()).setups.find((item) => item.id === id);
    if (!saved) {
      throw new Error("No saved setup has that id. Check runpod.status.");
    }
    setup = saved;
  } else {
    setup = proposal(fields.setup);
  }
  if (gpuIndex >= setup.gpus.length) {
    throw new Error("gpuIndex must point to one of setup.gpus.");
  }
  return deps.quote(setup, gpuIndex, chat);
}

async function existingCard(fields: Record<string, unknown>, deps: RunpodAgentDeps, chat: string) {
  refuseUnknown(fields, ["card"], "runpod.start with a card");
  const id = text(fields.card, "card");
  const { quotes, now } = await deps.state();
  const card = quotes.find((item) => item.chat === chat && item.id === id);
  if (!card || card.expiresAt <= now) {
    throw new Error("That cost card is no longer available in this chat. Check the price again.");
  }
  return card;
}

export async function handleRunpodAction(
  action: string,
  input: Record<string, unknown>,
  deps: RunpodAgentDeps,
  chat?: string,
): Promise<unknown> {
  const allowed = RUNPOD_FIELDS.get(action);
  if (!allowed) {
    throw new Error(`Unknown runpod action: ${action}`);
  }
  const fields = asObject(input, action);
  refuseUnknown(fields, allowed, action);
  if (action === "runpod.guide") {
    return { text: RUNPOD_GUIDE };
  }
  if (action === "runpod.status") {
    return status(deps, chat);
  }
  if (action === "runpod.start" || action === "runpod.extend") {
    if (!chat?.trim()) {
      throw new Error("Start or extend a GPU from a Clupiler chat so you can approve the cost there.");
    }
    if (action === "runpod.start") {
      const card = fields.card === undefined
        ? await makeCard(fields, deps, chat)
        : await existingCard(fields, deps, chat);
      const { started, runId, why } = await deps.agentStart(card.id, chat);
      return { started, run: runId, why, card, next: started ? STARTING : WAITING };
    }
    const id = text(fields.run, "run");
    const add = whole(fields.addMinutes, "addMinutes", 0);
    const limit = fields.limitUsd === undefined ? undefined : positive(fields.limitUsd, "limitUsd");
    const { run } = await deps.state();
    if (!isOn(run) || run.id !== id) {
      throw new Error("That GPU is not on");
    }
    if (!add && !(limit && limit > run.limitUsd)) {
      throw new Error("Add time or raise the limit.");
    }
    const { done, why } = await deps.agentExtend(id, add, limit ?? run.limitUsd, chat);
    return { done, why, next: done ? "The run was extended. Carry on with the work."
      : "The request is in the chat for the user to click. Carry on with what fits in the time left. runpod.status shows when it was given." };
  }
  if (action === "runpod.bill" || action === "runpod.stop") {
    const id = text(fields.run, "run");
    if (action === "runpod.bill") {
      return deps.bill(id);
    }
    const { run } = await deps.state();
    if (!isOn(run) || run.id !== id) {
      throw new Error("That GPU is not on");
    }
    await deps.stop(id);
    return { stopping: true };
  }
  if (action === "runpod.gpus") {
    const count =
      fields.count === undefined ? 1 : whole(fields.count, "count", 1);
    return await deps.gpus(count);
  }
  const card = await makeCard(fields, deps, chat);
  const { snapshot, money } = await balance(deps, card.gpuHour + card.diskHour);
  // Advice only. Rust rechecks the balance, price and budget under the lock.
  const fitsBudget = !!snapshot.budget && card.limitUsd <= snapshot.budget.leftUsd &&
    card.expiresAt > snapshot.now && (!!card.setup.temporary || !!card.volumeId);
  return {
    card,
    ...money,
    fitsBudget,
    next: !chat ? "Review the cost and click Start on the Runpod page."
      : fitsBudget ? "Use runpod.start with this card's id to start within the budget." : WAITING,
  };
}
