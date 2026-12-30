import { emit, listen } from "@tauri-apps/api/event";
import { probeHarnessAvailability } from "../../../integrations/harness/core/availability";
import { discoverAcpModels } from "../../../integrations/harness/providers/acp/acpCatalog";
import {
  LOCAL_ENGINE_MACHINE_ID,
  LOCAL_ENGINE_STATUS_EVENT,
  localEngineStatus,
} from "../../connections/model/localEngine";
import {
  addedAgents,
  agentFingerprint,
  agentStart,
  setAddedAgents,
  type AddedAgent,
} from "../../sessions/model/addedAgents";
import { clearHarnessModels, setHarnessModels } from "../../sessions/model/models";
import type { AddedHarness } from "../../sessions/model/session";
import { approvedAgents, machineAgents } from "./agentsApi";

/** Every window keeps its own copy of the list, so each has to hear about a change. */
const CHANGED = "monocode:added-agents";
const source = crypto.randomUUID();

let reads = 0;
let newest = 0;

/** Read the list before the first paint, so a chat of an added agent opens as one. */
export async function loadAddedAgents(): Promise<void> {
  const read = ++reads;
  const now = await approvedAgents();
  // An answer that comes late is older than what a later read already found.
  if (read > newest) {
    newest = read;
    take(now);
  }
}

function take(next: AddedAgent[]) {
  const before = addedAgents().map(({ id }) => ({ id, start: agentStart(id) }));
  setAddedAgents(next);
  for (const { id, start } of before) {
    // Another command, or another account for it, may offer other models. A new name does not.
    if (agentStart(id) !== start) {
      clearHarnessModels(id);
    }
  }
}

/** The first look may have started before the list changed. */
async function lookAgain() {
  await probeHarnessAvailability();
  await probeHarnessAvailability({ force: true });
}

/** This window changed the list: tell the other windows and the background engine. */
export async function addedAgentsChanged(next: AddedAgent[]): Promise<void> {
  // A read that is still under way began before this change.
  newest = reads;
  take(next);
  await Promise.allSettled([
    // Another window's change may have come in before this one's answer, which would undo it here.
    loadAddedAgents().catch(() => undefined).then(lookAgain),
    emit(CHANGED, { source }),
    copyToLocalEngine(),
  ]);
}

/** Asks the agent for its models and puts them in the menu. Throws why it can't. */
export async function readAgentModels(id: AddedHarness): Promise<number> {
  const models = await discoverAcpModels(id);
  setHarnessModels(id, models);
  return models.length;
}

const COPY = "monocode:added-agents-copy";

/** One window at a time, or a slower one could put back what another just removed. */
function inTurn(work: () => Promise<void>): Promise<void> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  return locks ? locks.request(COPY, { signal: AbortSignal.timeout(60_000) }, work) : work();
}

let copying: Promise<void> = Promise.resolve();
let failures = 0;
let retry: ReturnType<typeof setTimeout> | undefined;
const RETRY_MS = [5_000, 30_000, 5 * 60_000];

let behind = false;
const watching = new Set<() => void>();

/** True while the running background engine still has the list from before a change here. */
export const engineBehind = () => behind;

export function subscribeEngineBehind(listener: () => void): () => void {
  watching.add(listener);
  return () => {
    watching.delete(listener);
  };
}

function setBehind(next: boolean) {
  if (behind !== next) {
    behind = next;
    for (const listener of watching) {
      listener();
    }
  }
}

/** The background engine on this computer runs phone and background chats. It is the
 * same computer and the same person, so it follows the list approved here. */
export function copyToLocalEngine(): Promise<void> {
  copying = copying.then(async () => {
    clearTimeout(retry);
    try {
      await inTurn(copyNow);
      failures = 0;
      setBehind(false);
    } catch (error) {
      console.debug("[monocode] added agents not copied", error);
      // One that is off gets the list when it starts, and an older one runs no added agents.
      const old = /unsupported host method/i.test(String(error));
      // One that doesn't say may well be running with the old list.
      const state = old ? "off" : await localEngineStatus().then((status) => status.state, () => "running");
      const up = state === "running";
      failures = up ? failures + 1 : 0;
      // Its connection may still be opening, so one failure is not worth a word.
      setBehind(failures > 1);
      if (up) {
        retry = setTimeout(
          () => void copyToLocalEngine(),
          RETRY_MS[Math.min(failures, RETRY_MS.length) - 1],
        );
      }
    }
  });
  return copying;
}

async function copyNow() {
  const engine = machineAgents(LOCAL_ENGINE_MACHINE_ID);
  for (;;) {
    const [mine, theirs] = await Promise.all([approvedAgents(), engine.list()]);
    for (const agent of theirs.agents) {
      if (!mine.some((entry) => entry.id === agent.id)) {
        await engine.remove(agent.id);
      }
    }
    for (const agent of mine) {
      const same = theirs.agents.find((entry) => entry.id === agent.id);
      if (!same || agentFingerprint(same) !== agentFingerprint(agent)) {
        await engine.save(agent);
      }
    }
    // Another window may have changed the list since, and this copy may have undone its own.
    const now = await approvedAgents();
    if (JSON.stringify(now.map(agentFingerprint)) === JSON.stringify(mine.map(agentFingerprint))) {
      return;
    }
  }
}

/** Follow changes made in another window. */
export function watchAddedAgents(): () => void {
  return stopAll([
    listen<{ source: string }>(CHANGED, ({ payload }) => {
      if (payload.source !== source) {
        void loadAddedAgents().then(lookAgain).catch(() => undefined);
      }
    }),
  ]);
}

/** Keep the background engine's list the same as this one, also when it restarts. */
export function watchLocalEngineAgents(): () => void {
  void copyToLocalEngine();
  const stop = stopAll([listen(LOCAL_ENGINE_STATUS_EVENT, () => void copyToLocalEngine())]);
  return () => {
    stop();
    clearTimeout(retry);
  };
}

function stopAll(listening: Promise<() => void>[]): () => void {
  return () => {
    for (const stop of listening) {
      void stop.then((unlisten) => unlisten()).catch(() => undefined);
    }
  };
}
