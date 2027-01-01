import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import {
  claimChats,
  setChatOwnerBackend,
  viewsChat,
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
    claim: (ids, fresh) =>
      invoke<ChatOwnerClaim[]>("chat_owner_claim", { ids, fresh: fresh ?? false }),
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
 * the ones another window already runs. `fresh` is for a page that has just
 * loaded: whatever it held before the load and does not ask for now is let go. */
export async function claimOpenChats(ids: string[], fresh = false): Promise<Set<string>> {
  // Async so a failure to connect is the caller's to catch, like a failed claim.
  installChatOwnership();
  return claimChats(ids, fresh);
}

/** Whether another window runs this chat, open here or not. Its saved row,
 * its folder and its agent are that window's to change. */
export async function runsInAnotherWindow(chatId: string): Promise<boolean> {
  if (viewsChat(chatId)) return true;
  if (!isTauri()) return false;
  return invoke<boolean>("chat_owner_elsewhere", { chatId }).catch(() => false);
}

/** Whether another window runs any of these chats. The ids are only read
 * when some other window runs anything at all. */
export async function anyRunsInAnotherWindow(
  ids: () => Promise<string[]>,
): Promise<boolean> {
  if (!isTauri()) return false;
  const elsewhere = await invoke<string[]>("chat_owner_all_elsewhere").catch(() => []);
  if (elsewhere.length === 0) return false;
  const theirs = new Set(elsewhere);
  return (await ids().catch(() => [])).some((id) => theirs.has(id));
}

export const RUNS_IN_ANOTHER_WINDOW =
  "Another window runs this chat. Do this there, or close the chat there first.";
