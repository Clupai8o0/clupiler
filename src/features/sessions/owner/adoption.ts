import type { Session } from "../model/session";
import { adoptsChat, finishAdoption, viewedChatState } from "./chatOwnership";

/** The closing owner's last save can still be landing, or the read can fail. */
export const ADOPT_READ_TRIES = 3;
export const ADOPT_READ_RETRY_MS = 300;
/** A chat still being opened here is waited for, looked at this often, and
 * less often once the open has taken this long. */
export const ADOPT_OPEN_WAIT_MS = 2000;
const OPEN_POLL_MS = 50;
const OPEN_SLOW_POLL_MS = 250;

export type AdoptionHost = {
  /** The chat has a place among this window's open chats. */
  isOpen(chatId: string): boolean;
  /** The chat is on its way there. */
  isOpening(chatId: string): boolean;
  /** Read the saved chat again, with what is saved beside it. It throws when
   * either could not be read, and answers nothing only for a chat that is
   * not saved at all. */
  read(chatId: string): Promise<Session | null | undefined>;
  /** Whether the chat is no longer saved at all: its owner deleted it. A
   * read that failed is not that. */
  gone?(chatId: string): Promise<boolean>;
  /** The chat was deleted: take it out of this window. */
  close?(chatId: string): void | Promise<void>;
  /** This window's own copy of a chat that was never saved: there is nothing
   * in it yet, so nothing in it can be old. */
  blank?(chatId: string): Session | undefined;
  /** Put the chat in as one this window runs. `saved` is false when the read
   * found nothing and `session` is the last copy the old owner sent. */
  place(chatId: string, session: Session, saved: boolean): void;
  wait?(ms: number): Promise<void>;
};

/**
 * Whether a chat another window ran had anything in it to save, going by the
 * last copy that window sent, or else by the copy kept here. A chat with
 * nothing sent yet is never saved, so finding no saved chat does not mean
 * its owner deleted it.
 */
export function chatWasSaved(
  chatId: string,
  open: Session | undefined,
  saves: (session: Session) => boolean,
): boolean {
  const sent = viewedChatState(chatId) as Session | undefined;
  const last = sent?.id === chatId ? sent : open;
  return !!last && saves(last);
}

/**
 * Whether a chat that has no saved record is kept all the same: nothing in
 * it was ever sent, going by the last copy its owner sent or else the copy
 * kept here, and something is typed into it in this window. With no record
 * left, a chat whose only block, a saved draft, was removed looks the same
 * as one that was deleted, and closing it would drop what is typed.
 */
export function unsentChatTypedIn(
  chatId: string,
  open: Session | undefined,
  typed: boolean,
): boolean {
  if (!typed) return false;
  const sent = viewedChatState(chatId) as Session | undefined;
  const last = sent?.id === chatId ? sent : open;
  // A notice the app put in (a command it could not run) is not a message.
  return !!last && !last.blocks.some((block) => block.role === "user" && !block.draft);
}

/**
 * Whether a chat another window ran since this one last had it must stay
 * closed here for now: what that window saved beside it (its queue and its
 * typed text) was not read. This holds with no saved chat too. A chat with
 * nothing sent yet is never saved, yet its typed text is, and opening it on
 * a guess would hand that text to a new conversation, or drop it.
 */
export function movedChatUnread(moved: boolean, state: { ok: boolean } | undefined): boolean {
  return moved && !state?.ok;
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/** The newest takeover of each chat: an older one that is still waiting
 * stops, so it cannot read or place anything over the newer one. */
const runs = new Map<string, object>();

/**
 * Take over a chat whose owner let it go. Until the fresh copy is in, the
 * chat still counts as another window's here, so nothing in this window acts
 * on the old shell: a queue is not sent twice, and nothing stale is saved.
 * The chat becomes this window's in the same step that puts the copy in.
 */
export async function adoptChat(chatId: string, host: AdoptionHost): Promise<void> {
  const wait = host.wait ?? sleep;
  const run = {};
  runs.set(chatId, run);
  // Closed here meanwhile, or closed and shown again so that a newer
  // takeover runs: this one ends, and reads and places nothing more.
  const mine = () => runs.get(chatId) === run && adoptsChat(chatId);
  try {
    // However long the open takes: the copy it puts in was read as another
    // window's chat, so the chat is not this window's until it is read again.
    let waited = 0;
    while (mine() && !host.isOpen(chatId) && host.isOpening(chatId)) {
      const step = waited < ADOPT_OPEN_WAIT_MS ? OPEN_POLL_MS : OPEN_SLOW_POLL_MS;
      await wait(step);
      waited += step;
    }
    if (!mine() || !host.isOpen(chatId)) return;
    let loaded: Session | null | undefined;
    let failed = false;
    for (let attempt = 0; attempt < ADOPT_READ_TRIES && !loaded; attempt++) {
      if (attempt) {
        await wait(ADOPT_READ_RETRY_MS);
        // The read drops what this window holds of the chat, so it is not
        // made for a chat that is no longer being taken over.
        if (!mine() || !host.isOpen(chatId)) return;
      }
      failed = false;
      loaded = await host.read(chatId).catch(() => {
        failed = true;
        return null;
      });
      // Closed here while it was read: it is no longer this window's to place.
      if (!mine() || !host.isOpen(chatId)) return;
      if (!loaded && !failed && (await host.gone?.(chatId).catch(() => false))) {
        if (!mine() || !host.isOpen(chatId)) return;
        // Its owner deleted it. Placing the copy here would save it back.
        await host.close?.(chatId);
        return;
      }
    }
    if (loaded) {
      host.place(chatId, loaded, true);
    } else if (failed) {
      // What is saved is there and could not be read. The last copy the old
      // owner sent may show a queue that window has sent since, so the chat
      // is not run from it: the takeover is tried again.
      throw new Error("The chat could not be read after its window let it go.");
    } else {
      // The chat was never saved (one with nothing in it yet). The last copy
      // the old owner sent is all there is, so the chat goes on from that.
      const sent = viewedChatState(chatId) as Session | undefined;
      const last = sent?.id === chatId ? sent : host.blank?.(chatId);
      if (last?.id !== chatId) {
        // Nothing to go on from: the shell kept here must not be run.
        throw new Error("The chat could not be read after its window let it go.");
      }
      host.place(
        chatId,
        { ...last, busy: false, jobs: undefined, pendingQuestion: undefined },
        false,
      );
    }
    finishAdoption(chatId);
  } finally {
    if (runs.get(chatId) === run) runs.delete(chatId);
  }
}
