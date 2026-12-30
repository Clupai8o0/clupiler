import type { AddedAgent } from "../../sessions/model/addedAgents";
import type { BuiltInHarness } from "../../sessions/model/session";

/** Registry entries for agents the app already runs its own way. */
export const BUILT_IN_ENTRIES: Record<string, BuiltInHarness> = {
  "antigravity-acp": "antigravity",
  "claude-acp": "claude",
  "codex-acp": "codex",
  cursor: "cursor",
  devin: "devin",
  "grok-build": "grok",
  opencode: "opencode",
  "opencode-v2": "opencode",
  "pi-acp": "pi",
};

export type KnownAgent = { name: string; command: string; args: string[] };

/** Programs people install by hand, with the arguments that make each one talk to
 * an app. Looked up by name only; none is started before a person adds it. */
export const KNOWN_AGENTS: readonly KnownAgent[] = [
  { name: "Amp", command: "amp-acp", args: [] },
  { name: "Auggie", command: "auggie", args: ["--acp"] },
  { name: "Autohand Code", command: "autohand", args: ["--acp"] },
  { name: "Cline", command: "cline", args: ["--acp"] },
  { name: "CodeBuddy Code", command: "codebuddy", args: ["--acp"] },
  { name: "Crow", command: "crow-cli", args: ["acp"] },
  { name: "Factory Droid", command: "droid", args: ["exec", "--output-format", "acp-daemon"] },
  { name: "Gemini CLI", command: "gemini", args: ["--acp"] },
  { name: "GitHub Copilot", command: "copilot", args: ["--acp"] },
  { name: "goose", command: "goose", args: ["acp"] },
  { name: "Junie", command: "junie", args: ["--acp=true"] },
  { name: "Kilo", command: "kilo", args: ["acp"] },
  { name: "Kimi Code", command: "kimi", args: ["acp"] },
  { name: "Kiro", command: "kiro-cli", args: ["acp"] },
  { name: "Mistral Vibe", command: "vibe-acp", args: [] },
  { name: "Qoder", command: "qodercli", args: ["--acp"] },
  { name: "Qwen Code", command: "qwen", args: ["--acp"] },
  { name: "Stakpak", command: "stakpak", args: ["acp"] },
];

const programName = (command: string) =>
  command.replace(/^.*[/\\]/, "").replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();

/** The known programs on this computer that nobody has added yet. */
export function foundAgents(
  paths: readonly (string | null)[],
  added: readonly AddedAgent[],
): KnownAgent[] {
  const mine = new Set(added.map((agent) => programName(agent.command)));
  return KNOWN_AGENTS.filter((known, at) => paths[at] && !mine.has(known.command));
}
