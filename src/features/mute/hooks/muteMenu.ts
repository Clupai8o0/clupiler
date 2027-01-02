import { message } from "@tauri-apps/plugin-dialog";
import { remoteRequest } from "../../connections/model/connections";
import { isMuted, setMuted } from "../model/mute";

type Target = {
  machine?: { id: string };
  hostProject?: { projectId: string };
};

/** The Mute entry of a chat's menu. `remoteTarget` names where a chat kept by
 * an engine or another machine is changed; nothing for a chat kept here. */
export function muteMenu(
  sessionIds: readonly string[],
  remoteTarget: (sessionId: string) => Target | undefined,
  refresh: () => void,
) {
  const muted = sessionIds.length > 0 && sessionIds.every(isMuted);
  const writer = (id: string) => {
    const target = remoteTarget(id);
    if (!target) return undefined;
    return async (sessionId: string, value: boolean) => {
      if (!target.machine || !target.hostProject) throw new Error("Machine not connected");
      await remoteRequest(target.machine.id, "sessions.update", {
        projectId: target.hostProject.projectId,
        sessionId,
        muted: value,
      });
      refresh();
    };
  };
  return {
    item: { kind: "item" as const, id: "mute", label: muted ? "Unmute" : "Mute" },
    pick: () => {
      for (const id of sessionIds) {
        void setMuted(id, !muted, writer(id)).catch(() =>
          message(muted ? "Could not unmute this chat." : "Could not mute this chat.", { kind: "error" }),
        );
      }
    },
  };
}
