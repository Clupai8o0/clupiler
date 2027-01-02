import { RUNPOD_GUIDE } from "./runpodGuide";
import { isOn, runModelName, runProgress, runRate } from "./runpodProgress";
import {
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
};

export const appRunpodDeps: RunpodAgentDeps = {
  state: runpodState,
  gpus: runpodGpus,
  quote: runpodQuote,
  balance: runpodBalance,
  bill: runpodBill,
  stop: runpodStop,
};

const ACTION_FIELDS: Record<string, readonly string[]> = {
  "runpod.guide": [],
  "runpod.status": [],
  "runpod.gpus": ["count"],
  "runpod.propose": ["setup", "gpuIndex"],
  "runpod.stop": ["run"],
  "runpod.bill": ["run"],
};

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

async function status(deps: RunpodAgentDeps) {
  const { snapshot, podsKnown, money } = await balance(deps);
  const run = snapshot.run;
  const quote = run?.quote ?? snapshot.quote;
  const progress = run && runProgress(run, snapshot.now);
  const stored = snapshot.volumes.filter((volume) => !volume.elsewhere)
    .flatMap((volume) => volume.models.map((key) => key.split("@")[0]));
  return {
    run: run?.id ?? null,
    runModelName: run ? runModelName(run) : null,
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

export async function handleRunpodAction(
  action: string,
  input: Record<string, unknown>,
  deps: RunpodAgentDeps,
  chat?: string,
): Promise<unknown> {
  const allowed = ACTION_FIELDS[action];
  if (!Array.isArray(allowed)) {
    throw new Error(`Unknown runpod action: ${action}`);
  }
  const fields = asObject(input, action);
  refuseUnknown(fields, allowed, action);
  if (action === "runpod.guide") {
    return { text: RUNPOD_GUIDE };
  }
  if (action === "runpod.status") {
    return status(deps);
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
  const setup = proposal(fields.setup);
  const gpuIndex =
    fields.gpuIndex === undefined ? 0 : whole(fields.gpuIndex, "gpuIndex", 0);
  if (gpuIndex >= setup.gpus.length) {
    throw new Error("gpuIndex must point to one of setup.gpus.");
  }
  const card = await deps.quote(setup, gpuIndex, chat);
  return {
    card,
    ...(await balance(deps, card.gpuHour + card.diskHour)).money,
    next: "The cost card is on the Runpod page. Only the user can click Start.",
  };
}
