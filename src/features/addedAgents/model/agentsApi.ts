import { invoke } from "@tauri-apps/api/core";
import { remoteRequest } from "../../connections/model/connections";
import { readAddedAgents, type AddedAgent } from "../../sessions/model/addedAgents";

/** What one computer approved, and why an approved agent can't start there. */
export type AgentList = {
  agents: AddedAgent[];
  unavailable: Record<string, string>;
};

/** The approved list of one computer. Each computer keeps its own. */
export type AgentsApi = {
  list(): Promise<AgentList>;
  /** Adds the agent, or replaces the one with its id. */
  save(agent: AddedAgent): Promise<AgentList>;
  remove(id: string): Promise<AgentList>;
  /** Where each program is on that computer; null when it isn't there. Runs nothing. */
  check(commands: string[]): Promise<(string | null)[]>;
};

/** One entry of the public list of agents, read for this computer. */
export type RegistryAgent = {
  id: string;
  name: string;
  version: string;
  description: string;
  website?: string;
  repository?: string;
  license?: string;
  kind: "npx" | "uvx" | "binary";
  package?: string;
  args: string[];
  vars: Record<string, string>;
  installable: boolean;
  /** Why it can't be added from here. */
  reason?: string;
};

export type RegistryList = { at: number; agents: RegistryAgent[] };

/** How to start a downloaded agent. Nothing has run yet. */
export type InstalledAgent = {
  command: string;
  args: string[];
  vars: Record<string, string>;
  version: string;
};

async function withPrograms(agents: AddedAgent[]): Promise<AgentList> {
  const found = agents.length ? await macAgents.check(agents.map((agent) => agent.command)) : [];
  return {
    agents,
    unavailable: Object.fromEntries(
      agents.flatMap((agent, at) =>
        found[at] ? [] : [[agent.id, "Its program isn't on this computer any more."]],
      ),
    ),
  };
}

/** The list approved on this computer. Throws when its file can't be read. */
export const approvedAgents = async () => readAddedAgents(await invoke("agents_list"));

/** This computer, through the app's own shell. */
export const macAgents: AgentsApi = {
  list: async () => withPrograms(await approvedAgents()),
  save: async (agent) => withPrograms(readAddedAgents(await invoke("agents_save", { agent }))),
  remove: async (id) => withPrograms(readAddedAgents(await invoke("agents_remove", { id }))),
  check: (commands) => invoke<(string | null)[]>("agents_check", { commands }),
};

/** Another computer, or this one's background engine. */
export function machineAgents(machineId: string): AgentsApi {
  const list = async (method: string, params: unknown = {}): Promise<AgentList> => {
    const reply = await remoteRequest<Partial<AgentList>>(machineId, method, params);
    return { agents: readAddedAgents(reply.agents), unavailable: reply.unavailable ?? {} };
  };
  return {
    list: () => list("agents.list"),
    save: (agent) => list("agents.save", { agent }),
    remove: (id) => list("agents.remove", { id }),
    check: (commands) =>
      Promise.all(
        commands.map(async (command) =>
          (await remoteRequest<{ path: string | null }>(machineId, "agents.check", { command })).path,
        ),
      ),
  };
}

export const loadRegistry = (force = false) =>
  invoke<RegistryList>("agents_registry", { force });

export const installAgent = (registryId: string) =>
  invoke<InstalledAgent>("agents_install", { registryId });
