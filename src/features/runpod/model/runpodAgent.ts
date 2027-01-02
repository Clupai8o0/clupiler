import { RUNPOD_GUIDE } from "./runpodGuide";
import { isPictureAction, RUNPOD_FIELDS } from "./runpodActions";
import { checkPictureJob, rememberPictureJob } from "./runpodPictureJobs";
import { isOn, modelRun, runModelName, runProgress, runRate, startProblem } from "./runpodProgress";
import {
  runpodAgentAsk,
  runpodAgentExtend,
  runpodAgentStart,
  runpodBalance,
  runpodBill,
  runpodGpus,
  runpodPicture,
  runpodPictureResult,
  runpodQuote,
  runpodState,
  runpodStop,
  type RunpodAskRequest,
  type RunpodGpuChoice,
  type RunpodGpuOffer,
  type RunpodPictureRequest,
  type RunpodRun,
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
  agentAsk: typeof runpodAgentAsk;
  picture: typeof runpodPicture;
  pictureResult: typeof runpodPictureResult;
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
  agentAsk: runpodAgentAsk,
  picture: runpodPicture,
  pictureResult: runpodPictureResult,
};

const WAITING = "A Start button is in the chat. Stop now; Clupiler writes here after the click.";
const STARTING = "It is starting. Clupiler writes here when it is ready. Stop now; don't poll.";

const ASKED = "A card with the buttons is in the chat. Say so in one sentence, then stop; Clupiler writes here after a Yes.";
const KEY_ASKED = "A card in the chat now takes the Runpod key. Say so in one sentence, then stop; Clupiler writes here once it is saved. Never take the key yourself.";

/** These reach Runpod with the key, so without one the key card comes first. */
const NEEDS_KEY = new Set(["runpod.gpus", "runpod.propose", "runpod.start", "runpod.budget", "runpod.limit", "runpod.delete"]);

