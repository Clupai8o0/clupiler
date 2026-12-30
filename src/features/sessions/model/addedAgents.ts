import type { AddedHarness } from "./session";

/** Agents someone added on this computer. Each speaks ACP, the shared language
 * agents talk to an app in, so one adapter runs them all. The list comes from
 * the program that starts them (the Mac app or the engine), which runs nothing
 * a person did not approve there. */
export type AddedAgent = {
  id: AddedHarness;
  name: string;
  /** A full path, or a name to look up on this computer. */
  command: string;
  args: string[];
  /** Names of the environment variables it may see besides the safe ones. Never their values. */
  env: string[];
  /** Plain settings its registry entry starts it with. Shown before approval, so never a secret. */
  vars?: Record<string, string>;
  /** Where it came from in the public registry, when it did. */
  registry?: { id: string; version: string };
};

/** Parts of the protocol an agent may leave out. The app shows a control only for one it has. */
export type AgentAbility = "images" | "plan";

const ADDED = /^acp-[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

/** Ours, or able to load code into the program: nobody can hand these to an agent. */
const RESERVED_ENV = /^(?:MONOCODE_|CLUPILER_|OP_SERVICE_ACCOUNT_TOKEN$|DYLD_|LD_|NODE_OPTIONS$)/i;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
export const MAX_ADDED_AGENTS = 50;

/** Asks the app to open Settings → More agents. */
export const OPEN_ADDED_AGENTS_EVENT = "monocode:open-added-agents";

let agents: readonly AddedAgent[] = [];
/** Names of agents that only another computer has. */
const names = new Map<string, string>();
const listeners = new Set<() => void>();

/** True for a well-formed id, on this computer or not: its chats still open. */
export function isAddedHarness(value: unknown): value is AddedHarness {
  return typeof value === "string" && ADDED.test(value);
}

export function addedAgents(): readonly AddedAgent[] {
  return agents;
}

export function addedAgent(id: string): AddedAgent | undefined {
  return agents.find((agent) => agent.id === id);
}

function text(value: unknown, max: number): value is string {
  // eslint-disable-next-line no-control-regex
  return typeof value === "string" && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
}

/** True when a variable may be handed to an added agent. */
export function agentEnvAllowed(name: unknown): name is string {
  return typeof name === "string" && ENV_NAME.test(name) && !RESERVED_ENV.test(name);
}

/** Reads one agent from a file, a request or the form. Throws a sentence a person can act on. */
export function readAddedAgent(value: unknown): AddedAgent {
  const input = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const { id, name, command, args, env, vars, registry } = input;
  if (!isAddedHarness(id)) {
    throw new Error("This agent has no usable id");
  }
  if (!text(name, 60) || !name.trim()) {
    throw new Error("Give the agent a name of up to 60 characters");
  }
  // A path from the root or the home folder, or a bare name. A path inside a
  // project would let that project choose what runs.
  if (!text(command, 1024) || !/^(?:~?[/\\]|[A-Za-z]:[/\\]|[A-Za-z0-9_][A-Za-z0-9._+-]*$)/.test(command)) {
    throw new Error("The command must be a full path or a program's name");
  }
  if (!Array.isArray(args) || args.length > 40 || !args.every((arg) => text(arg, 1000))) {
    throw new Error("The command has too many or unreadable arguments");
  }
  if (!Array.isArray(env) || env.length > 20 || !env.every(agentEnvAllowed)) {
    throw new Error("One of the environment variable names can't be used");
  }
  const fixed = vars === undefined ? [] : Object.entries(vars && typeof vars === "object" ? vars : { "": null });
  if (fixed.length > 20 || !fixed.every(([key, set]) => agentEnvAllowed(key) && text(set, 500))) {
    throw new Error("One of the agent's settings can't be used");
  }
  const source = registry as { id?: unknown; version?: unknown } | undefined;
  if (source !== undefined && !(source && text(source.id, 80) && text(source.version, 80))) {
    throw new Error("This agent's registry entry is unreadable");
  }
  return {
    id,
    name: name.trim(),
    command,
    args: [...args] as string[],
    env: [...new Set(env as string[])],
    ...(fixed.length ? { vars: Object.fromEntries(fixed) as Record<string, string> } : {}),
    ...(source ? { registry: { id: String(source.id), version: String(source.version) } } : {}),
  };
}

/** Leaves out an entry this version can't read, never the whole list. */
export function readAddedAgents(value: unknown): AddedAgent[] {
  return (Array.isArray(value) ? value : []).flatMap((entry) => {
    try {
      return [readAddedAgent(entry)];
    } catch {
      return [];
    }
  });
}

/** Equal for two copies of the same approval, however their settings are ordered. */
export function agentFingerprint({ id, name, command, args, env, vars, registry }: AddedAgent): string {
  return JSON.stringify([
    id, name, command, args, env, Object.entries(vars ?? {}).sort(), registry?.id, registry?.version,
  ]);
}

/** What an agent is started with. Its name is only for people, so a new one changes nothing here. */
export function agentStart(id: string): string | undefined {
  const agent = addedAgent(id);
  return agent && agentFingerprint({ ...agent, name: "" });
}

/** An agent that did not change stays the same object, so comparing objects tells whether it did. */
export function setAddedAgents(next: readonly AddedAgent[]): void {
  agents = next.filter((agent) => isAddedHarness(agent.id)).map((agent) => {
    const known = addedAgent(agent.id);
    return known && agentFingerprint(known) === agentFingerprint(agent) ? known : agent;
  });
  notify();
}

export function subscribeAddedAgents(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Another computer's name for an agent, for its chats here. */
export function nameAddedAgents(list: readonly { id: string; name: string }[]): void {
  let changed = false;
  for (const { id, name } of list) {
    if (isAddedHarness(id) && name.trim() && names.get(id) !== name) {
      names.set(id, name);
      changed = true;
    }
  }
  if (changed) {
    notify();
  }
}

/** "acp-kimi-code" reads "Kimi Code" when no computer has said its name. */
export function addedAgentName(id: string): string {
  return (
    addedAgent(id)?.name ??
    names.get(id) ??
    id.replace(/^acp-/, "").split("-").filter(Boolean)
      .map((word) => word[0]!.toUpperCase() + word.slice(1)).join(" ")
  );
}

/** An id for a new agent, never one that is already in use. */
export function addedHarnessId(name: string, taken: Iterable<string>): AddedHarness {
  const used = new Set(taken);
  const slug =
    name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "agent";
  let id: AddedHarness = `acp-${slug}`;
  for (let n = 2; used.has(id); n += 1) {
    id = `acp-${slug}-${n}`;
  }
  return id;
}

function notify() {
  for (const listener of listeners) {
    listener();
  }
}
