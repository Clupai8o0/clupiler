import { clipChecklistText } from "../../checklist/model/checklist";
import type { ProgressGoal, ProgressOp, SessionProgress } from "./types";

/** Limits shared with `sanitizeProgressOp` and `restoreProgress`. */
const MAX_GOALS = 12;
/** Goals on one bar, finished ones included: more pieces than this do not fit. */
const MAX_BAR_GOALS = 24;
const MIN_SET_GOALS = 2;
const MIN_MINUTES = 0.5;
const MAX_MINUTES = 600;
const MAX_GOAL_TEXT = 120;
const MAX_STEPS = 8;
const MAX_STEP_TEXT = 160;
const MIN_EST_MS = MIN_MINUTES * 60_000;
const MAX_EST_MS = MAX_MINUTES * 60_000;

type RawGoal = NonNullable<ProgressOp["goals"]>[number];

function clipText(raw: string, max: number): string
{
  return clipChecklistText(raw.trim(), max).trimEnd();
}

function rawGoal(raw: unknown, index: number): RawGoal
{
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`goal ${index + 1} must be an object with "text" and "minutes"`);
  }
  const goal = raw as Record<string, unknown>;
  if (typeof goal.text !== "string" || !goal.text.trim()) {
    throw new Error(`goal ${index + 1}: "text" must be a short non-empty line`);
  }
  const text = clipText(goal.text, MAX_GOAL_TEXT);
  if (!text) {
    throw new Error(`goal ${index + 1}: "text" must be a short non-empty line`);
  }
  if (typeof goal.minutes !== "number" || !Number.isFinite(goal.minutes)) {
    throw new Error(`goal ${index + 1}: "minutes" must be a number from 0.5 to 600`);
  }
  const minutes = Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, goal.minutes));
  const out: RawGoal = { text, estMs: minutes * 60_000 };
  if (goal.steps !== undefined) {
    if (!Array.isArray(goal.steps)) {
      throw new Error(`goal ${index + 1}: "steps" must be a list of up to 8 short lines`);
    }
    const steps: string[] = [];
    for (const step of goal.steps) {
      if (steps.length >= MAX_STEPS) {
        break;
      }
      if (typeof step !== "string") {
        throw new Error(`goal ${index + 1}: each step in "steps" must be text`);
      }
      const line = clipText(step, MAX_STEP_TEXT);
      if (line) {
        steps.push(line);
      }
    }
    if (steps.length) {
      out.steps = steps;
    }
  }
  return out;
}

/** Checks one agent `progress` call and returns the op the fold keeps. */
export function sanitizeProgressOp(value: unknown): ProgressOp
{
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error('progress needs an object with "action": set, next, update or clear');
  }
  const rec = value as Record<string, unknown>;
  const action = rec.action;
  if (action !== "set" && action !== "next" && action !== "update" && action !== "clear") {
    throw new Error('"action" must be set, next, update or clear');
  }
  if (action === "clear") {
    return { action };
  }
  if (action === "next") {
    if (rec.to === undefined) {
      return { action };
    }
    if (typeof rec.to !== "number" || !Number.isInteger(rec.to)) {
      throw new Error('"to" must be a whole goal number (1 to the number of goals + 1)');
    }
    return { action, to: rec.to };
  }
  const min = action === "set" ? MIN_SET_GOALS : 1;
  if (!Array.isArray(rec.goals)) {
    throw new Error(
      `"goals" must be a list of ${min} to ${MAX_GOALS} goals, each {"text","minutes"}`,
    );
  }
  if (rec.goals.length < min || rec.goals.length > MAX_GOALS) {
    throw new Error(`${action} needs ${min} to ${MAX_GOALS} goals in "goals"`);
  }
  const goals = Array.from(rec.goals, (raw, index) => rawGoal(raw, index));
  return { action, goals };
}

function goalFrom(raw: RawGoal): ProgressGoal
{
  return {
    text: raw.text,
    estMs: raw.estMs,
    ...(raw.steps?.length ? { steps: [...raw.steps] } : {}),
    spentMs: 0,
  };
}

function isFinished(progress: SessionProgress): boolean
{
  return progress.current >= progress.goals.length || progress.endedAt !== undefined;
}

function elapsedSince(progress: SessionProgress, now: number): number
{
  return progress.since !== undefined ? Math.max(0, now - progress.since) : 0;
}

