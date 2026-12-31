import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import {
  claimChats,
  setChatOwnerBackend,
  type ChatOwnerBackend,
  type ChatOwnerClaim,
  type ChatOwnerRequest,
} from "./chatOwnership";

let installed = false;

function tauriBackend(): ChatOwnerBackend {
  // Events are sent to one window, but an app-wide `listen` hears every
  // window's: listening on this window keeps the others' out.
  const current = getCurrentWebviewWindow();
  return {
    claim: (ids) => invoke<ChatOwnerClaim[]>("chat_owner_claim", { ids }),
    release: (ids) => invoke("chat_owner_release", { ids }),
    publish: (chatId, state) => invoke<number>("chat_owner_publish", { chatId, state }),
    action: (chatId, action) => invoke("chat_owner_action", { chatId, action }),
    take: () => invoke<ChatOwnerRequest[]>("chat_owner_take"),
    reply: (id, result, error) =>
      invoke("chat_owner_reply", {
        id,
        result: error === undefined ? (result ?? null) : null,
        error: error ?? null,
      }),
    watched: () => invoke<Record<string, number>>("chat_owner_watched"),
    listen: (event, handler) => current.listen(event, (wrapped) => handler(wrapped.payload)),
  };
}

/** Connects this window to the app's list of who runs each chat. Outside the
 * app (tests, a browser) there is no list, and every chat is this window's. */
export function installChatOwnership(): void {
  if (installed || !isTauri()) return;
  installed = true;
  setChatOwnerBackend(tauriBackend());
}

/** Asks for these chats before the window does anything with them. Answers
 * the ones another window already runs. */
export function claimOpenChats(ids: string[]): Promise<Set<string>> {
  installChatOwnership();
  return claimChats(ids);
}
