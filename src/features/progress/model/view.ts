import type { SessionProgress } from "./types";
import type { Block } from "../../sessions/model/session";

export type GoalState = "done" | "current" | "next";

export type GoalView = {
  number: number;
  text: string;
  steps: readonly string[];
  state: GoalState;
  estMs: number;
  spentMs: number;
  /** How long its piece of the bar is, against the others. */
  lengthMs: number;
  /** Share of the piece that is filled, 0 to 1. */
  filled: number;
  /** Where the estimate ends on a piece that ran past it, 0 to 1. */
  estimate: number;
  /** Working time before it starts, for goals still to come. */
  startsInMs: number;
  blockId?: string;
};

export type ProgressView = {
  goals: GoalView[];
  finished: boolean;
  spentMs: number;
  /** What the whole task looks like taking now. */
  totalMs: number;
  /** What the agent planned. */
  plannedMs: number;
  /** The current goal has run past its estimate. */
  late: boolean;
};

/** A goal that ran out of time always looks a little short of finished. */
const OVERRUN = 1.08;

export function progressView(progress: SessionProgress, now: number): ProgressView
{
  const finished = progress.current >= progress.goals.length;
  const running = progress.since === undefined ? 0 : Math.max(0, now - progress.since);
  let elapsed = 0;
  let late = false;
  const goals = progress.goals.map((goal, index): GoalView => {
    const state = index < progress.current ? "done" : index === progress.current ? "current" : "next";
    const spentMs = goal.spentMs + (state === "current" ? running : 0);
    const over = state === "current" && spentMs > goal.estMs;
    late ||= over;
    const lengthMs = state === "done"
      ? spentMs
      : state === "current" ? (over ? spentMs * OVERRUN : goal.estMs) : goal.estMs;
    const startsInMs = elapsed;
    elapsed += lengthMs;
    return {
      number: index + 1,
      text: goal.text,
      steps: goal.steps ?? [],
      state,
      estMs: goal.estMs,
      spentMs,
      lengthMs,
      filled: state === "done" ? 1 : state === "next" || lengthMs <= 0 ? 0 : spentMs / lengthMs,
      estimate: over ? goal.estMs / lengthMs : 1,
      startsInMs,
      ...(goal.blockId ? { blockId: goal.blockId } : {}),
    };
  });
  const spentMs = goals.reduce((sum, goal) => sum + goal.spentMs, 0);
  return {
    goals: goals.map((goal) => ({ ...goal, startsInMs: Math.max(0, goal.startsInMs - spentMs) })),
    finished,
    spentMs,
    totalMs: elapsed,
    plannedMs: goals.reduce((sum, goal) => sum + goal.estMs, 0),
    late,
  };
}

/** A finished bar stays until the user writes again; an unfinished one stays. */
export function progressVisible(
  progress: SessionProgress | undefined,
  blocks: readonly Pick<Block, "role" | "startedAt" | "sentAt" | "internal">[],
): progress is SessionProgress
{
  if (!progress?.goals.length) {
    return false;
  }
  const { endedAt } = progress;
  if (endedAt === undefined) {
    return true;
  }
  for (let i = blocks.length - 1; i >= 0; i--) {
    const { role, startedAt, sentAt, internal } = blocks[i];
    const at = startedAt ?? sentAt;
    if (role === "user" && !internal && at !== undefined) {
      return at <= endedAt;
    }
  }
  return true;
}

/** 5:04, or 1:02:09 past an hour, like a video's clock. */
export function clockTime(ms: number): string
{
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const seconds = String(total % 60).padStart(2, "0");
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}

export function roughTime(ms: number): string
{
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) {
    return `${minutes} min`;
  }
  const rest = minutes % 60;
  return rest ? `${Math.floor(minutes / 60)} h ${rest} min` : `${Math.floor(minutes / 60)} h`;
}

export function timeOfDay(at: number): string
{
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}