/** Words for a `next` or `update` call that cannot apply to this list. */
export function progressOpProblem(
  progress: SessionProgress | undefined,
  op: ProgressOp,
): string | undefined
{
  if (op.action !== "next" && op.action !== "update") {
    return undefined;
  }
  if (!progress || !progress.goals.length) {
    return 'No goals are set yet; call progress with {"action":"set","goals":[...]} first.';
  }
  if (op.action === "update") {
    if (!op.goals || !op.goals.length) {
      return 'update needs at least 1 goal in "goals".';
    }
    if (op.goals.length > MAX_GOALS) {
      return `update needs 1 to ${MAX_GOALS} goals in "goals".`;
    }
    const kept = isFinished(progress) ? progress.goals.length : progress.current;
    if (kept + op.goals.length > MAX_BAR_GOALS) {
      return `One list holds up to ${MAX_BAR_GOALS} goals and ${kept} are finished; call progress with {"action":"set","goals":[...]} to start a new list.`;
    }
    return undefined;
  }
  if (isFinished(progress)) {
    return "All the goals are already finished.";
  }
  if (op.to === undefined) {
    return undefined;
  }
  const from = progress.current + 1;
  const last = progress.goals.length + 1;
  if (
    typeof op.to !== "number" ||
    !Number.isInteger(op.to) ||
    op.to < from ||
    op.to > last
  ) {
    return `"to" must be a whole goal number from ${from} to ${last} (omit it for the next goal).`;
  }
  return undefined;
}

/** Folds one agent `progress` call onto the session's goals. */
export function applyProgressOp(
  progress: SessionProgress | undefined,
  op: ProgressOp,
  now: number,
  opts: { running: boolean; blockId?: string },
): SessionProgress | undefined
{
  if (op.action === "clear") {
    return undefined;
  }
  if (op.action === "set") {
    const raw = op.goals ?? [];
    if (!raw.length) {
      return progress;
    }
    const goals = raw.map((goal, index) => ({
      ...goalFrom(goal),
      ...(index === 0 && opts.blockId !== undefined ? { blockId: opts.blockId } : {}),
    }));
    return {
      goals,
      current: 0,
      ...(opts.running ? { since: now } : {}),
    };
  }
  if (!progress || !progress.goals.length) {
    return progress;
  }
  if (op.action === "next") {
    if (isFinished(progress)) {
      return progress;
    }
    const to = op.to ?? progress.current + 2;
    if (typeof to !== "number" || !Number.isInteger(to)) {
      return progress;
    }
    const target = to - 1;
    if (target < progress.current || target > progress.goals.length) {
      return progress;
    }
    const elapsed = elapsedSince(progress, now);
    const goals = progress.goals.map((goal, index) =>
      index === progress.current
        ? { ...goal, spentMs: goal.spentMs + elapsed }
        : goal,
    );
    if (target >= goals.length) {
      return { goals, current: goals.length, endedAt: now };
    }
    goals[target] = {
      ...goals[target],
      ...(opts.blockId !== undefined ? { blockId: opts.blockId } : {}),
    };
    return {
      goals,
      current: target,
      ...(opts.running ? { since: now } : {}),
    };
  }
  const raw = op.goals ?? [];
  if (!raw.length) {
    return progress;
  }
  const incoming = raw.map(goalFrom);
  if (isFinished(progress)) {
    const first = {
      ...incoming[0],
      ...(opts.blockId !== undefined ? { blockId: opts.blockId } : {}),
    };
    return {
      goals: [...progress.goals, first, ...incoming.slice(1)],
      current: progress.goals.length,
      ...(opts.running ? { since: now } : {}),
    };
  }
  const oldCurrent = progress.goals[progress.current];
  const first = {
    ...incoming[0],
    spentMs: oldCurrent.spentMs,
    ...(oldCurrent.blockId !== undefined ? { blockId: oldCurrent.blockId } : {}),
  };
  return {
    goals: [
      ...progress.goals.slice(0, progress.current),
      first,
      ...incoming.slice(1),
    ],
    current: progress.current,
    ...(progress.since !== undefined ? { since: progress.since } : {}),
  };
}

