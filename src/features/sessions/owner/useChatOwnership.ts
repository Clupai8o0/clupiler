import { useEffect, useRef } from "react";
import type { Session } from "../model/session";
import type { SessionStateStore } from "../model/sessionStateStore";
import { floatingMonoSession } from "../../monos/model/floatingMono";
import {
  adoptsChat,
  publishChat,
  setChatOwnerHost,
  subscribeAdopted,
  subscribeChatOwnership,
  subscribeHeldChats,
  syncOpenChats,
  viewsChat,
  watchesChat,
} from "./chatOwnership";
import { installChatOwnership } from "./chatOwnershipTauri";
import { isRelayedAction, runRelayedAction, viewerShell } from "./viewedChat";

/** What must not wait behind a slower action on the same chat. */
const URGENT = new Set(["onStop", "onStopJob", "onApproval", "onQuestionReply"]);

/** The closing owner's last save may still be landing when its chat is handed
 * to this window, so the saved chat is read a moment later. */
export const ADOPT_READ_DELAY_MS = 250;

/** How long a chat's last save is waited for before it is let go anyway.
 * Long enough for large pictures to be stored: a save that lands after the
 * chat is let go is refused once another window has opened it. */
export const RELEASE_SAVE_WAIT_MS = 60_000;

/** How long before a takeover that failed is tried again. */
export const ADOPT_RETRY_MS = 2000;

export type ChatOwnershipHost = {
  /** The handlers this window's own panes use, by name. */
  handlers: Partial<Record<string, unknown>>;
  /** Change this window's open chats. */
  update(change: (sessions: Session[]) => Session[]): void;
  /** Take over a chat whose owner let it go: read it again and run it here.
   * It calls `finishAdoption` in the step that puts the fresh copy in. Until
   * then the chat stays another window's here, so one that throws is tried
   * again: the old copy is never run. */
  adopt(chatId: string): void | Promise<void>;
  /** Chats this window holds without having them open: one being opened, or
   * one whose agent still works after its tab was closed here. They stay this
   * window's, so no other window starts the same agent beside it. */
  running?(): Iterable<string>;
  /** Tells when that list changes. */
  watchRunning?(listener: () => void): () => void;
  /** This window no longer holds the chat: it is closed here and nothing of
   * it works here. Another window may run it next, so what this window still
   * has of it in memory is out of date from now on. The chat is let go once
   * this settles: return the chat's last save, so the next window to run it
   * reads that and this window's late save is not refused. */
  released?(chatId: string): void | Promise<void>;
  /** The chat is let go now, saved or not: nothing more may be written for
   * it from this window. */
  letGo?(chatId: string): void;
  /** Another window shows a chat this window holds without having it loaded
   * (its tab is closed, its agent still works): load it, so that window sees
   * it and its buttons can be done here. */
  load?(chatId: string): void | Promise<unknown>;
  /** This window is writing its last save before it goes. */
  closing?(): boolean;
};

export const CLOSING = "That window is closing.";

/**
 * Keeps this window's part in "one window runs each chat": it claims the
 * chats it has open, answers what other windows ask for the ones it runs,
 * sends them those chats as they change, and holds only a shell of the ones
 * another window runs.
 */
