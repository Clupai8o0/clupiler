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
   * either could not be read. */
  read(chatId: string): Promise<Session | null | undefined>;
  /** Whether the chat is no longer saved at all: its owner deleted it. A
   * read that failed is not that. */
  gone?(chatId: string): Promise<boolean>;
  /** The chat was deleted: take it out of this window. */
  close?(chatId: string): void | Promise<void>;
  /** Put the chat in as one this window runs. `saved` is false when the read
   * found nothing and `session` is the last copy the old owner sent. */
  place(chatId: string, session: Session, saved: boolean): void;
  wait?(ms: number): Promise<void>;
};

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/**
 * Take over a chat whose owner let it go. Until the fresh copy is in, the
 * chat still counts as another window's here, so nothing in this window acts
 * on the old shell: a queue is not sent twice, and nothing stale is saved.
 * The chat becomes this window's in the same step that puts the copy in.
 */
export async function adoptChat(chatId: string, host: AdoptionHost): Promise<void> {
  const wait = host.wait ?? sleep;
  // However long the open takes: the copy it puts in was read as another
  // window's chat, so the chat is not this window's until it is read again.
  let waited = 0;
  while (adoptsChat(chatId) && !host.isOpen(chatId) && host.isOpening(chatId)) {
    const step = waited < ADOPT_OPEN_WAIT_MS ? OPEN_POLL_MS : OPEN_SLOW_POLL_MS;
    await wait(step);
    waited += step;
  }
  // Closed here meanwhile: letting it go ends the takeover.
  if (!adoptsChat(chatId) || !host.isOpen(chatId)) return;
  let loaded: Session | null | undefined;
  for (let attempt = 0; attempt < ADOPT_READ_TRIES && !loaded; attempt++) {
    if (attempt) await wait(ADOPT_READ_RETRY_MS);
    let failed = false;
    loaded = await host.read(chatId).catch(() => {
      failed = true;
      return null;
    });
    // Closed here while it was read: it is no longer this window's to place.
    if (!adoptsChat(chatId) || !host.isOpen(chatId)) return;
    if (!loaded && !failed && (await host.gone?.(chatId).catch(() => false))) {
      if (!adoptsChat(chatId) || !host.isOpen(chatId)) return;
      // Its owner deleted it. Placing the copy here would save it back.
      await host.close?.(chatId);
      return;
    }
  }
  if (loaded) {
    host.place(chatId, loaded, true);
  } else {
    // Nothing saved could be read. The last copy the old owner sent is newer
    // than the shell kept here, so the chat goes on from that. Its agent went
    // with the old window; its queue, its limit and the rest still hold, and
    // this copy may be saved over the row that could not be read.
    const last = viewedChatState(chatId) as Session | undefined;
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
}
