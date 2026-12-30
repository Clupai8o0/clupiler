import type { Session } from "./session";
import { USAGE_LIMIT_RESUME_GRACE_MS } from "./usageLimit";

/** Chat id → epoch ms of its limit reset, for chats set to resume then. */
export type ArmedResumes = Readonly<Record<string, number>>;
export const ARMED_RESUMES_KEY = "monocode.usageLimitResume.v1";
/** How long the main window waits, past the grace, before it loads an armed
 * chat itself: a window that already has the chat loaded goes first. */
export const ARMED_RESUME_HEAD_START_MS = 10_000;
/** How long to wait before loading an armed chat again after a failed read. */
export const ARMED_RESUME_RETRY_MS = 60_000;

function validReset(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function readArmedResumes(raw: string | null): ArmedResumes {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([, at]) => validReset(at)));
  } catch {
    return {};
  }
}

/** Only a loaded chat can replace or cancel its saved schedule. */
export function nextArmedResumes(saved: ArmedResumes, loaded: readonly Session[]): ArmedResumes {
  let next: Record<string, number> | undefined;
  for (const { id, usageLimit } of loaded) {
    const at = usageLimit?.resumeAtReset === true && validReset(usageLimit.resetsAt)
      ? usageLimit.resetsAt
      : undefined;
    const previous = (next ?? saved)[id];
    if (at === (validReset(previous) ? previous : undefined)) continue;
    next ??= Object.assign(Object.create(null) as Record<string, number>, saved);
    if (at === undefined) delete next[id];
    else next[id] = at;
  }
  return next ?? saved;
}

export function dueArmedResumes(
  saved: ArmedResumes,
  loadedIds: ReadonlySet<string>,
  now: number,
): string[] {
  return Object.keys(saved)
    .filter((id) => !loadedIds.has(id) && saved[id] + USAGE_LIMIT_RESUME_GRACE_MS <= now)
    .sort((a, b) => saved[a] - saved[b]);
}

export function nextArmedCheck(
  saved: ArmedResumes,
  loadedIds: ReadonlySet<string>,
  now: number,
): number | undefined {
  let earliest = Infinity;
  for (const [id, at] of Object.entries(saved)) {
    if (!loadedIds.has(id)) earliest = Math.min(earliest, at);
  }
  return earliest === Infinity ? undefined : Math.max(0, earliest + USAGE_LIMIT_RESUME_GRACE_MS - now);
}

/** An armed chat that would not load is forgotten only when its save is
 * confirmed missing. A read that failed says nothing: keep it and try again. */
export async function armedChatGone(read: () => Promise<unknown>): Promise<boolean> {
  try {
    return (await read()) == null;
  } catch {
    return false;
  }
}
