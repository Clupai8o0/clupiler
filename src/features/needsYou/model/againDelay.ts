import { writePreference } from "../../settings/model/storageFlags";
import { NEEDS_AGAIN_MS } from "./needsYou";

/** Smoke runs shorten the wait by setting this key before launch. */
export const AGAIN_MS_KEY = "monocode.needsYou.againMs";
const NEVER = "never";

/** Waits Settings offers before an unanswered question alerts again. */
export const AGAIN_CHOICES: readonly number[] = [
  2 * 60_000,
  NEEDS_AGAIN_MS,
  15 * 60_000,
  Infinity,
];

/** How long an unanswered question waits before it alerts again; Infinity is never. */
export function loadAgainDelay(): number {
  try {
    const raw = localStorage.getItem(AGAIN_MS_KEY);
    if (raw === NEVER) return Infinity;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : NEEDS_AGAIN_MS;
  } catch {
    return NEEDS_AGAIN_MS;
  }
}

export function saveAgainDelay(delay: number) {
  try {
    writePreference(
      AGAIN_MS_KEY,
      Number.isFinite(delay) ? String(delay) : NEVER,
    );
  } catch {
    // private mode / quota
  }
}
