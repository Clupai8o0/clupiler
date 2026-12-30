import { emit, listen } from "@tauri-apps/api/event";
import { probeHarnessAvailability } from "../../../integrations/harness/core/availability";
import { discoverAcpModels } from "../../../integrations/harness/providers/acp/acpCatalog";
import {
  LOCAL_ENGINE_MACHINE_ID,
  LOCAL_ENGINE_STATUS_EVENT,
} from "../../connections/model/localEngine";
import {
  addedAgent,
  addedAgents,
  agentFingerprint,
  setAddedAgents,
  type AddedAgent,
} from "../../sessions/model/addedAgents";
import { clearHarnessModels, setHarnessModels } from "../../sessions/model/models";
import type { AddedHarness } from "../../sessions/model/session";
import { approvedAgents, machineAgents } from "./agentsApi";

/** Every window keeps its own copy of the list, so each has to hear about a change. */
const CHANGED = "monocode:added-agents";
const source = crypto.randomUUID();

/** Read the list before the first paint, so a chat of an added agent opens as one. */
export async function loadAddedAgents(): Promise<void> {
  take(await approvedAgents());
}

function take(next: AddedAgent[]) {
  const before = addedAgents();
  setAddedAgents(next);
  for (const agent of before) {
    const now = addedAgent(agent.id);
    // Another command, or another account for it, may offer other models. A new name does not.
    if (!now || agentFingerprint({ ...now, name: agent.name }) !== agentFingerprint(agent)) {
      clearHarnessModels(agent.id);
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
  take(next);
  await Promise.allSettled([
    lookAgain(),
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

let copying: Promise<void> = Promise.resolve();

/** The background engine on this computer runs phone and background chats. It is the
 * same computer and the same person, so it follows the list approved here. */
export function copyToLocalEngine(): Promise<void> {
  copying = copying.then(copyNow).catch((error: unknown) => {
    // Off, still starting, or older than this feature. Its next start tries again.
    console.debug("[monocode] added agents not copied", error);
  });
  return copying;
}

async function copyNow() {
  const engine = machineAgents(LOCAL_ENGINE_MACHINE_ID);
  // Read again: another window may have changed the list since.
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
  return stopAll([listen(LOCAL_ENGINE_STATUS_EVENT, () => void copyToLocalEngine())]);
}

function stopAll(listening: Promise<() => void>[]): () => void {
  return () => {
    for (const stop of listening) {
      void stop.then((unlisten) => unlisten()).catch(() => undefined);
    }
  };
}
