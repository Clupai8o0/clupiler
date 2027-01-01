import type { BuiltinSkill } from "../../skills/model/skills";

export const STASH_COMMAND: BuiltinSkill = {
  kind: "builtin",
  name: "stash",
  invocation: "stash",
  description: "Put this message aside and bring it back after the next one.",
  scope: "builtin",
  source: "monocode",
};

export function consumeStashCommand(text: string): { text: string; matched: boolean } {
  // Consume one separator so indented text keeps its first line intact.
  const match = text.match(/^\s*\/stash(?:\r\n|\s|$)/i);
  if (!match) return { text, matched: false };
  const rest = text.slice(match[0].length);
  return { text: rest.trim() ? rest : "", matched: true };
}
