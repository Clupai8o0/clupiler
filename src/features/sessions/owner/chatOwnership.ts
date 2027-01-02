export const CHAT_PUBLISH_DELAY_MS = 100;

export type ChatOwnerClaim = {
  chatId: string;
  owner: string;
  mine: boolean;
  state?: unknown;
  /** Another window ran the chat since this one last did. */
  moved?: boolean;
};
export type ChatOwnerRequest = { id: number; chatId: string; action: unknown; from: string };
export type ChatOwnerEvent =
  | "chat_owner_changed"
  | "chat_owner_viewers"
  | "chat_owner_view"
  | "chat_owner_request";

/** How long to wait before asking again for a chat whose claim failed. */
export const CHAT_CLAIM_RETRY_MS = 300;
/** Past the first tries the owner list is asked less often. */
export const CHAT_CLAIM_SLOW_RETRY_MS = 2000;
const CLAIM_TRIES = 3;

export type ChatOwnerBackend = {
  /** `fresh` is the first claim of a page: what its window held before a
   * reload and does not claim now is let go. */
  claim(ids: string[], fresh?: boolean): Promise<ChatOwnerClaim[]>;
  release(ids: string[]): Promise<void>;
  publish(chatId: string, state: unknown): Promise<number>;
  action(chatId: string, action: unknown): Promise<unknown>;
  take(): Promise<ChatOwnerRequest[]>;
  reply(id: number, result: unknown, error: string | undefined): Promise<void>;
  watched(): Promise<Record<string, number>>;
  listen(event: ChatOwnerEvent, handler: (payload: unknown) => void): Promise<() => void>;
};

export type ChatOwnerHost = {
  /** Do what a watching window asked for; what it returns goes back to it. */
  deliver(chatId: string, action: unknown): unknown | Promise<unknown>;
  /** The chat as this window has it now, to send to the windows that show it. */
  state(chatId: string): unknown | undefined;
  /** Whether this must not wait behind a slower action on the same chat (a Stop). */
  urgent?(action: unknown): boolean;
};

let backend: ChatOwnerBackend | null = null;
let host: ChatOwnerHost | null = null;
let epoch = 0;
let listenerGeneration = 0;

const unlisteners: (() => void)[] = [];
const known = new Set<string>();
const claiming = new Set<string>();
const viewed = new Map<string, string>();
const viewedStates = new Map<string, unknown>();
// The app core tells the owner about a new viewer before it answers that
// viewer's claim, so the owner's copy can get here before this window knows
// the chat is another window's. It is kept until the claim is answered.
const earlyViews = new Map<string, unknown>();
const viewedListeners = new Map<string, Set<() => void>>();
/** Chats this window has just been given and has not read again yet. They
 * still count as another window's, so nothing here runs them on old state. */
const adopting = new Set<string>();
/** Chats another window ran since this one last did: what this window kept
 * of them in memory is old, until whoever reads them next asks here. */
const movedHere = new Set<string>();
/** Moved chats whose saved copy has not been read yet. Letting the chat go
 * does not clear this. */
const movedUnread = new Set<string>();
/** Claims on their way, by chat, and the chats whose owner let go meanwhile. */
const claimsOut = new Map<string, number>();
/**
 * Set until the app core's events reach this window. What the core sends
 * before then is lost, and the owner sends its first copy of a chat as soon
 * as the claim is read: so a claim waits for this, but not for ever.
 */
export const CHAT_LISTEN_WAIT_MS = 2000;
let hearing: Promise<void> | null = null;
const letGo = new Set<string>();
const heldListeners = new Set<() => void>();
/** The chats the last sync asked for. A claim answered after its chat was
 * closed here is let go again at once. */
let wanted = new Set<string>();
/** Chats whose owner let go and that are being asked for, and the ones whose
 * next owner let go as well while that answer was on its way. */
const reclaiming = new Set<string>();
const reclaimAgain = new Set<string>();
const watched = new Set<string>();
const ownershipListeners = new Set<() => void>();
const adoptedListeners = new Set<(chatId: string) => void>();
const publishTimers = new Map<string, ReturnType<typeof setTimeout>>();
const publishInFlight = new Set<string>();
const publishAgain = new Set<string>();
let draining = false;
let drainAgain = false;
const chains = new Map<string, Promise<void>>();
/** How often this window let each chat go. What another window asked of a
 * chat before it was let go is not done after: that window was told no then,
 * and may have sent it again. */
