import { closeStateOfBlocks, type CloseState } from "./closeState";
import type { Block } from "../../sessions/model/session";

/**
 * Which idle chats can leave the list in one click. The close line is read
 * only through closeState, so a handover or a "not safe" line never counts.
 */

export type SettledChat = {
  id: string;
  pinned?: boolean;
  archived?: boolean;
  snoozed?: boolean;
  /** Still snoozed while this is later than `now`. */
  snoozedUntil?: number;
  working?: boolean;
  queued?: boolean;
  needsYou?: boolean;
  lastReply?: string;
  blocks?: readonly Pick<Block, "role" | "text">[];
  /** Used only when the caller has no reply text to read. */
  close?: CloseState | null;
};

export function settledChats<T extends SettledChat>(
  chats: readonly T[],
  now = Date.now(),
): T[] {
  return chats.filter((chat) => {
    if (chat.working || chat.queued || chat.needsYou || chat.pinned || chat.archived || chat.snoozed) {
      return false;
    }
    if (chat.snoozedUntil !== undefined && chat.snoozedUntil > now) {
      return false;
    }
    return closeOf(chat)?.kind === "safe";
  });
}

function closeOf(chat: SettledChat): CloseState | null {
  if (chat.blocks) {
    return closeStateOfBlocks(chat.blocks);
  }
  if (chat.lastReply !== undefined) {
    return closeStateOfBlocks([{ role: "assistant", text: chat.lastReply }]);
  }
  if (chat.close !== undefined) {
    return chat.close;
  }
  return null;
}

// Filled from the live session list while it renders. No listeners: a render
// must not publish a state update.
let queuedIds = new Set<string>();
let snoozedIds = new Set<string>();

export function publishQueuedChats(ids: readonly string[]) {
  queuedIds = new Set(ids);
}

export function queuedNow(id: string): boolean {
  return queuedIds.has(id);
}

/** For the snooze piece. Unused until that piece publishes. */
export function publishSnoozed(ids: readonly string[]) {
  snoozedIds = new Set(ids);
}

export function snoozedNow(id: string): boolean {
  return snoozedIds.has(id);
}