export function useChatOwnership(
  sessions: Session[],
  store: Pick<SessionStateStore, "session" | "snapshot" | "observe">,
  host: ChatOwnershipHost,
): void {
  const current = useRef({ store, host });
  current.current = { store, host };

  useEffect(() => {
    installChatOwnership();
    const held = (chatId: string) =>
      !viewsChat(chatId) && !!current.current.store.session(chatId);
    const loads = new Map<string, Promise<unknown>>();
    const load = (chatId: string): Promise<unknown> => {
      const running = loads.get(chatId);
      if (running) return running;
      const loading = Promise.resolve()
        .then(() => current.current.host.load?.(chatId))
        .catch(console.error)
        .finally(() => loads.delete(chatId));
      loads.set(chatId, loading);
      return loading;
    };
    setChatOwnerHost({
      deliver: async (chatId, action) => {
        // Its last save has started: what is done now would not be in it.
        if (current.current.host.closing?.()) throw new Error(CLOSING);
        if (!viewsChat(chatId) && !current.current.store.session(chatId)) await load(chatId);
        return runRelayedAction(chatId, action, held(chatId), current.current.host.handlers, current.current.store.session(chatId));
      },
      state: (chatId) => {
        if (viewsChat(chatId)) return undefined;
        // The store has streamed text before React has rendered it.
        const session = current.current.store.session(chatId);
        if (!session) void load(chatId);
        return session ? floatingMonoSession(session) : undefined;
      },
      urgent: (action) => isRelayedAction(action) && URGENT.has(action.name),
    });
    // A chat turns out to be another window's after it was opened here: keep
    // only its shell, so nothing in this window acts on it.
    const shelve = () => {
      current.current.host.update((open) => {
        let changed = false;
        const next = open.map((session) => {
          if (!viewsChat(session.id)) return session;
          const shell = viewerShell(session);
          changed ||= shell !== session;
          return shell;
        });
        return changed ? next : open;
      });
    };
    const stopOwnership = subscribeChatOwnership(shelve);
    const timers = new Set<ReturnType<typeof setTimeout>>();
    let stopped = false;
    const adoptSoon = (chatId: string, delayMs: number) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!adoptsChat(chatId)) return;
        // The chat becomes this window's only in the step that puts its
        // fresh copy in. One that could not be read stays another window's
        // here and is tried again: the old copy must never be run.
        void Promise.resolve()
          .then(() => current.current.host.adopt(chatId))
          .catch((error: unknown) => {
            console.error(error);
            if (!stopped && adoptsChat(chatId)) adoptSoon(chatId, ADOPT_RETRY_MS);
          });
      }, delayMs);
      timers.add(timer);
    };
    const stopAdopted = subscribeAdopted((chatId) => adoptSoon(chatId, ADOPT_READ_DELAY_MS));
    return () => {
      stopped = true;
      stopOwnership();
      stopAdopted();
      for (const timer of timers) clearTimeout(timer);
      setChatOwnerHost(null);
    };
  }, []);

  const openKey = sessions.map((session) => session.id).join("\n");
  const held = useRef(new Set<string>());
  // Chats closed here whose last save is still landing: still this window's.
  const leaving = useRef(new Map<string, object>());
  const latestSync = useRef(() => {});
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const letGo = (id: string) => {
      try {
        current.current.host.letGo?.(id);
      } catch (error) {
        console.error(error);
      }
    };
    const sync = () => {
      const ids = new Set(openKey ? openKey.split("\n") : []);
      for (const id of current.current.host.running?.() ?? []) ids.add(id);
      // Opened again while its save was landing: held again, and a later
      // close saves it anew.
      for (const id of ids) leaving.current.delete(id);
      const gone = [...held.current].filter((id) => !ids.has(id));
      // Set first: letting a chat go can change the list and come back here.
      held.current = ids;
      for (const id of gone) {
        if (leaving.current.has(id)) continue;
        // Kept before the save is asked for: asking can change the list of
        // held chats and come back here, and the chat must not go then.
        const ticket = {};
        leaving.current.set(id, ticket);
        let saved: void | Promise<void> = undefined;
        try {
          saved = current.current.host.released?.(id);
        } catch (error) {
          console.error(error);
        }
        if (!saved) {
          if (leaving.current.get(id) === ticket) {
            leaving.current.delete(id);
            letGo(id);
          }
          continue;
        }
        void Promise.race([
          Promise.resolve(saved).catch(console.error),
          new Promise<void>((done) => setTimeout(done, RELEASE_SAVE_WAIT_MS)),
        ]).then(() => {
          if (leaving.current.get(id) !== ticket) return;
          leaving.current.delete(id);
          letGo(id);
          if (mounted.current) latestSync.current();
        });
      }
      syncOpenChats([...ids, ...leaving.current.keys()]);
    };
    latestSync.current = sync;
    sync();
    // Always the newest: one made for an older list of open chats would
    // take a chat that has since been closed for held.
    const newest = () => latestSync.current();
    const stopRunning = current.current.host.watchRunning?.(newest);
    const stopHeld = subscribeHeldChats(newest);
    return () => {
      stopRunning?.();
      stopHeld();
    };
  }, [openKey]);

  // Streamed text changes a chat without a React render of the chat list, so
  // the store is watched directly: a watching window sees the reply arrive.
  useEffect(() => {
    let last = new Map<string, Session>();
    return store.observe(() => {
      const next = new Map<string, Session>();
      for (const session of store.snapshot()) {
        next.set(session.id, session);
        if (last.get(session.id) !== session && watchesChat(session.id)) {
          publishChat(session.id);
        }
      }
      last = next;
    });
  }, [store]);
}