const letGoCount = new Map<string, number>();
let readingWatched = false;
let readWatchedAgain = false;
let version = 0;

function unlistenAll(): void {
  const fns = unlisteners.splice(0);
  for (const unlisten of fns) {
    try {
      unlisten();
    } catch {
      // A listener that is already gone is fine.
    }
  }
}

function installListeners(b: ChatOwnerBackend): void {
  const events: ChatOwnerEvent[] = [
    "chat_owner_changed",
    "chat_owner_viewers",
    "chat_owner_view",
    "chat_owner_request",
  ];
  const gen = listenerGeneration;
  const heard: Promise<void>[] = [];
  for (const event of events) {
    const handler = (payload: unknown) => {
      if (backend !== b) return;
      handleEvent(event, payload);
    };
    try {
      const pending = b.listen(event, handler);
      heard.push(Promise.resolve(pending).then(
        (unlisten) => {
          if (typeof unlisten !== "function") return;
          if (gen === listenerGeneration && backend === b) {
            unlisteners.push(unlisten);
          } else {
            try {
              unlisten();
            } catch {
              // ignore
            }
          }
        },
        (error) => {
          console.warn("Failed to listen for chat owner event", event, error);
        },
      ));
    } catch (error) {
      console.warn("Failed to listen for chat owner event", event, error);
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ready: Promise<void> = Promise.race([
    Promise.allSettled(heard),
    new Promise<void>((done) => {
      timer = setTimeout(done, CHAT_LISTEN_WAIT_MS);
    }),
  ]).then(() => {
    clearTimeout(timer);
    if (hearing === ready) hearing = null;
  });
  hearing = ready;
}

/** Asks the app core who runs these chats, once its answer's follow-ups
 * (the owner's copy, word that the owner let go) can be heard here. */
async function askClaim(
  b: ChatOwnerBackend,
  ids: string[],
  fresh = false,
): Promise<ChatOwnerClaim[]> {
  if (hearing) {
    await hearing;
    if (backend !== b) throw new Error("The app core was replaced before it was asked.");
  }
  return fresh ? b.claim(ids, true) : b.claim(ids);
}

function viewedSetChanged(before: Set<string>): boolean {
  if (before.size !== viewed.size) return true;
  for (const id of before) {
    if (!viewed.has(id)) return true;
  }
  return false;
}

function bumpOwnership(): void {
  version += 1;
  for (const listener of [...ownershipListeners]) listener();
}

function notifyOwnershipIfChanged(before: Set<string>): void {
  if (viewedSetChanged(before)) bumpOwnership();
}

function notifyViewed(chatId: string): void {
  const listeners = viewedListeners.get(chatId);
  if (!listeners) return;
  for (const listener of [...listeners]) listener();
}

function claimSent(ids: string[]): void {
  for (const id of ids) claimsOut.set(id, (claimsOut.get(id) ?? 0) + 1);
}

/**
 * Word that an owner let a chat go can reach this window before the answer to
 * its own claim does. The answer then still names that owner, and nothing
 * more would come: the chat would be shown as run by a window that no longer
 * runs it. So it is asked for again once the answer is in.
 */
function claimAnswered(ids: string[]): void {
  for (const id of ids) {
    const left = (claimsOut.get(id) ?? 1) - 1;
    if (left > 0) {
      claimsOut.set(id, left);
    } else {
      claimsOut.delete(id);
      earlyViews.delete(id);
    }
    if (!letGo.has(id)) continue;
    if (left <= 0) letGo.delete(id);
    if (known.has(id) && viewed.has(id) && !adopting.has(id)) {
      void handleOwnerReleased(id);
    }
  }
}

function applyClaims(claims: ChatOwnerClaim[], before: Set<string>): void {
  let mine = false;
  for (const claim of claims) {
    if (claim.mine) {
      mine = true;
      if (claim.moved) movedHere.add(claim.chatId);
      // A chat being taken over stays shown until its fresh copy is in.
      earlyViews.delete(claim.chatId);
      if (adopting.has(claim.chatId)) continue;
      viewed.delete(claim.chatId);
      viewedStates.delete(claim.chatId);
    } else {
      adopting.delete(claim.chatId);
      viewed.set(claim.chatId, claim.owner);
      // A copy that came while the claim was out was sent after the claim
      // was read, so it is the newer of the two. It is kept for as long as
      // any claim is out: a second answer is no newer than the first.
      const state = earlyViews.has(claim.chatId) ? earlyViews.get(claim.chatId) : claim.state;
      if (state !== undefined) {
        viewedStates.set(claim.chatId, state);
      }
    }
  }
  notifyOwnershipIfChanged(before);
  // Word that another window shows a chat can come before the claim's own
  // answer does; it was dropped then, so the counts are read again.
  if (mine) readWatched();
}

function clearViews(ids: string[], before: Set<string>): void {
  for (const id of ids) {
    if (adopting.has(id)) continue;
    viewed.delete(id);
    viewedStates.delete(id);
  }
  notifyOwnershipIfChanged(before);
}

function readWatched(): void {
  const b = backend;
  if (!b || !host) return;
  if (readingWatched) {
    readWatchedAgain = true;
    return;
  }
  readingWatched = true;
  const myEpoch = epoch;
  void (async () => {
    try {
      const counts = await b.watched();
      if (myEpoch !== epoch || backend !== b) return;
      for (const [chatId, count] of Object.entries(counts)) {
        if (count > 0 && isOwnedChat(chatId) && !watched.has(chatId)) {
          watched.add(chatId);
          sendCurrentState(chatId);
        }
      }
    } catch {
      // The next count that changes brings it in line.
    } finally {
      if (myEpoch === epoch) {
        readingWatched = false;
        if (readWatchedAgain) {
          readWatchedAgain = false;
          readWatched();
        }
      }
    }
  })();
}

function claimInBackground(ids: string[]): void {
  const b = backend;
  if (!b) {
    for (const id of ids) claiming.delete(id);
    return;
  }
  const myEpoch = epoch;
  claimSent(ids);
  void (async () => {
    try {
      let claims: ChatOwnerClaim[];
      try {
        claims = await askClaim(b, ids);
      } catch {
        if (myEpoch !== epoch || backend !== b) return;
        for (const id of ids) known.add(id);
        const before = new Set(viewed.keys());
        clearViews(ids, before);
        forget(ids.filter((id) => !wanted.has(id)));
        return;
      }
      if (myEpoch !== epoch || backend !== b) return;
      for (const id of ids) known.add(id);
      const before = new Set(viewed.keys());
      applyClaims(claims, before);
      // Closed here while the claim was on its way: nothing holds it now.
      forget(ids.filter((id) => !wanted.has(id)));
    } finally {
      if (myEpoch === epoch) {
        for (const id of ids) claiming.delete(id);
        claimAnswered(ids);
      }
    }
  })();
}

function isOwnedChat(chatId: string): boolean {
  return backend !== null && known.has(chatId) && !viewed.has(chatId);
}

function errorMessage(error: unknown): string {
  if (
    error !== null &&
    typeof error === "object" &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }
  return String(error);
}

function canPublish(chatId: string): boolean {
  return backend !== null && host !== null && watched.has(chatId);
}

function settlePublish(b: ChatOwnerBackend, chatId: string, myEpoch: number): void {
  if (myEpoch !== epoch || backend !== b) return;
  publishInFlight.delete(chatId);
  if (!publishAgain.delete(chatId)) return;
  if (!canPublish(chatId)) return;
  sendCurrentState(chatId);
}

function sendCurrentState(chatId: string): void {
  if (!canPublish(chatId)) return;
  if (publishInFlight.has(chatId)) {
    publishAgain.add(chatId);
    return;
  }
  const b = backend;
  const h = host;
  if (!b || !h) return;
  const state = h.state(chatId);
  if (state === undefined) return;
  const myEpoch = epoch;
  publishInFlight.add(chatId);
  let result: Promise<number>;
  try {
    result = b.publish(chatId, state);
  } catch {
    settlePublish(b, chatId, myEpoch);
    return;
  }
  Promise.resolve(result).then(
    () => settlePublish(b, chatId, myEpoch),
    () => settlePublish(b, chatId, myEpoch),
  );
}

async function answer(
  request: ChatOwnerRequest,
  b: ChatOwnerBackend,
  h: ChatOwnerHost,
  myEpoch: number,
  heldSince: number,
): Promise<void> {
  if (myEpoch !== epoch || backend !== b || host !== h) return;
  if ((letGoCount.get(request.chatId) ?? 0) !== heldSince) return;
  let result: unknown;
  let failure: string | undefined;
  try {
    result = await h.deliver(request.chatId, request.action);
  } catch (error) {
    failure = errorMessage(error);
  }
  if (myEpoch !== epoch || backend !== b) return;
  try {
    await b.reply(request.id, failure === undefined ? (result ?? null) : undefined, failure);
  } catch {
    // The watching window may already be gone.
  }
}

/**
 * What other windows asked for is done in order within a chat, and each chat
 * on its own: a slow send in one chat does not hold up a Stop in another, and
 * a Stop does not wait behind the send it is meant to end.
 */
async function drainPass(myEpoch: number): Promise<void> {
  const b = backend;
  const h = host;
  if (!b || !h || myEpoch !== epoch) return;
  let requests: ChatOwnerRequest[];
  try {
    requests = await b.take();
  } catch {
    return;
  }
  if (myEpoch !== epoch || backend !== b || host !== h) return;
  for (const request of requests) {
    const heldSince = letGoCount.get(request.chatId) ?? 0;
    let urgent = false;
    try {
      urgent = h.urgent?.(request.action) ?? false;
    } catch {
      urgent = false;
    }
    if (urgent) {
      void answer(request, b, h, myEpoch, heldSince);
      continue;
    }
    const before = chains.get(request.chatId) ?? Promise.resolve();
    const next = before.then(() => answer(request, b, h, myEpoch, heldSince));
    chains.set(request.chatId, next);
    void next.then(() => {
      if (chains.get(request.chatId) === next) chains.delete(request.chatId);
    });
  }
}

async function drainLoop(): Promise<void> {
  const myEpoch = epoch;
  try {
    do {
      drainAgain = false;
      await drainPass(myEpoch);
      if (myEpoch !== epoch || !host || !backend) return;
    } while (drainAgain);
  } finally {
    if (myEpoch === epoch) draining = false;
  }
}

function drainRequests(): void {
  if (!host || !backend) return;
  if (draining) {
    drainAgain = true;
    return;
  }
  draining = true;
  void drainLoop();
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function handleOwnerReleased(chatId: string): Promise<void> {
  const b = backend;
  if (!b) return;
  if (reclaiming.has(chatId)) {
    // The window that was just named owner may have let go as well.
    reclaimAgain.add(chatId);
    return;
  }
  reclaiming.add(chatId);
  const myEpoch = epoch;
  const current = () => myEpoch === epoch && backend === b;
  const shown = () => known.has(chatId) && viewed.has(chatId) && !adopting.has(chatId);
  try {
    // Only the owner list says who runs a chat: two windows that each made
    // themselves owner would run it twice. So a claim that fails is asked
    // again, for as long as the chat is shown here, and until then the chat
    // stays another window's.
    for (let attempt = 0; ; attempt += 1) {
      if (attempt > 0) {
        await wait(attempt < CLAIM_TRIES ? CHAT_CLAIM_RETRY_MS : CHAT_CLAIM_SLOW_RETRY_MS);
      }
      if (!current() || !shown()) return;
      reclaimAgain.delete(chatId);
      let claim: ChatOwnerClaim | undefined;
      try {
        claim = (await b.claim([chatId]))[0];
      } catch {
        claim = undefined;
      }
      if (!current() || !shown()) return;
      if (!claim) continue;
      if (claim.mine) {
        // It stays shown as another window's until `finishAdoption`: the copy
        // here is old, and running anything on it could send a message twice.
        adopting.add(chatId);
        for (const listener of [...adoptedListeners]) listener(chatId);
        return;
      }
      viewed.set(chatId, claim.owner);
      if (claim.state !== undefined) {
        viewedStates.set(chatId, claim.state);
        notifyViewed(chatId);
      }
      if (!reclaimAgain.has(chatId)) return;
      attempt = -1;
    }
  } finally {
    if (myEpoch === epoch) {
      reclaiming.delete(chatId);
      reclaimAgain.delete(chatId);
    }
  }
}

function handleEvent(event: ChatOwnerEvent, payload: unknown): void {
  switch (event) {
    case "chat_owner_view": {
      const { chatId, state } = payload as { chatId: string; state: unknown };
      if (claimsOut.has(chatId)) earlyViews.set(chatId, state);
      if (!viewed.has(chatId)) return;
      viewedStates.set(chatId, state);
      notifyViewed(chatId);
      return;
    }
    case "chat_owner_changed": {
      const { chatId } = payload as { chatId: string };
      // What the window that let go sent is not the next owner's copy.
      earlyViews.delete(chatId);
      if (claimsOut.has(chatId)) letGo.add(chatId);
      if (!known.has(chatId) || !viewed.has(chatId) || adopting.has(chatId)) return;
      void handleOwnerReleased(chatId);
      return;
    }
    case "chat_owner_viewers": {
      const { chatId, viewers } = payload as { chatId: string; viewers: number };
      if (!isOwnedChat(chatId)) return;
      if (viewers > 0) {
        watched.add(chatId);
        sendCurrentState(chatId);
      } else if (viewers === 0) {
        watched.delete(chatId);
      }
      return;
    }
    case "chat_owner_request":
      drainRequests();
      return;
  }
}

export function setChatOwnerBackend(next: ChatOwnerBackend | null): void {
  if (next === backend) return;
  backend = next;
  listenerGeneration += 1;
  unlistenAll();
  hearing = null;
  if (next) installListeners(next);
}

export function setChatOwnerHost(next: ChatOwnerHost | null): void {
  host = next;
  if (!next || !backend) return;
  const b = backend;
  const h = next;
  const myEpoch = epoch;
  void (async () => {
    try {
      const counts = await b.watched();
      if (myEpoch !== epoch || host !== h || backend !== b) return;
      for (const [chatId, count] of Object.entries(counts)) {
        if (count > 0) {
          watched.add(chatId);
          sendCurrentState(chatId);
        }
      }
    } catch {
      // The host can still answer queued requests without the count.
    }
    if (myEpoch !== epoch || host !== h || backend !== b) return;
    drainRequests();
  })();
}

/**
 * Claims chats before this window reads them. Returns the ones another window
 * runs. `fresh` marks the first claim of a page, which also lets go of what
 * the window held before a reload and no longer has open.
 */
export async function claimChats(ids: string[], fresh = false): Promise<Set<string>> {
  if (!backend || (ids.length === 0 && !fresh)) return new Set<string>();
  const b = backend;
  const myEpoch = epoch;
  for (const id of ids) known.add(id);
  let claims: ChatOwnerClaim[];
  claimSent(ids);
  try {
    claims = await askClaim(b, ids, fresh);
  } catch {
    if (myEpoch !== epoch) return new Set<string>();
    const before = new Set(viewed.keys());
    clearViews(ids, before);
    claimAnswered(ids);
    return new Set<string>();
  }
  if (myEpoch !== epoch) return new Set<string>();
  const before = new Set(viewed.keys());
  applyClaims(claims, before);
  claimAnswered(ids);
  return new Set(ids.filter((id) => viewed.has(id)));
}

/** This window no longer holds these chats. */
function forget(ids: string[]): void {
  const releases = ids.filter((id) => known.has(id));
  if (releases.length === 0) return;
  const before = new Set(viewed.keys());
  for (const id of releases) {
    known.delete(id);
    letGoCount.set(id, (letGoCount.get(id) ?? 0) + 1);
    // Let go while another window's, or before a takeover read it: the app
    // core may already count it as this window's and say "not moved" next
    // time, yet what is kept here of it is old.
    if (viewed.has(id) || adopting.has(id)) movedUnread.add(id);
    viewed.delete(id);
    viewedStates.delete(id);
    earlyViews.delete(id);
    adopting.delete(id);
    // What this window keeps of it from here on is as new as its last save.
    movedHere.delete(id);
    watched.delete(id);
    const timer = publishTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      publishTimers.delete(id);
    }
  }
  notifyOwnershipIfChanged(before);
  const b = backend;
  if (b) {
    const release = () => {
      try {
        void b.release(releases).catch(() => {});
      } catch {
        // Releasing is best effort; the app core forgets them anyway.
      }
    };
    // Behind a claim that still waits to be sent: the app core reads them in
    // the order they were made.
    if (hearing) void hearing.then(release);
    else release();
  }
}

export function syncOpenChats(ids: string[]): void {
  if (!backend) return;
  const next = new Set(ids);
  wanted = next;
  forget([...known].filter((id) => !next.has(id)));
  const claimIds: string[] = [];
  for (const id of ids) {
    if (!known.has(id) && !claiming.has(id)) {
      claiming.add(id);
      claimIds.push(id);
    }
  }
  if (claimIds.length > 0) claimInBackground(claimIds);
}

export function viewsChat(chatId: string): boolean {
  return viewed.has(chatId);
}

/** This window asked for the chat and was given it: it runs it. A chat that
 * is closed here is neither run nor shown by this window. */
export function runsChat(chatId: string): boolean {
  return known.has(chatId) && !viewed.has(chatId);
}

/** A quit can try to save before the opener has taken the move. */
export function needsMovedChatRead(chatId: string): boolean {
  return movedHere.has(chatId) || movedUnread.has(chatId);
}

/**
 * Whether another window ran this chat since this one last did. Asked by
 * whoever is about to read the chat here, after claiming it: a yes means the
 * copy this window kept in memory is old and the saved one must be read. It
 * is answered yes once.
 */
export function takeMovedChat(chatId: string): boolean {
  const moved = movedHere.delete(chatId);
  return movedUnread.delete(chatId) || moved;
}

/**
 * What another window saved for a moved chat could not be read, so the chat
 * was not opened. It is let go with that, and claiming it again no longer
 * says "moved": this keeps the word until a read has worked.
 */
export function keepMovedChat(chatId: string): void {
  movedUnread.add(chatId);
}

/** A chat this window held without having it open is no longer held (an open
 * that failed): the list of held chats is worked out again. */
export function heldChatsChanged(): void {
  for (const listener of [...heldListeners]) listener();
}

export function subscribeHeldChats(listener: () => void): () => void {
  heldListeners.add(listener);
  return () => {
    heldListeners.delete(listener);
  };
}

export function chatOwnershipVersion(): number {
  return version;
}

export function subscribeChatOwnership(listener: () => void): () => void {
  ownershipListeners.add(listener);
  return () => {
    ownershipListeners.delete(listener);
  };
}

export function viewedChatState(chatId: string): unknown | undefined {
  return viewedStates.get(chatId);
}

export function subscribeViewedChat(chatId: string, listener: () => void): () => void {
  let listeners = viewedListeners.get(chatId);
  if (!listeners) {
    listeners = new Set();
    viewedListeners.set(chatId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = viewedListeners.get(chatId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) viewedListeners.delete(chatId);
  };
}

export async function sendToOwner(chatId: string, action: unknown): Promise<unknown> {
  if (!backend) throw new Error("No window runs this chat.");
  if (adopting.has(chatId)) {
    throw new Error("This chat is moving to this window. Try again in a moment.");
  }
  return await backend.action(chatId, action);
}

/** Whether this window has been given the chat and is reading it again. */
export function adoptsChat(chatId: string): boolean {
  return adopting.has(chatId);
}

/**
 * The fresh copy of a chat this window was given is in: from here on the
 * window runs it. Call it in the same step that puts the copy in place.
 */
export function finishAdoption(chatId: string): void {
  if (!adopting.delete(chatId)) return;
  // Taking a chat over reads the saved copy already.
  movedHere.delete(chatId);
  movedUnread.delete(chatId);
  const before = new Set(viewed.keys());
  viewed.delete(chatId);
  viewedStates.delete(chatId);
  notifyOwnershipIfChanged(before);
  readWatched();
}

export function publishChat(chatId: string): void {
  if (!canPublish(chatId)) return;
  if (publishTimers.has(chatId)) return;
  const myEpoch = epoch;
  const timer = setTimeout(() => {
    publishTimers.delete(chatId);
    if (myEpoch !== epoch) return;
    sendCurrentState(chatId);
  }, CHAT_PUBLISH_DELAY_MS);
  publishTimers.set(chatId, timer);
}

export function watchesChat(chatId: string): boolean {
  return watched.has(chatId);
}

export function subscribeAdopted(listener: (chatId: string) => void): () => void {
  adoptedListeners.add(listener);
  // A chat can be handed to this window before anything listens here (its
  // owner let go while this window was starting): it is told now.
  for (const chatId of [...adopting]) listener(chatId);
  return () => {
    adoptedListeners.delete(listener);
  };
}

export function resetChatOwnership(): void {
  epoch += 1;
  listenerGeneration += 1;
  unlistenAll();
  hearing = null;
  backend = null;
  host = null;
  for (const timer of publishTimers.values()) clearTimeout(timer);
  publishTimers.clear();
  known.clear();
  claiming.clear();
  viewed.clear();
  viewedStates.clear();
  earlyViews.clear();
  viewedListeners.clear();
  adopting.clear();
  movedHere.clear();
  movedUnread.clear();
  claimsOut.clear();
  letGo.clear();
  heldListeners.clear();
  wanted = new Set();
  reclaiming.clear();
  reclaimAgain.clear();
  chains.clear();
  letGoCount.clear();
  readingWatched = false;
  readWatchedAgain = false;
  watched.clear();
  ownershipListeners.clear();
  adoptedListeners.clear();
  publishInFlight.clear();
  publishAgain.clear();
  draining = false;
  drainAgain = false;
  version = 0;
}
