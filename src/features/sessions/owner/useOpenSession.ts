import { useCallback, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import { message } from "@tauri-apps/plugin-dialog";
import { updateSessionState } from "../../../app/model/sessionState";
import { bindHarnessSession, isLiveHarness } from "../../../integrations/harness";
import { restoreTidyFolder } from "../../tidy/model/folderCleanup";
import { dropUnsavedChatState, refreshSavedChatState } from "../data/chatStateStore";
import type { WindowModelRuns } from "../data/sessionCache";
import { applySessionRepair, persistFingerprint, repairSession } from "../data/sessionStore";
import { sessionWorkCwd, type Session } from "../model/session";
import { chatRuntime } from "../runtime/chatTurns";
import { movedChatUnread } from "./adoption";
import { heldChatsChanged, keepMovedChat, takeMovedChat, viewsChat } from "./chatOwnership";
import { claimOpenChats } from "./chatOwnershipTauri";
import { ownersCopy, viewerShell } from "./viewedChat";

type UseOpenSessionArgs = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  openingSessionIds: RefObject<Set<string>>;
  invalidateLoadedSession: (sessionId: string) => void;
  loadStoredSession: (sessionId: string) => Promise<Session | null>;
  removingSessionIds: RefObject<Set<string>>;
  refreshHistory: (cwd: string) => Promise<void>;
  sidebarCwd: string;
  loadedSessionCache: RefObject<Map<string, Session>>;
  windowRuns: WindowModelRuns;
  lastPersisted: RefObject<Map<string, string>>;
  late: () => {
    ensureOpenSessionRef: RefObject<(sessionId: string) => Promise<Session | null>>;
  };
};

export function useOpenSession(args: UseOpenSessionArgs) {
  const {
    sessionsRef,
    setSessions,
    openingSessionIds,
    invalidateLoadedSession,
    loadStoredSession,
    removingSessionIds,
    refreshHistory,
    sidebarCwd,
    loadedSessionCache,
    windowRuns,
    lastPersisted,
    late,
  } = args;

  // Chats not opened because what another window saved could not be read.
  const unreadOpens = useRef(new Set<string>());
  // A Mono whose conversation is there and could not be read is not given a
  // new one in its place: the open fails, and can be tried again.
  const openMonoChat = useCallback(async (id: string) => {
    const open = await late().ensureOpenSessionRef.current(id);
    if (!open && unreadOpens.current.has(id)) {
      throw new Error("This chat was last run in another window and could not be read here.");
    }
    return open;
  }, []);
  const ensureOpenSession = useCallback(
    async (sessionId: string): Promise<Session | null> => {
      const open = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      if (open) return open;

      // Counted as this window's from here, so nothing lets the chat go
      // between asking for it and its place among the open chats.
      openingSessionIds.current.add(sessionId);
      // Another window may already run this chat. This one then only shows
      // it: the folder, the agent and what is saved stay that window's.
      const viewed = (
        await claimOpenChats([sessionId]).catch(() => new Set<string>())
      ).has(sessionId);
      // Dropping what is in memory also drops the mark set above; the chat
      // is still being opened here, so the mark goes back in the same step.
      const forgetLoaded = (id: string) => {
        invalidateLoadedSession(id);
        openingSessionIds.current.add(id);
      };
      // Another window ran the chat since this one last had it: the copy
      // kept here on closing it, or read on a hover, is older than what that
      // window saved.
      const moved = !viewed && takeMovedChat(sessionId);
      if (moved) {
        forgetLoaded(sessionId);
        // The same goes for its queue and typed text as held here.
        dropUnsavedChatState(sessionId);
      }
      if (!viewed) {
        try {
          await restoreTidyFolder(sessionId, forgetLoaded);
        } catch (error) {
          // Keep the saved transcript accessible with the working copy picker.
          forgetLoaded(sessionId);
          void message(`Could not restore this chat’s folder.\n\n${String(error)}`, { kind: "error" });
        }
      }
      // Another window may have sent this chat's queue or changed its typed
      // text since this one started, so both are read again beside the chat.
      const [loaded, state] = await Promise.all([
        loadStoredSession(sessionId),
        viewed ? undefined : refreshSavedChatState(sessionId),
      ]);
      // Without what the other window saved, its queue could be sent again
      // from an old copy: the chat is not opened on a guess. Nor is a chat
      // with nothing sent yet taken for a missing one, and made anew.
      const unread = movedChatUnread(moved, state);
      // A chat with nothing sent yet is not saved (a fresh Mono, say): the
      // window that runs it has the only copy, and sends it here.
      const source = loaded ?? (viewed ? await ownersCopy(sessionId) : undefined);
      unreadOpens.current.delete(sessionId);
      // Shown by another window and not read here: that is not a chat that
      // does not exist, and whoever asked must not make a new one for it.
      if (!source && viewed && viewsChat(sessionId)) unreadOpens.current.add(sessionId);
      if (unread) {
        unreadOpens.current.add(sessionId);
        // Letting the chat go forgets that it moved: the next try to open it
        // must read what was saved again all the same.
        keepMovedChat(sessionId);
        void message(
          "Could not read what another window saved for this chat. Open it again in a moment.",
          { title: "Clupiler", kind: "error" },
        );
      }
      if (!source || unread || removingSessionIds.current.has(sessionId)) {
        openingSessionIds.current.delete(sessionId);
        // Not opened after all: the chat is free for another window.
        heldChatsChanged();
        void refreshHistory(sidebarCwd);
        return null;
      }
      loadedSessionCache.current.delete(sessionId);
      const appeared = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      if (appeared) return appeared;
      // An existing runtime keeps its watcher while the pane is detached.
      const jobs = chatRuntime(sessionId, source)?.snapshot().jobs;
      const restored = viewed
        ? viewerShell(source)
        : windowRuns.restore(
            jobs?.length ? { ...source, jobs: [...jobs] } : source,
          );
      if (
        !viewed &&
        !restored.worktreeRemoved &&
        restored.providerSessionId &&
        isLiveHarness(restored.harness)
      ) {
        bindHarnessSession(
          restored.harness,
          restored.id,
          restored.providerSessionId,
          sessionWorkCwd(restored),
          restored.providerAccountId,
          restored.blocks,
        );
      }
      lastPersisted.current.set(restored.id, persistFingerprint(restored));
      if (!sessionsRef.current.some((session) => session.id === restored.id)) {
        const next = [...sessionsRef.current, restored];
        sessionsRef.current = next;
        setSessions(next);
        // Provider log reads (old shell labels, subagent trails, interjections)
        // must not sit between the hotkey and the saved conversation. Apply
        // them later only if this transcript has not advanced in the meantime.
        if (viewed) return restored;
        void repairSession(restored, { persist: false })
          .then((repaired) => {
            if (repaired.blocks === restored.blocks) return;
            updateSessionState(sessionsRef, setSessions, (current) => {
              let changed = false;
              const next = current.map((session) => {
                if (session.id !== restored.id) return session;
                const repairedSession = applySessionRepair(
                  session,
                  restored,
                  repaired,
                );
                changed ||= repairedSession !== session;
                return repairedSession;
              });
              return changed ? next : current;
            });
          })
          .catch(() => undefined);
      }
      return restored;
    },
    [invalidateLoadedSession, loadStoredSession, refreshHistory, sidebarCwd, windowRuns],
  );

  return { unreadOpens, openMonoChat, ensureOpenSession };
}
