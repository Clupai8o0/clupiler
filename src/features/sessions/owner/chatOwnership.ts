export const CHAT_PUBLISH_DELAY_MS = 100;

export type ChatOwnerClaim = { chatId: string; owner: string; mine: boolean; state?: unknown };
export type ChatOwnerRequest = { id: number; chatId: string; action: unknown; from: string };
export type ChatOwnerEvent =
  | "chat_owner_changed"
  | "chat_owner_viewers"
  | "chat_owner_view"
  | "chat_owner_request";

export type ChatOwnerBackend = {
  claim(ids: string[]): Promise<ChatOwnerClaim[]>;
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
const viewedListeners = new Map<string, Set<() => void>>();
const watched = new Set<string>();
const ownershipListeners = new Set<() => void>();
const adoptedListeners = new Set<(chatId: string) => void>();
const publishTimers = new Map<string, ReturnType<typeof setTimeout>>();
const publishInFlight = new Set<string>();
const publishAgain = new Set<string>();
let draining = false;
let drainAgain = false;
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
  for (const event of events) {
    const handler = (payload: unknown) => {
      if (backend !== b) return;
      handleEvent(event, payload);
    };
    try {
      const pending = b.listen(event, handler);
      Promise.resolve(pending).then(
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
      );
    } catch (error) {
      console.warn("Failed to listen for chat owner event", event, error);
    }
  }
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

function applyClaims(claims: ChatOwnerClaim[], before: Set<string>): void {
  for (const claim of claims) {
    if (claim.mine) {
      viewed.delete(claim.chatId);
      viewedStates.delete(claim.chatId);
    } else {
      viewed.set(claim.chatId, claim.owner);
      if (claim.state !== undefined) {
        viewedStates.set(claim.chatId, claim.state);
      }
    }
  }
  notifyOwnershipIfChanged(before);
}

function clearViews(ids: string[], before: Set<string>): void {
  for (const id of ids) {
    viewed.delete(id);
    viewedStates.delete(id);
  }
  notifyOwnershipIfChanged(before);
}

function claimInBackground(ids: string[]): void {
  const b = backend;
  if (!b) {
    for (const id of ids) claiming.delete(id);
    return;
  }
  const myEpoch = epoch;
  void (async () => {
    try {
      let claims: ChatOwnerClaim[];
      try {
        claims = await b.claim(ids);
      } catch {
        if (myEpoch !== epoch || backend !== b) return;
        for (const id of ids) known.add(id);
        const before = new Set(viewed.keys());
        clearViews(ids, before);
        return;
      }
      if (myEpoch !== epoch || backend !== b) return;
      for (const id of ids) known.add(id);
      const before = new Set(viewed.keys());
      applyClaims(claims, before);
    } finally {
      if (myEpoch === epoch) {
        for (const id of ids) claiming.delete(id);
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
    if (myEpoch !== epoch || backend !== b || host !== h) return;
    let result: unknown;
    try {
      result = await h.deliver(request.chatId, request.action);
    } catch (error) {
      if (myEpoch !== epoch || backend !== b) return;
      const message = errorMessage(error);
      try {
        await b.reply(request.id, undefined, message);
      } catch {
        // The watching window may already be gone.
      }
      continue;
    }
    if (myEpoch !== epoch || backend !== b) return;
    try {
      await b.reply(request.id, result ?? null, undefined);
    } catch {
      // The watching window may already be gone.
    }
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

async function handleOwnerReleased(chatId: string): Promise<void> {
  const b = backend;
  if (!b) return;
  const myEpoch = epoch;
  let claims: ChatOwnerClaim[];
  try {
    claims = await b.claim([chatId]);
  } catch {
    return;
  }
  if (myEpoch !== epoch || backend !== b) return;
  const claim = claims[0];
  if (!claim) return;
  if (claim.mine) {
    const before = new Set(viewed.keys());
    viewed.delete(chatId);
    viewedStates.delete(chatId);
    notifyOwnershipIfChanged(before);
    for (const listener of [...adoptedListeners]) listener(chatId);
  } else {
    viewed.set(chatId, claim.owner);
    if (claim.state !== undefined) {
      viewedStates.set(chatId, claim.state);
      notifyViewed(chatId);
    }
  }
}

function handleEvent(event: ChatOwnerEvent, payload: unknown): void {
  switch (event) {
    case "chat_owner_view": {
      const { chatId, state } = payload as { chatId: string; state: unknown };
      if (!viewed.has(chatId)) return;
      viewedStates.set(chatId, state);
      notifyViewed(chatId);
      return;
    }
    case "chat_owner_changed": {
      const { chatId } = payload as { chatId: string };
      if (!known.has(chatId) || !viewed.has(chatId)) return;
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

export async function claimChats(ids: string[]): Promise<Set<string>> {
  if (!backend || ids.length === 0) return new Set<string>();
  const b = backend;
  const myEpoch = epoch;
  for (const id of ids) known.add(id);
  let claims: ChatOwnerClaim[];
  try {
    claims = await b.claim(ids);
  } catch {
    if (myEpoch !== epoch) return new Set<string>();
    const before = new Set(viewed.keys());
    clearViews(ids, before);
    return new Set<string>();
  }
  if (myEpoch !== epoch) return new Set<string>();
  const before = new Set(viewed.keys());
  applyClaims(claims, before);
  return new Set(ids.filter((id) => viewed.has(id)));
}

export function syncOpenChats(ids: string[]): void {
  if (!backend) return;
  const next = new Set(ids);
  const releases: string[] = [];
  for (const id of known) {
    if (!next.has(id)) releases.push(id);
  }
  if (releases.length > 0) {
    const before = new Set(viewed.keys());
    for (const id of releases) {
      known.delete(id);
      viewed.delete(id);
      viewedStates.delete(id);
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
      try {
        void b.release(releases).catch(() => {});
      } catch {
        // Releasing is best effort; the app core forgets them anyway.
      }
    }
  }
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
  return await backend.action(chatId, action);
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
  return () => {
    adoptedListeners.delete(listener);
  };
}

export function resetChatOwnership(): void {
  epoch += 1;
  listenerGeneration += 1;
  unlistenAll();
  backend = null;
  host = null;
  for (const timer of publishTimers.values()) clearTimeout(timer);
  publishTimers.clear();
  known.clear();
  claiming.clear();
  viewed.clear();
  viewedStates.clear();
  viewedListeners.clear();
  watched.clear();
  ownershipListeners.clear();
  adoptedListeners.clear();
  publishInFlight.clear();
  publishAgain.clear();
  draining = false;
  drainAgain = false;
  version = 0;
}
