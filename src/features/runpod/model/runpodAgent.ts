import { RUNPOD_GUIDE } from "./runpodGuide";
import {
  runpodGpus,
  runpodQuote,
  runpodState,
  type RunpodGpuChoice,
  type RunpodGpuOffer,
  type RunpodQuote,
  type RunpodSetup,
  type RunpodSnapshot,
} from "./runpodApi";

export type RunpodAgentDeps = {
  state: () => Promise<RunpodSnapshot>;
  gpus: (count: number) => Promise<RunpodGpuOffer[]>;
  quote: (setup: RunpodSetup, gpuIndex: number) => Promise<RunpodQuote>;
};

export const appRunpodDeps: RunpodAgentDeps = {
  state: runpodState,
  gpus: runpodGpus,
  quote: runpodQuote,
};

const ACTION_FIELDS: Record<string, readonly string[]> = {
  "runpod.guide": [],
  "runpod.status": [],
  "runpod.gpus": ["count"],
  "runpod.propose": ["setup", "gpuIndex"],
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

function status(snapshot: RunpodSnapshot) {
  const run = snapshot.run;
  const quote = run?.quote ?? snapshot.quote;
  return {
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
): Promise<unknown> {
  const allowed = ACTION_FIELDS[action];
  if (!allowed) {
    throw new Error(`Unknown runpod action: ${action}`);
  }
  const fields = asObject(input, action);
  refuseUnknown(fields, allowed, action);
  if (action === "runpod.guide") {
    return { text: RUNPOD_GUIDE };
  }
  if (action === "runpod.status") {
    return status(await deps.state());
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
  const card = await deps.quote(setup, gpuIndex);
  return {
    card,
    next: "The cost card is on the Runpod page. Only the user can click Start.",
  };
}