const PROPOSAL_FIELDS = [
  "kind",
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
  if (raw.kind !== undefined && raw.kind !== "text" && raw.kind !== "image") {
    throw new Error("setup.kind must be text or image.");
  }
  const image = raw.kind === "image";
  const gpus = parseGpus(raw.gpus);
  const args = raw.args === undefined ? [] : flags(raw.args, "setup.args");
  if (image && (raw.contextTokens !== 0 || args.length || gpus.some((gpu) => gpu.count !== 1 || gpu.args?.length))) {
    throw new Error("Picture setups need one GPU per choice, zero context tokens and no extra settings.");
  }
  return {
    ...(raw.kind !== undefined ? { kind: raw.kind } : {}),
    id: "",
    name: text(raw.name, "setup.name", 200),
    model: text(raw.model, "setup.model"),
    revision: "",
    contextTokens: image ? 0 : whole(raw.contextTokens, "setup.contextTokens", 1),
    args,
    gpus,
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
  const runs = snapshot.runs.filter(isOn);
  const running = snapshot.unknown.filter((pod) => pod.status === "RUNNING");
  const hour = runs.reduce((sum, run) => sum + runRate(run), 0) + running.reduce((sum, pod) => sum + pod.costHour, 0) + extraHour;
  // A pod Runpod hasn't confirmed, or one without a price, may cost anything.
  const podsKnown = snapshot.now - snapshot.unknownAt <= 120;
  const known = balanceUsd !== null && podsKnown &&
    !runs.some((run) => run.pods.some((pod) => pod.endedAt === null && !pod.id)) && running.every((pod) => pod.costHour > 0);
  return { snapshot, podsKnown, money: { balanceUsd, coversHours: known && hour > 0 ? balanceUsd / hour : null } };
}

function runStatus(run: RunpodRun, now: number, chat?: string) {
  const { quote, live } = run;
  const progress = runProgress(run, now);
  const kind = quote.setup.kind ?? "text";
  return {
    id: run.id, model: quote.setup.model, modelName: runModelName(run), kind,
    startedByThisChat: !!chat && run.chat === chat,
    phase: run.stopWanted ? "stopping" : run.phase,
    note: run.note,
    spent: run.spentUsd, limit: run.limitUsd, offAt: run.offAt, gpu: quote.gpuName,
    progress: { headline: progress.headline, percent: progress.percent, minutesLeft: progress.left },
    live: {
      at: live.at, running: live.running, waiting: live.waiting,
      ...(kind !== "image" && { tokensPerSecond: live.tokensPerSecond, cacheUse: live.cacheUse }),
      gpuUse: [...live.gpuUse], gpuMemory: [...live.gpuMemory], linked: live.linked,
    },
  };
}

/** What ran before, ready to hand back to runpod.propose. */
function recentRun({ id, quote, spentUsd, endedAt, stopReason }: RunpodRun) {
  const { id: _id, revision: _revision, ...setup } = quote.setup;
  return { run: id, endedAt, spentUsd, why: stopReason, gpuIndex: quote.gpuIndex, setup };
}

async function status(deps: RunpodAgentDeps, chat?: string) {
  const { snapshot, podsKnown, money } = await balance(deps);
  const { runs, budget, together, now } = snapshot;
  const own = chat && snapshot.quotes.find((card) => card.chat === chat && card.expiresAt > now);
  const asks = snapshot.asks.filter((item) => item.chat === chat && item.expiresAt > now &&
    (item.kind !== "extend" || runs.some((run) => run.id === item.runId && !run.stopWanted && run.phase !== "stopping")));
  return {
    hasKey: snapshot.hasKey,
    runs: runs.map((run) => runStatus(run, now, chat)),
    together,
    budget: budget && { amountUsd: budget.amountUsd, usedUsd: budget.usedUsd, leftUsd: budget.leftUsd },
    waiting: asks[0] ?? own ?? null,
    ...(asks.length > 1 || (asks.length && own) ? { requests: own ? [...asks, own] : asks } : {}),
    ...money,
    setups: snapshot.setups.map(({ id, name, kind = "text", model, temporary, limitUsd }) =>
      ({ id, name, kind, model, temporary: !!temporary, limitUsd })),
    recent: snapshot.past.slice(0, 5).map(recentRun),
    storage: snapshot.volumes.filter((volume) => !volume.elsewhere).map(({ id, name, sizeGb, monthUsd, models }) =>
      ({ id, name, sizeGb, monthUsd, models: models.map((key) => key.split("@")[0]) })),
    unknownPods: podsKnown ? snapshot.unknown.map(({ name, status, costHour }) => ({ name, status, costHour })) : null,
    note: snapshot.problem,
  };
}

// Resolve an omitted id once. A concurrent start must never redirect the command.
function selectedRun(runs: RunpodRun[], id: string | undefined) {
  if (id === undefined && runs.length > 1) {
    throw new Error("Choose a run by id. Check runpod.status.");
  }
  const run = id === undefined ? runs[0] : runs.find((item) => item.id === id);
  if (!run || !isOn(run)) {
    throw new Error("That GPU is not on");
  }
  return run;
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
    if (setup.kind === "image") {
      // Only Rust's catalog picks picture files. Never accept a revision from the agent.
      const listed = (await deps.state()).setups.find((item) => item.kind === "image" && item.model === setup.model);
      if (!listed) {
        throw new Error("Choose a picture setup from runpod.status.");
      }
      setup.revision = listed.revision;
    }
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

function pictureRequest(fields: Record<string, unknown>): RunpodPictureRequest {
  const { prompt, width, height, count, seed, folder, name } = fields;
  if (typeof prompt !== "string" || !prompt.trim() || Array.from(prompt).length > 4000) {
    throw new Error("Give a picture prompt of 1 to 4,000 characters.");
  }
  const request: RunpodPictureRequest = { prompt };
  for (const [key, value] of [["width", width], ["height", height]] as const) {
    if (value !== undefined) {
      const size = whole(value, key, 256);
      if (size > 2048 || size % 16) {
        throw new Error("Width and height must be multiples of 16 from 256 to 2,048.");
      }
      request[key] = size;
    }
  }
  if (count !== undefined) {
    request.count = whole(count, "count", 1);
    if (request.count > 8) {
      throw new Error("Ask for 1 to 8 pictures.");
    }
  }
  if (seed !== undefined) {
    request.seed = whole(seed, "seed", 0);
  }
  if (folder !== undefined) {
    request.folder = text(folder, "folder");
  }
  if (name !== undefined) {
    request.name = text(name, "name");
  }
  return request;
}

async function pictureAction(
  action: string, fields: Record<string, unknown>, deps: RunpodAgentDeps, chat?: string, root?: string,
) {
  if (!chat?.trim() || !root || !/^(?:\/|[A-Za-z]:[\\/])[^\\/]/.test(root)) {
    throw new Error("Make pictures from a Clupiler chat with its own local folder.");
  }
  const request = action === "runpod.image.result" ? text(fields.job, "job") : pictureRequest(fields);
  const id = fields.run === undefined ? undefined : text(fields.run, "run");
  const { runs, setups } = await deps.state();
  const on = runs.filter((run) => isOn(run) && run.quote.setup.kind === "image" &&
    !run.stopWanted && run.phase !== "stopping");
  if (id === undefined && !on.length) {
    const pictures = setups.filter((setup) => setup.kind === "image");
    const saved = pictures.find((setup) => setup.id === "z-image-turbo") ?? pictures[0];
    const setupId = saved?.id;
    const next = setupId
      ? `Use runpod.start ${JSON.stringify({ setupId })}.`
      : "There is no saved picture setup. Check runpod.status.";
    return { setupId, next: `No picture GPU is on. ${next}` };
  }
  // A text model beside the only picture GPU leaves no doubt about which one is meant.
  const run = selectedRun(id === undefined ? on : runs, id);
  if (run.quote.setup.kind !== "image" || run.phase === "stopping" || run.stopWanted) {
    throw new Error("That picture GPU is not on. Check runpod.status.");
  }
  if (run.phase !== "ready") {
    return { run: run.id, phase: run.phase, next: "The picture GPU is not ready yet. Check runpod.status." };
  }
  const owner = { chat, root, run: run.id };
  if (typeof request === "string") {
    checkPictureJob(request, owner);
  }
  const answer = typeof request === "string"
    ? await deps.pictureResult(run.id, request)
    : await deps.picture(run.id, request, root);
  rememberPictureJob(answer, owner);
  return answer;
}

/** Puts a card in the chat. Only the click on it changes anything that costs money or can't be undone. */
async function ask(request: RunpodAskRequest, deps: RunpodAgentDeps, chat?: string) {
  if (!chat?.trim()) {
    throw new Error("Ask for this from a Clupiler chat, so the card can show there.");
  }
  return deps.agentAsk(chat, request);
}

function amount(value: unknown, min: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
    throw new Error("amountUsd must be an amount in dollars.");
  }
  return value;
}

async function askAction(action: string, fields: Record<string, unknown>, deps: RunpodAgentDeps, chat?: string) {
  if (action === "runpod.key") {
    if (fields.forget !== undefined && typeof fields.forget !== "boolean") {
      throw new Error("forget must be a boolean.");
    }
    const answer = await ask({ kind: fields.forget ? "forget" : "key" }, deps, chat);
    return { ...answer, next: fields.forget ? ASKED : KEY_ASKED };
  }
  if (action === "runpod.delete") {
    const answer = await ask({ kind: "delete", volumeId: text(fields.storage, "storage") }, deps, chat);
    return { ...answer, next: ASKED };
  }
  const budget = action === "runpod.budget";
  const amountUsd = amount(fields.amountUsd, budget ? 0 : 0.5);
  const answer = await ask({ kind: budget ? "budget" : "together", amountUsd }, deps, chat);
  const now = budget ? "The budget is off. Every start needs a click now." : "The limit is set.";
  return { ...answer, next: answer.done ? now : ASKED };
}

export async function handleRunpodAction(
  action: string,
  input: Record<string, unknown>,
  deps: RunpodAgentDeps,
  chat?: string,
  root?: string,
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
  if (NEEDS_KEY.has(action) && !(await deps.state()).hasKey) {
    if (action === "runpod.budget" && fields.amountUsd === 0) {
      return { done: true, next: "No budget is set." };
    }
    await ask({ kind: "key" }, deps, chat);
    return { needsKey: true, next: KEY_ASKED };
  }
  if (["runpod.key", "runpod.budget", "runpod.limit", "runpod.delete"].includes(action)) {
    return askAction(action, fields, deps, chat);
  }
  if (isPictureAction(action)) {
    return pictureAction(action, fields, deps, chat, root);
  }
  if (action === "runpod.start" || action === "runpod.extend") {
    if (!chat?.trim()) {
      throw new Error("Start or extend a GPU from a Clupiler chat so you can approve the cost there.");
    }
    if (action === "runpod.start") {
      const card = fields.card === undefined
        ? await makeCard(fields, deps, chat)
        : await existingCard(fields, deps, chat);
      const answer = await deps.agentStart(card.id, chat);
      return { ...answer, run: answer.runId, card, next: answer.started ? STARTING : WAITING };
    }
    const id = fields.run === undefined ? undefined : text(fields.run, "run");
    const add = whole(fields.addMinutes, "addMinutes", 0);
    const limit = fields.limitUsd === undefined ? undefined : positive(fields.limitUsd, "limitUsd");
    const run = selectedRun((await deps.state()).runs, id);
    if (!add && !(limit && limit > run.limitUsd)) {
      throw new Error("Add time or raise the limit.");
    }
    const answer = await deps.agentExtend(run.id, add, limit, chat);
    return { ...answer, next: answer.done ? "The run was extended. Carry on with the work."
      : "The request is in the chat for the user to click. Carry on with what fits in the time left. runpod.status shows when it was given." };
  }
  if (action === "runpod.bill" || action === "runpod.stop") {
    const id = fields.run === undefined ? undefined : text(fields.run, "run");
    if (action === "runpod.bill") {
      return deps.bill(id ?? selectedRun((await deps.state()).runs, id).id);
    }
    const run = selectedRun((await deps.state()).runs, id);
    await deps.stop(run.id);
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
  const blocked = startProblem(snapshot, card);
  const fitsBudget = !blocked && !modelRun(snapshot.runs, card.setup) && !!snapshot.budget && card.limitUsd <= snapshot.budget.leftUsd &&
    card.expiresAt > snapshot.now && (!!card.setup.temporary || !!card.volumeId);
  return {
    card,
    ...money,
    fitsBudget,
    next: blocked ?? (!chat ? "This is the price only. Ask from a Clupiler chat to start it."
      : fitsBudget ? "Use runpod.start with this card's id to start within the budget." : WAITING),
  };
}
