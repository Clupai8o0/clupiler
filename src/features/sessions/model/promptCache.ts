import type { Block, HarnessId, Session, TurnMetrics } from "./session";

const MINUTE = 60_000;

export type CacheChat = {
  harness: HarnessId;
  blocks: readonly Block[];
  busy?: boolean;
  lastTurnBlockId?: string;
  monoTranscript?: Session["monoTranscript"];
};

export function cacheWindow(
  harness: HarnessId,
  metrics?: TurnMetrics,
): { ms: number; exact: boolean } | null
{
  if (harness === "claude" && (metrics?.cacheWrite1hTokens ?? 0) > 0) {
    return { ms: 60 * MINUTE, exact: true };
  }
  if ((metrics?.cacheReadTokens ?? 0) <= 0 && (metrics?.cacheWriteTokens ?? 0) <= 0) {
    return null;
  }
  if (harness !== "claude" && harness !== "codex") {
    return null;
  }
  return { ms: 5 * MINUTE, exact: harness === "claude" };
}

export function latestFinishedTurn({ blocks, lastTurnBlockId, monoTranscript }: CacheChat)
{
  let latest: Block | undefined;
  let end = -Infinity;
  let missing = !!lastTurnBlockId;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block.id === lastTurnBlockId) {
      missing = false;
    }
    const { role, draft, startedAt, durationMs } = block;
    if (role !== "user" || draft || startedAt == null || durationMs == null) {
      continue;
    }
    if (block.id === lastTurnBlockId) {
      return block;
    }
    // Older chats lack a turn ID. A queued Mono bubble can have run later.
    if (!latest || (block.sentAt != null && startedAt + durationMs > end)) {
      latest = block;
      end = startedAt + durationMs;
    }
  }
  if (missing && monoTranscript?.before != null) {
    const turn = monoTranscript.cacheTurn;
    return turn?.id === lastTurnBlockId ? turn : undefined;
  }
  return latest;
}

export function cacheLeft(
  chat: CacheChat,
  now: number,
): { leftMs: number; exact: boolean } | null
{
  if (chat.busy) {
    return null;
  }
  const turn = latestFinishedTurn(chat);
  if (turn?.startedAt == null || turn.durationMs == null) {
    return null;
  }
  if (turn.turnModel && turn.turnModel.harness !== chat.harness) {
    return null;
  }
  const window = cacheWindow(chat.harness, turn.turnMetrics);
  if (!window) {
    return null;
  }
  const elapsed = Math.max(0, now - (turn.startedAt + turn.durationMs));
  return { leftMs: Math.max(0, window.ms - elapsed), exact: window.exact };
}
