import { vi } from "vitest";
import type { Session } from "../../model/session";
import { claimChats, setChatOwnerBackend, type ChatOwnerBackend } from "../chatOwnership";

/** Give another window this chat, optionally before its first copy arrives. */
export async function watchChat(id: string, state?: Session) {
  const action = vi.fn<ChatOwnerBackend["action"]>(async () => true);
  let view!: (payload: unknown) => void;
  setChatOwnerBackend({
    claim: async (ids) => ids.map((chatId) => ({ chatId, owner: "other", mine: false, state })),
    release: async () => undefined,
    publish: async () => 1,
    action,
    take: async () => [],
    reply: async () => undefined,
    watched: async () => ({}),
    listen: async (event, listener) => {
      if (event === "chat_owner_view") {
        view = listener;
      }
      return () => undefined;
    },
  });
  await claimChats([id]);
  return Object.assign(action, {
    publish: (session: Session) => view({ chatId: id, state: session }),
  });
}
