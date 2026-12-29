import { MOVE_IN_KEY, moveInStatus } from "../../moveIn/model/moveIn";
import { knownProjectPaths } from "../../projects/model/recents";
import { initializeOnboarding, onboardingUndecided } from "./onboarding";

/** The longest a new profile's check may hold back the first paint. */
const MAX_WAIT_MS = 500;

/** Resolves once setup is decided, or after a short wait. A slow check then shows setup when it lands. */
export function startOnboarding(smokeConfig: Promise<unknown>): Promise<void> {
  const decided = decide(smokeConfig);
  if (!onboardingUndecided()) return decided;
  return Promise.race([decided, new Promise<void>((resolve) => setTimeout(resolve, MAX_WAIT_MS))]);
}

function decide(smokeConfig: Promise<unknown>) {
  return initializeOnboarding(async () => {
    // Native smoke_config is always null in release builds.
    const smoke = (await smokeConfig) != null;
    const hasProjects = knownProjectPaths().length > 0;
    const imported = JSON.parse(localStorage.getItem(MOVE_IN_KEY) ?? "null")?.state === "imported";
    // Boot history only includes the last folder. Move In checks the whole sessions table.
    if (smoke || hasProjects || imported) return { hasProjects, hasSessions: false, imported, smoke };
    const { targetHasData, targetUnreadable } = await moveInStatus();
    // Stay quiet and decide on a later launch, so an existing person never sees setup by mistake.
    if (targetUnreadable) throw new Error("saved chats could not be checked");
    return { hasProjects, hasSessions: targetHasData, imported, smoke };
  });
}
