import { vi } from "vitest";
import type { Session } from "../../model/session";
import { claimChats, setChatOwnerBackend, type ChatOwnerBackend } from "../chatOwnership";

/** Claim only the named chats for another window. A bare id has no copy yet. */
export async function watchChats(...chats: (Session | string)[]) {
  const copies = new Map(chats.map((chat) =>
    typeof chat === "string" ? [chat, undefined] : [chat.id, chat],
  ));
  const action = vi.fn<ChatOwnerBackend["action"]>(async () => true);
  setChatOwnerBackend({
    claim: async (ids) => ids.map((chatId) => ({
      chatId, owner: copies.has(chatId) ? "other" : "here",
      mine: !copies.has(chatId), state: copies.get(chatId),
    })),
    release: async () => undefined,
    publish: async () => 1,
    action,
    take: async () => [],
    reply: async () => undefined,
    watched: async () => ({}),
    listen: async () => () => undefined,
  });
  await claimChats([...copies.keys()]);
  return action;
}
