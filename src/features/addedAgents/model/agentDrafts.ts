import type { AddedAgent } from "../../sessions/model/addedAgents";
import type { AddedHarness } from "../../sessions/model/session";
import type { InstalledAgent, RegistryAgent } from "./agentsApi";

/** An agent as a person is about to approve it. A new one gets its id when it is saved. */
export type AgentDraft = Omit<AddedAgent, "id"> & { id?: AddedHarness };

/** Shown before anyone types in the search box. */
const COMMON = ["gemini", "github-copilot-cli", "qwen-code", "kimi-code", "cline", "goose"];
const SHOWN = 12;

export function entriesToShow(
  entries: readonly RegistryAgent[],
  query: string,
): { shown: RegistryAgent[]; more: number } {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    const shown = COMMON.flatMap((id) => entries.filter((entry) => entry.id === id));
    return { shown, more: entries.length - shown.length };
  }
  const found = entries.filter((entry) => {
    const text = `${entry.name} ${entry.id} ${entry.description}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
  const first = words[0]!;
  const inName = (entry: RegistryAgent) => entry.name.toLowerCase().includes(first);
  found.sort((a, b) => Number(inName(b)) - Number(inName(a)));
  return { shown: found.slice(0, SHOWN), more: Math.max(0, found.length - SHOWN) };
}

/** How to start a registry agent. One that is a download is known only after it. */
export function registryDraft(
  entry: RegistryAgent,
  existing: AddedAgent | undefined,
  installed?: InstalledAgent,
): AgentDraft | null {
  const started =
    installed ??
    (entry.package && entry.kind !== "binary"
      ? {
          command: entry.kind,
          args: [...(entry.kind === "npx" ? ["-y"] : []), entry.package, ...entry.args],
          vars: entry.vars,
          version: entry.version,
        }
      : null);
  if (!started) {
    return null;
  }
  return {
    ...(existing ? { id: existing.id } : {}),
    name: existing?.name ?? entry.name,
    command: started.command,
    args: started.args,
    env: existing?.env ?? [],
    ...(Object.keys(started.vars).length > 0 ? { vars: started.vars } : {}),
    registry: { id: entry.id, version: started.version },
  };
}

export function missingProgram(command: string): string {
  if (command === "npx") {
    return "This agent needs Node.js. Install it, then try again.";
  }
  if (command === "uvx") {
    return "This agent needs uv. Install it, then try again.";
  }
  return `“${command}” isn't on this computer. Check the spelling, or give its full path.`;
}
