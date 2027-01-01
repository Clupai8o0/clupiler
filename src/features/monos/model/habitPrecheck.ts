import { invoke } from "@tauri-apps/api/core";
import { findKeys } from "../../../shared/lib/pastedKeys";
import { redactSecrets } from "../../../shared/lib/redactSecrets";
import { HABIT_RUNS_KEPT, loadHabits, updateHabits, type Habit, type HabitRun } from "./monoHabits";

export const PRECHECK_TIMEOUT_MS = 30_000;
const APPROVALS = "monocode.habitPrechecks.v1";
const CHANGED = "monocode:habit-prechecks-changed";
type Check = Pick<Habit, "id" | "precheck">;
type CheckResult = { code: number | null; timedOut: boolean; output: string };

function approvals(): Record<string, unknown> | undefined {
  let text;
  try {
    text = localStorage.getItem(APPROVALS);
  } catch {
    return undefined;
  }
  try {
    const saved = JSON.parse(text ?? "{}");
    if (saved && typeof saved === "object" && !Array.isArray(saved)) return saved;
  } catch {
    // Unreadable storage never authorizes a command.
  }
  return {};
}

/** Only call from a user action, with the exact text the person saw. */
export function approvePrecheck(monoId: string, habit: Check): boolean {
  const saved = approvals();
  if (!saved) return false;
  const key = `${monoId}:${habit.id}`;
  if (habit.precheck?.trim()) {
    saved[key] = habit.precheck;
  } else {
    if (!(key in saved)) return true;
    delete saved[key];
  }
  try {
    localStorage.setItem(APPROVALS, JSON.stringify(saved));
  } catch {
    return false;
  }
  window.dispatchEvent(new Event(CHANGED));
  return true;
}

/** All Monos share one approval map. Serialize changes across windows. */
function withApprovalLock<T>(save: () => Promise<T>): Promise<T> {
  if (typeof navigator !== "undefined" && navigator.locks?.request) {
    return navigator.locks.request(APPROVALS, save);
  }
  return save();
}

function remember(monoId: string, check: Check) {
  if (!approvePrecheck(monoId, check)) throw new Error("Could not save the check approval.");
}

/** Revoke before writing: a save can reach disk even when its reply is lost. */
export function savePrecheck(monoId: string, shown: Check, precheck: string | undefined) {
  const { id } = shown;
  return withApprovalLock(async () => {
    const changed = new Error("The check changed. Reopen the habit and try again.");
    if (precheck !== shown.precheck) {
      await updateHabits(monoId, (habits) => {
        const current = habits.find((entry) => entry.id === id);
        if (!current || current.precheck !== shown.precheck) throw changed;
        remember(monoId, { id });
        return {
          habits: habits.map((entry) => entry === current ? { ...entry, precheck } : entry),
          result: undefined,
        };
      });
    }
    if (precheck) {
      const current = (await loadHabits(monoId)).find((entry) => entry.id === id);
      if (current?.precheck !== precheck) throw changed;
      remember(monoId, { id, precheck });
    }
  });
}

export function removeHabit(monoId: string, id: string, update = updateHabits) {
  return withApprovalLock(() => update(monoId, (list) => {
    const habit = list.find((entry) => entry.id === id);
    if (!habit) throw new Error("No habit with that id; run habits.list");
    remember(monoId, { id });
    return { habits: list.filter((entry) => entry.id !== id), result: habit };
  }));
}

export function subscribePrechecks(refresh: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key === APPROVALS || event.key === null) refresh();
  };
  window.addEventListener(CHANGED, refresh);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(CHANGED, refresh);
    window.removeEventListener("storage", storage);
  };
}

export function precheckState(monoId: string, habit: Check) {
  if (!habit.precheck?.trim()) return "none";
  return approvals()?.[`${monoId}:${habit.id}`] === habit.precheck
    ? "approved"
    : "unapproved";
}

/** The claim has already moved the schedule. Record only the missed slot. */
export function afterPrecheckSkip(habit: Habit, dueAt: number, reason: string): Habit {
  const run: HabitRun = { at: dueAt, durationMs: 0, outcome: "skipped", reason };
  return { ...habit, runs: [run, ...(habit.runs ?? [])].slice(0, HABIT_RUNS_KEPT) };
}

export function precheckSkipReason(result: CheckResult | "unapproved"): string {
  if (result === "unapproved") return "Check not approved: it was changed outside the app";
  if (result.timedOut) return `Check did not finish in ${PRECHECK_TIMEOUT_MS / 1000} s`;
  const failure = result.code == null ? "Check failed" : `Check failed (exit ${result.code})`;
  // The native 4 KiB tail may lack a credential's prefix. A UTF-8 boundary
  // can shorten it by up to three bytes. Only log complete lines in that case.
  // Terminal colours can split a token or hide its leading word boundary.
  const output = result.output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  // Mask credentials first, while adjacent JSON field names are still intact.
  // Then the bare provider keys the composer also catches.
  let safe = redactSecrets(output, () => "«redacted»");
  for (const hit of findKeys(safe).reverse()) {
    safe = `${safe.slice(0, hit.start)}«redacted»${safe.slice(hit.end)}`;
  }
  const lines = safe
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"']+/gi, "«redacted URL»")
    .trimEnd().split(/[\r\n]/);
  if (new TextEncoder().encode(result.output).length >= 4096 - 3) lines.shift();
  const last = lines.pop()?.trim();
  return last ? `${failure}: ${last}`.slice(0, 240) : failure;
}

/** A missing reason means the run may proceed. Never send a rejected command to Rust. */
export async function checkHabit(monoId: string, habit: Habit, cwd: string) {
  const state = precheckState(monoId, habit);
  if (state === "none") return;
  if (state === "unapproved") return precheckSkipReason(state);
  try {
    const result = await invoke<CheckResult>("habit_precheck", { command: habit.precheck, cwd });
    if (result.timedOut || result.code !== 0) return precheckSkipReason(result);
  } catch {
    return "Could not run the check";
  }
}