/** Starts or pauses the clock; returns the same object when nothing changes. */
export function runProgressClock(
  progress: SessionProgress | undefined,
  running: boolean,
  now: number,
): SessionProgress | undefined
{
  if (!progress || !progress.goals.length || isFinished(progress)) {
    return progress;
  }
  if (running) {
    if (progress.since !== undefined) {
      return progress;
    }
    return { ...progress, since: now };
  }
  if (progress.since === undefined) {
    return progress;
  }
  const elapsed = elapsedSince(progress, now);
  const goals = progress.goals.slice();
  const current = goals[progress.current];
  goals[progress.current] = { ...current, spentMs: current.spentMs + elapsed };
  const { since: _since, ...rest } = progress;
  return { ...rest, goals };
}

/** Spent time on one goal, including a running clock when it is the current one. */
export function goalSpentMs(
  progress: SessionProgress | undefined,
  index: number,
  now: number,
): number
{
  const goal = progress?.goals[index];
  if (!goal) {
    return 0;
  }
  const running =
    progress.current === index && progress.since !== undefined
      ? Math.max(0, now - progress.since)
      : 0;
  return goal.spentMs + running;
}

function restoreText(raw: unknown, max: number): string | undefined
{
  if (typeof raw !== "string") {
    return undefined;
  }
  return clipText(raw, max) || undefined;
}

function restoreSteps(raw: unknown): string[] | undefined
{
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const steps: string[] = [];
  for (const entry of raw) {
    if (steps.length >= MAX_STEPS) {
      break;
    }
    const step = restoreText(entry, MAX_STEP_TEXT);
    if (step) {
      steps.push(step);
    }
  }
  return steps.length ? steps : undefined;
}

/** Rebuilds a saved copy field by field and drops its clock start. */
export function restoreProgress(value: unknown): SessionProgress | undefined
{
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  if (!Array.isArray(rec.goals)) {
    return undefined;
  }
  const goals: ProgressGoal[] = [];
  for (const raw of rec.goals) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      continue;
    }
    const goal = raw as Record<string, unknown>;
    const text = restoreText(goal.text, MAX_GOAL_TEXT);
    if (!text) {
      continue;
    }
    if (typeof goal.estMs !== "number" || !Number.isFinite(goal.estMs)) {
      continue;
    }
    const estMs = Math.min(MAX_EST_MS, Math.max(MIN_EST_MS, goal.estMs));
    const spentMs =
      typeof goal.spentMs === "number" && Number.isFinite(goal.spentMs)
        ? Math.max(0, goal.spentMs)
        : 0;
    const steps = restoreSteps(goal.steps);
    const blockId =
      typeof goal.blockId === "string" && goal.blockId
        ? goal.blockId.slice(0, 200)
        : undefined;
    goals.push({
      text,
      estMs,
      ...(steps ? { steps } : {}),
      spentMs,
      ...(blockId ? { blockId } : {}),
    });
  }
  if (!goals.length) {
    return undefined;
  }
  const current = rec.current;
  if (
    typeof current !== "number" ||
    !Number.isInteger(current) ||
    current < 0 ||
    current > goals.length
  ) {
    return undefined;
  }
  const endedAt = rec.endedAt;
  return {
    goals,
    current,
    ...(typeof endedAt === "number" && Number.isFinite(endedAt) ? { endedAt } : {}),
  };
}

/** The copy to save: running time folded into spentMs, and no clock start. */
export function savedProgress(
  progress: SessionProgress | undefined,
  now: number,
): SessionProgress | undefined
{
  if (!progress) {
    return undefined;
  }
  const elapsed = progress.since !== undefined ? Math.max(0, now - progress.since) : 0;
  const goals = progress.goals.map((goal, index) =>
    index === progress.current && elapsed > 0
      ? { ...goal, spentMs: goal.spentMs + elapsed }
      : goal,
  );
  const { since: _since, ...rest } = progress;
  return { ...rest, goals };
}

/** After an edited message cut the chat: no goals from the cut part, no jumps into it. */
export function progressAfterCut(
  progress: SessionProgress | undefined,
  blocks: readonly { id: string }[],
): SessionProgress | undefined
{
  if (!progress) {
    return undefined;
  }
  const ids = new Set(blocks.map((block) => block.id));
  const isCut = (goal: ProgressGoal) => goal.blockId !== undefined && !ids.has(goal.blockId);
  if (!progress.goals.some(isCut)) {
    return progress;
  }
  if (isCut(progress.goals[0])) {
    return undefined;
  }
  return {
    ...progress,
    goals: progress.goals.map((goal) => (isCut(goal) ? { ...goal, blockId: undefined } : goal)),
  };
}
