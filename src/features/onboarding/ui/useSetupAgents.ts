import { useCallback, useEffect, useReducer, useRef, useState, useSyncExternalStore } from "react";
import {
  getHarnessAvailabilitySnapshot, hasProbedHarnessAvailability, isHarnessAvailable,
  probeHarnessAvailability, subscribeHarnessAvailability,
} from "../../../integrations/harness/core/availability";
import { isLiveHarness } from "../../../integrations/harness/core/registry";
import { accountSignIn, recheckHealth, useHealthIssues } from "../../accountHealth/model/healthStore";
import { accountStartError, autoAccountPick } from "../../providers/model/autoAccount";
import { looksLikeProject } from "../../projects/model/recents";
import {
  selectedProviderAccountId, subscribeProviderAccounts, supportsProviderAccounts,
} from "../../providers/model/providerAccounts";
import { continueHost } from "../../sessions/model/continueHost";
import { pickerWalls } from "../../sessions/model/continuePicker";
import {
  getPickerVisibilitySnapshot, showProviderInModelPicker, subscribePickerVisibility,
} from "../../sessions/model/models";
import {
  loadProjectProviderSettings, projectProvidersRevision, subscribeProjectProviders,
} from "../../sessions/model/projectProviders";
import { everyHarness, type HarnessId } from "../../sessions/model/session";

function enabledAgents(cwd: string, sessionId: string) {
  const agents = everyHarness();
  const walls = pickerWalls(agents, {
    client: looksLikeProject(cwd) && !!continueHost()?.client(cwd, sessionId),
    hidden: loadProjectProviderSettings(cwd).hidden ?? [],
  });
  return agents.filter((id) =>
    isLiveHarness(id) && showProviderInModelPicker(id, true, true) &&
    !walls.some((wall) => wall.harness === id),
  );
}

export function useSetupAgents(cwd: string, sessionId: string, selected: HarnessId, accountId?: string) {
  useSyncExternalStore(subscribeHarnessAvailability, getHarnessAvailabilitySnapshot);
  useSyncExternalStore(subscribePickerVisibility, getPickerVisibilitySnapshot);
  useSyncExternalStore(subscribeProjectProviders, projectProvidersRevision);
  useHealthIssues();
  const [, changed] = useReducer((n: number) => n + 1, 0);
  useEffect(() => subscribeProviderAccounts(changed), []);

  const [checking, setChecking] = useState(() => !hasProbedHarnessAvailability());
  const [failed, setFailed] = useState(false);
  const loginFor = useCallback((harness: HarnessId) => {
    const pinned = selected === harness ? accountId : undefined;
    const id = supportsProviderAccounts(harness)
      ? pinned ?? autoAccountPick(harness, "lead", [], cwd)?.id ?? selectedProviderAccountId(harness, cwd)
      : "default";
    const blocked = supportsProviderAccounts(harness) && !!accountStartError(harness, id, cwd);
    return { harness, accountId: id, blocked };
  }, [cwd, selected, accountId]);
  const check = useCallback(async (force: boolean) => {
    setChecking(true);
    setFailed(false);
    try {
      await probeHarnessAvailability({ force });
      const found = enabledAgents(cwd, sessionId).filter(isHarnessAvailable).map(loginFor).filter((login) => !login.blocked);
      if (force && found.length) {
        await Promise.all(found.map(({ harness, accountId }) => recheckHealth({ force, login: { harness, accountId } })));
      } else {
        await recheckHealth();
      }
    } catch {
      setFailed(true);
    } finally {
      setChecking(false);
    }
  }, [cwd, sessionId, loginFor]);
  useEffect(() => { void check(false); }, [check]);

  const enabled = enabledAgents(cwd, sessionId);
  const now = Date.now();
  const installed = enabled.filter(isHarnessAvailable).map((id) => {
    const login = loginFor(id);
    return { ...login, signIn: accountSignIn(id, login.accountId, now).signIn };
  });
  return {
    installed, missing: enabled.filter((id) => !isHarnessAvailable(id)),
    checking, failed, check, changed,
  };
}

export function useCheckOnFocus(showing: boolean, check: (force: boolean) => void) {
  const lastFocus = useRef(-Infinity);
  useEffect(() => {
    if (!showing) return;
    const onFocus = () => {
      const now = performance.now();
      if (now - lastFocus.current < 5000) return;
      lastFocus.current = now;
      check(true);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [showing, check]);
}
