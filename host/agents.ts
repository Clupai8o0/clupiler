import { randomUUID } from "node:crypto";
import { lstat, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { RemoteProvider } from "../src/features/connections/model/protocol";
import type { AddedHarness } from "../src/features/sessions/model/session";
import {
  isAddedHarness,
  MAX_ADDED_AGENTS,
  readAddedAgent,
  setAddedAgents,
  type AddedAgent,
} from "../src/features/sessions/model/addedAgents";
import { AGENT_NOT_INSTALLED, resolveAgentCommand } from "./process";

type Unavailable = Partial<Record<RemoteProvider, string>>;
const unreadable = "Couldn't read agents.json. Check the file before changing your agents.";

async function readAgents(path: string): Promise<AddedAgent[]> {
  try {
    // A dangling link is a damaged list, not permission to replace it.
    const file = await lstat(path).catch(error => {
      if (error.code !== "ENOENT") {
        throw error;
      }
    });
    if (!file) {
      return [];
    }
    if (!file.isFile()) {
      throw new Error(unreadable);
    }
    const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readFile(path)));
    if (data?.version !== 1 || !Array.isArray(data.agents) || data.agents.length > MAX_ADDED_AGENTS) {
      throw new Error(unreadable);
    }
    const agents: AddedAgent[] = data.agents.map(readAddedAgent);
    if (new Set(agents.map(agent => agent.id)).size !== agents.length) {
      throw new Error(unreadable);
    }
    return agents;
  } catch {
    // JSON parse errors can contain part of the command or its settings.
    throw new Error(unreadable);
  }
}

async function writeAgents(path: string, agents: AddedAgent[]): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify({ version: 1, agents }));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } catch {
    await unlink(temporary).catch(() => {});
    throw new Error("Couldn't save agents.json. Check that the folder is writable.");
  }
}

/** One owner per engine. Keep the tables the server and worker picker already hold. */
export class HostAgents {
  private readonly path: string;
  private pending = Promise.resolve();
  private closed = false;
  private current?: AddedAgent[];
  changed?: (ids: AddedHarness[]) => void;

  constructor(
    directory: string,
    private readonly available: RemoteProvider[],
    readonly unavailable: Unavailable = {},
  ) {
    this.path = join(directory, "agents.json");
  }

  list() {
    return this.update();
  }

  close() {
    this.closed = true;
    return this.pending;
  }

  save(value: unknown) {
    return this.update(agents => {
      const agent = readAddedAgent(value);
      const index = agents.findIndex(current => current.id === agent.id);
      if (index !== -1) {
        agents[index] = agent;
      } else if (agents.length >= MAX_ADDED_AGENTS) {
        throw new Error(`You can add up to ${MAX_ADDED_AGENTS} agents. Remove one first.`);
      } else {
        agents.push(agent);
      }
    });
  }

  remove(id: unknown) {
    return this.update(agents => {
      if (!isAddedHarness(id)) {
        throw new Error("Choose an agent you added.");
      }
      const index = agents.findIndex(agent => agent.id === id);
      if (index !== -1) {
        agents.splice(index, 1);
      }
    });
  }

  private update(edit?: (agents: AddedAgent[]) => void) {
    if (this.closed) {
      return Promise.reject(new Error("The engine is stopping."));
    }
    const result = this.pending.then(async () => {
      const agents = await readAgents(this.path).catch(error => {
        this.publish([], {});
        throw error;
      });
      if (edit) {
        edit(agents);
        await writeAgents(this.path, agents);
      }
      const unavailable: Record<string, string> = {};
      await Promise.all(agents.map(async agent => {
        if (!await resolveAgentCommand(agent.command)) {
          unavailable[agent.id] = AGENT_NOT_INSTALLED;
        }
      }));
      if (edit || JSON.stringify(agents) !== JSON.stringify(this.current) ||
        agents.some(agent => unavailable[agent.id] !== this.unavailable[agent.id])) {
        this.publish(agents, unavailable);
      }
      return { agents, unavailable };
    });
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  private publish(agents: AddedAgent[], unavailable: Record<string, string>) {
    // Keep an unrelated save from cancelling a launch or model probe in progress.
    const previous = new Map(this.current?.map(agent => [agent.id, agent]));
    const changed = new Set(previous.keys());
    this.current = agents.map(agent => {
      const old = previous.get(agent.id);
      if (old && this.unavailable[agent.id] === unavailable[agent.id] && JSON.stringify(old) === JSON.stringify(agent)) {
        changed.delete(agent.id);
        return old;
      }
      changed.add(agent.id);
      return agent;
    });
    setAddedAgents(this.current);
    const installed = agents.filter(agent => !unavailable[agent.id]).map(agent => agent.id);
    this.available.splice(0, this.available.length, ...this.available.filter(id => !isAddedHarness(id)), ...installed);
    for (const id of Object.keys(this.unavailable)) {
      if (isAddedHarness(id)) {
        delete this.unavailable[id];
      }
    }
    Object.assign(this.unavailable, unavailable);
    this.changed?.([...changed]);
  }
}
