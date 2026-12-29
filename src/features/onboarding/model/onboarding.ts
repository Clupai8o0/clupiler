import { useSyncExternalStore } from "react";
import type { SubmissionAcceptance } from "../../../app/model/submissionAcceptance";
import type { signInState } from "../../accountHealth/model/accountHealth";
import type { HarnessId } from "../../sessions/model/session";
import type { RuntimeSnapshot } from "../../sessions/runtime/runtimeTypes";

export const ONBOARDING_KEY = "monocode.onboarding.v1";
type Reason = "finished" | "skipped" | "existing";
type Onboarding = { state: "active" } | { state: "done"; reason?: Reason };
type Profile = { hasProjects: boolean; hasSessions: boolean; imported: boolean; smoke: boolean };

export function decideOnboarding(raw: string | null, profile?: Profile): Onboarding {
  if (raw !== null) {
    try {
      const value = JSON.parse(raw);
      if (value?.state === "active" && value.reason === undefined) return { state: "active" };
      if (value?.state === "done" && ["finished", "skipped", "existing"].includes(value.reason)) {
        return { state: "done", reason: value.reason };
      }
    } catch {
      // An unreadable preference is never an invitation to show setup again.
    }
    return { state: "done" };
  }
  if (!profile || profile.smoke) return { state: "done" };
  return profile.hasProjects || profile.hasSessions || profile.imported
    ? { state: "done", reason: "existing" }
    : { state: "active" };
}

let active = false;
/** True while a new profile is being checked. A message sent then already finishes setup. */
let undecided = false;
const listeners = new Set<() => void>();

export function syncOnboardingStorage(event: StorageEvent) {
  if (event.key !== ONBOARDING_KEY && event.key !== null) return;
  try {
    // A newer local decision may have overtaken a queued event from another window.
    setActive(decideOnboarding(localStorage.getItem(ONBOARDING_KEY)).state === "active");
  } catch {
    setActive(false);
  }
}

function setActive(next: boolean) {
  if (active === next) return;
  active = next;
  for (const listener of listeners) listener();
}

function save(value: Onboarding, storage?: Storage) {
  try {
    (storage ?? localStorage).setItem(ONBOARDING_KEY, JSON.stringify(value));
    setActive(value.state === "active");
  } catch {
    setActive(false);
    if (value.state === "active") return;
    try {
      // Full storage would keep the old "active" and bring setup back. This is shorter, so it fits once that is cleared.
      (storage ?? localStorage).removeItem(ONBOARDING_KEY);
      (storage ?? localStorage).setItem(ONBOARDING_KEY, JSON.stringify({ state: "done" }));
    } catch {
      // Storage is unavailable, so there is nothing left to correct.
    }
  }
}

export async function initializeOnboarding(readProfile: () => Promise<Profile>) {
  try {
    let raw = localStorage.getItem(ONBOARDING_KEY);
    if (raw === null) {
      undecided = true;
      const profile = await readProfile();
      // A second window can finish setup while the database is being checked.
      raw = localStorage.getItem(ONBOARDING_KEY);
      if (raw === null && !profile.smoke) {
        save(decideOnboarding(raw, profile));
        return;
      }
    }
    setActive(decideOnboarding(raw).state === "active");
  } catch {
    setActive(false);
  } finally {
    undecided = false;
  }
}

export function onboardingUndecided() {
  return undecided;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useOnboarding() {
  return useSyncExternalStore(subscribe, () => active, () => false);
}

export function showOnboarding() {
  save({ state: "active" });
}

export function endOnboarding(reason: Reason, storage?: Storage) {
  if (active || undecided || reason === "existing") save({ state: "done", reason }, storage);
}

export function onMessageAcceptance(result: SubmissionAcceptance) {
  if (!active && !undecided) return;
  if (typeof result === "boolean") {
    if (result) endOnboarding("finished");
  } else {
    void result.then(onMessageAcceptance, () => {});
  }
}

// phoneCommand sends directly to a Claude or Codex runtime. Ignore restored turns and queue drains.
export function onRuntimeMessage(next: RuntimeSnapshot, previous?: RuntimeSnapshot) {
  if ((!active && !undecided) || !previous) return;
  const fresh = (id: string) => id.startsWith("phone-") && previous.turn?.request.id !== id &&
    !previous.queue.some((row) => row.id === id) && !previous.steeringIds.includes(id) &&
    !previous.pendingSteers.some((row) => row.id === id);
  if ((next.turn && fresh(next.turn.request.id)) || next.queue.some((row) => fresh(row.id))) {
    endOnboarding("finished");
  }
}

export type SetupAgent = {
  harness: HarnessId;
  accountId: string;
  signIn: ReturnType<typeof signInState>;
  blocked?: boolean;
};

export function setupSteps(installed: SetupAgent[], selected: HarnessId, folder: boolean) {
  const usable = installed.filter((row) => !row.blocked && row.signIn !== "out");
  const agent = usable.find((row) => row.harness === selected)
    ?? usable.find((row) => row.signIn === "in")
    ?? usable.find((row) => row.signIn === "unknown");
  return { agent, folder, starters: folder && !!agent };
}
