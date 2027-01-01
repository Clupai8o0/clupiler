import { isOperatorUserTurn, operatorUserPrompt } from "./operatorCommand";
import type { Block } from "./session";

export function earlierPrompts(blocks: readonly Block[]): string[] {
  const prompts: string[] = [];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block.role !== "user" || block.internal || block.draft) continue;
    // Textareas normalize line endings, including prompts sent by a remote.
    const raw = isOperatorUserTurn(block) ? operatorUserPrompt(block) : block.text;
    const text = raw.replace(/\r\n?/g, "\n");
    if (text.trim() && text !== prompts[prompts.length - 1]) prompts.push(text);
  }
  return prompts;
}

export function recallStep(
  prompts: readonly string[],
  at: number | null,
  direction: "older" | "newer",
): number | null {
  if (!prompts.length) return null;
  if (direction === "newer") return at === null || at === 0 ? null : at - 1;
  return Math.min((at ?? -1) + 1, prompts.length - 1);
}
