import { invoke } from "@tauri-apps/api/core";
import type { ChatStateBackend } from "./chatStateStore";

type DraftRow = { text: string; attachmentsJson: string };

type AllRows = {
  runtimes: Record<string, string>;
  drafts: Record<string, DraftRow>;
};

type OneRow = {
  runtime?: string | null;
  draft?: DraftRow | null;
};

export const tauriChatStateBackend: ChatStateBackend = {
  loadAll: () => invoke<AllRows>("chat_state_all"),
  loadOne: async (key) => {
    const row = await invoke<OneRow>("chat_state_get", { key });
    return {
      ...(row.runtime != null ? { runtime: row.runtime } : {}),
      ...(row.draft != null ? { draft: row.draft } : {}),
    };
  },
  setRuntime: (sessionId, stateJson) =>
    invoke("chat_runtime_set", { sessionId, stateJson }),
  removeRuntime: (sessionId) =>
    invoke("chat_runtime_remove", { sessionId }),
  setDraft: (key, text, attachmentsJson) =>
    invoke("chat_draft_set", { key, text, attachmentsJson }),
  removeDraft: (key) => invoke("chat_draft_remove", { key }),
  storeAttachment: (key, name, data) =>
    invoke<string>("chat_attachment_store", { key, name, data }),
};