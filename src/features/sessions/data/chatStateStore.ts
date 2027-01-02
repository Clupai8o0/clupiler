import { report } from "../../../platform/errors/report";
import type { Attachment, QueuedMessage } from "../model/session";
import type { PersistedRuntime } from "../runtime/runtimeTypes";
import { runsChat, subscribeChatOwnership, viewsChat } from "../owner/chatOwnership";
import { mergeReviews } from "./reviewMerge";

export const DRAFT_SAVE_MS = 300;
/** A write that failed is tried again after this long, then after twice as long each time. */
export const RETRY_MS = 2000;
const RETRY_MAX_MS = 60_000;
/**
 * A picture whose file could not be written stays in the row only when it is
 * small (base64 characters). The database refuses a big row whole, and the
 * typed text or the queue must not go with the picture.
 */
const INLINE_PICTURE_MAX = 256 * 1024;
/**
 * The database's own limits (`session_store.rs`). What breaks them can never
 * be written, so it is reported once and not tried again: a save that cannot
 * succeed must not keep a quit waiting.
 */
const KEY_OK = /^[A-Za-z0-9_:~.-]{1,200}$/;
const RUNTIME_MAX_BYTES = 8 * 1024 * 1024;
const DRAFT_TEXT_MAX_BYTES = 2 * 1024 * 1024;
const DRAFT_FILES_MAX_BYTES = 1024 * 1024;

class Unsavable extends Error {}

/** How the app words a write it refused because another window runs the chat
 * (see `chat_owner.rs`). */
const RUNS_ELSEWHERE = "Another window runs this chat.";

function runsElsewhere(error: unknown): boolean {
  return (error instanceof Error ? error.message : String(error)).includes(RUNS_ELSEWHERE);
}

function tooBig(text: string, limit: number): boolean {
  // UTF-8 takes at most three bytes for each UTF-16 unit.
  return (
    text.length > limit ||
    (text.length * 3 > limit && new TextEncoder().encode(text).length > limit)
  );
}

export function draftTextFits(text: string): boolean {
  return !tooBig(text, DRAFT_TEXT_MAX_BYTES);
}

function checkKey(key: string): void {
  if (!KEY_OK.test(key)) {
    throw new Unsavable(`Chat state has an id the database cannot take: ${JSON.stringify(key.slice(0, 80))}`);
  }
}

/** `review` is the chat's review notes and viewed ticks, as the notes tray wrote them. */
export type SavedDraft = { text: string; attachments: Attachment[]; stash?: string; review?: string };
export type SavedDraftRow = { text: string; attachmentsJson: string; stash?: string; review?: string };

export type ChatStateBackend = {
  loadAll(): Promise<{ runtimes: Record<string, string>; drafts: Record<string, SavedDraftRow> }>;
  loadOne(key: string): Promise<{ runtime?: string; draft?: SavedDraftRow }>;
  setRuntime(sessionId: string, stateJson: string): Promise<void>;
  removeRuntime(sessionId: string): Promise<void>;
  setDraft(key: string, text: string, attachmentsJson: string, stash?: string, review?: string): Promise<void>;
  removeDraft(key: string): Promise<void>;
  storeAttachment(key: string, name: string, data: string): Promise<string>;
};

const OLD_KEY_PREFIX = "monocode.sessionRuntime.v1:";

let backend: ChatStateBackend | undefined;

const runtimeMemory = new Map<string, PersistedRuntime>();
const draftMemory = new Map<string, SavedDraft>();
/** What is typed into a chat another window runs. It stays in this window:
 * the saved text is that window's. */
const viewerDrafts = new Map<string, SavedDraft>();
const attachmentPaths = new Map<string, Map<string, string>>();
const lsRemoveAfterWrite = new Map<string, string>();
/** Counts this window's changes per table and chat, so a slow re-read cannot undo one. */
const changes = new Map<string, number>();
/** How many of a chat's draft changes were to its review notes alone. */
const reviewOnlyChanges = new Map<string, number>();
const reviewListeners = new Map<string, Set<() => void>>();

function changeCount(table: { label: string }, key: string): number {
  return changes.get(`${table.label}:${key}`) ?? 0;
}

function changed(table: { label: string }, key: string): void {
  changes.set(`${table.label}:${key}`, changeCount(table, key) + 1);
}

/** `value` undefined removes the row. */
type Write<T> = { value: T | undefined };

/** One chat's writes to one table: in order, newest wins, a failure is retried. */
type Chain<T> = {
  /** The newest state the database does not have yet. */
  want?: Write<T>;
  timer?: ReturnType<typeof setTimeout>;
  /** The timer waits to try a failed write again (not the wait after typing). */
  retrying: boolean;
  running: boolean;
  failures: number;
  /**
   * Memory holds more than the database ever will: the newest state was
   * refused for good. Until a later write lands, a re-read must not replace it.
   */
  refused?: boolean;
  /**
   * The row as this window last wrote it, when it had to leave out a
   * picture's bytes. While the database still holds that very row, memory
   * (which has the bytes) is the better copy; once another window changed
   * or removed the row, the database wins again.
   */
  partial?: string;
  waiters: (() => void)[];
  /** Called once the newest state has reached the database. */
  written: (() => void)[];
};

type Table<T> = {
  label: string;
  chains: Map<string, Chain<T>>;
  /** Resolves with the row as written when it had to leave out a picture's bytes. */
  set(key: string, value: T): Promise<string | undefined>;
  remove(key: string): Promise<void>;
};

function chainOf<T>(table: Table<T>, key: string): Chain<T> {
  let chain = table.chains.get(key);
  if (!chain) {
    chain = { retrying: false, running: false, failures: 0, waiters: [], written: [] };
    table.chains.set(key, chain);
  }
  return chain;
}

/** Memory is newer than the database for this chat. */
function unsaved<T>(table: Table<T>, key: string): boolean {
  const chain = table.chains.get(key);
  return Boolean(chain && (chain.want || chain.running));
}

/** A re-read must leave this chat's memory alone: it holds more than the database does. */
function ahead<T>(table: Table<T>, key: string): boolean {
  return unsaved(table, key) || Boolean(table.chains.get(key)?.refused);
}

/** The row this window wrote without a picture's bytes is still the one in the database. */
function stillPartial<T>(table: Table<T>, key: string, row: string | undefined): boolean {
  const wrote = table.chains.get(key)?.partial;
  return wrote !== undefined && wrote === row;
}

function forgetPartial<T>(table: Table<T>, key: string): void {
  const chain = table.chains.get(key);
  if (chain) {
    chain.partial = undefined;
  }
}

function draftRowText(row: SavedDraftRow | undefined): string | undefined {
  return row ? JSON.stringify([row.text, row.attachmentsJson, row.stash, row.review]) : undefined;
}

/** A write is on its way or due; a failed one waiting for its next try does not count. */
function active<T>(chain: Chain<T>): boolean {
  return chain.running || Boolean(chain.want && !chain.retrying);
}

function stopTimer<T>(chain: Chain<T>): void {
  if (chain.timer) {
    clearTimeout(chain.timer);
    chain.timer = undefined;
  }
  chain.retrying = false;
}

function request<T>(table: Table<T>, key: string, value: T | undefined, delayMs = 0): void {
  if (!backend) {
    return;
  }
  const chain = chainOf(table, key);
  chain.want = { value };
  chain.failures = 0;
  stopTimer(chain);
  if (delayMs > 0) {
    chain.timer = setTimeout(() => {
      chain.timer = undefined;
      void run(table, key);
    }, delayMs);
    return;
  }
  void run(table, key);
}

/** Drop a write that has not started. One already on its way still lands. */
function cancel<T>(table: Table<T>, key: string): void {
  const chain = table.chains.get(key);
  if (!chain) {
    return;
  }
  chain.want = undefined;
  stopTimer(chain);
  if (!chain.running) {
    wake(chain);
  }
}

function wake<T>(chain: Chain<T>): void {
  if (active(chain)) {
    return;
  }
  for (const done of chain.waiters.splice(0)) {
    done();
  }
}

/** Tables and ids already reported as impossible to save. */
const gaveUp = new Set<string>();

async function run<T>(table: Table<T>, key: string): Promise<void> {
  const chain = chainOf(table, key);
  if (chain.running || !backend) {
    return;
  }
  chain.running = true;
  try {
    while (chain.want && !chain.timer) {
      const write = chain.want;
      if (chain.failures > 0 && viewsChat(key)) {
        // A write that failed and was waiting, for a chat another window
        // runs now, or ran until this window began to take it over: it is
        // older than what that window saved, like one the app core refuses.
        chain.want = undefined;
        chain.failures = 0;
        chain.refused = false;
        chain.partial = undefined;
        continue;
      }
      let partial: string | undefined;
      try {
        if (write.value === undefined) {
          await table.remove(key);
        } else {
          partial = await table.set(key, write.value);
        }
      } catch (error) {
        if (error instanceof Unsavable) {
          const name = `${table.label}:${key}`;
          if (!gaveUp.has(name)) {
            gaveUp.add(name);
            report(error, `chatState.${table.label}`);
          }
          if (chain.want === write) {
            chain.want = undefined;
            chain.refused = true;
            chain.partial = undefined;
          }
          continue;
        }
        if (runsElsewhere(error)) {
          // The chat is another window's now, and so is what is saved for
          // it: this state is older than that window's and is not tried again.
          if (chain.want === write) {
            chain.want = undefined;
            chain.failures = 0;
            chain.refused = false;
            chain.partial = undefined;
          }
          continue;
        }
        report(error, `chatState.${table.label}`);
        // Nothing newer came in: memory still says more than the database, so try again later.
        if (chain.want === write) {
          chain.failures += 1;
          chain.retrying = true;
          chain.timer = setTimeout(
            () => {
              chain.timer = undefined;
              chain.retrying = false;
              void run(table, key);
            },
            Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** (chain.failures - 1)),
          );
        }
        continue;
      }
      chain.refused = false;
      chain.partial = partial;
      if (chain.want === write) {
        chain.want = undefined;
        chain.failures = 0;
        for (const done of chain.written.splice(0)) {
          done();
        }
      }
    }
  } finally {
    chain.running = false;
    wake(chain);
  }
}

const runtimeTable: Table<PersistedRuntime> = {
  label: "runtime",
  chains: new Map(),
  async set(key, state) {
    checkKey(key);
    const loss: Loss = { partial: false };
    const stateJson = await serializeRuntime(state, loss);
    if (tooBig(stateJson, RUNTIME_MAX_BYTES)) {
      throw new Unsavable("Chat runtime state is too large to save.");
    }
    await backend!.setRuntime(key, stateJson);
    clearLsAfterWrite(key);
    return loss.partial ? stateJson : undefined;
  },
  async remove(key) {
    checkKey(key);
    await backend!.removeRuntime(key);
  },
};

const draftTable: Table<SavedDraft> = {
  label: "draft",
  chains: new Map(),
  async set(key, draft) {
    checkKey(key);
    if (!draftTextFits(draft.text) || !draftTextFits(draft.stash ?? "")) {
      throw new Unsavable("Typed text is too long to save.");
    }
    if (!draftTextFits(draft.review ?? "")) {
      throw new Unsavable("The review notes are too long to save.");
    }
    const loss: Loss = { partial: false };
    const row = await serializeDraft(key, draft, loss);
    if (row.review) await backend!.setDraft(key, row.text, row.attachmentsJson, row.stash, row.review);
    else if (row.stash) await backend!.setDraft(key, row.text, row.attachmentsJson, row.stash);
    else await backend!.setDraft(key, row.text, row.attachmentsJson);
    return loss.partial ? draftRowText(row) : undefined;
  },
  async remove(key) {
    checkKey(key);
    await backend!.removeDraft(key);
  },
};

export function setChatStateBackend(next: ChatStateBackend | undefined): void {
  backend = next;
}

function stripCopyFromPath(attachments: Attachment[]): Attachment[] {
  return attachments.map(({ copyFromPath: _drop, ...rest }) => rest);
}

function stripForMemory(state: PersistedRuntime): PersistedRuntime {
  const mapMsg = (message: QueuedMessage): QueuedMessage => ({
    ...message,
    attachments: stripCopyFromPath(message.attachments),
  });
  return {
    ...state,
    queue: state.queue.map(mapMsg),
    ...(state.turn ? { turn: { ...state.turn, request: mapMsg(state.turn.request) } } : {}),
    ...(state.failure ? { failure: { ...state.failure, request: mapMsg(state.failure.request) } } : {}),
  };
}

function pathsFor(key: string): Map<string, string> {
  let map = attachmentPaths.get(key);
  if (!map) {
    map = new Map();
    attachmentPaths.set(key, map);
  }
  return map;
}

function parseRuntime(key: string, raw: string): PersistedRuntime | undefined {
  try {
    const parsed = JSON.parse(raw) as PersistedRuntime;
    if (parsed?.sessionId !== key || !Array.isArray(parsed.queue)) {
      report(new Error("invalid runtime row"), "chatState.load");
      return undefined;
    }
    return parsed;
  } catch (error) {
    report(error, "chatState.load");
    return undefined;
  }
}

function parseDraftRow(row: SavedDraftRow): SavedDraft {
  const draft = {
    text: row.text,
    ...(row.stash ? { stash: row.stash } : {}),
    ...(row.review ? { review: row.review } : {}),
  };
  try {
    const attachments = JSON.parse(row.attachmentsJson) as Attachment[];
    if (!Array.isArray(attachments)) {
      throw new Error("attachments not an array");
    }
    return { ...draft, attachments };
  } catch (error) {
    report(error, "chatState.load");
    return { ...draft, attachments: [] };
  }
}

/** Nothing typed, held or attached: at most review notes. */
function nothingTyped(draft: SavedDraft): boolean {
  return !draft.text && !draft.stash && draft.attachments.length === 0;
}

function draftEmpty(draft: SavedDraft): boolean {
  return nothingTyped(draft) && !draft.review;
}

/** Set when a row is written without bytes that memory still holds. */
type Loss = { partial: boolean };

async function persistAttachments(
  key: string,
  attachments: Attachment[],
  loss: Loss,
): Promise<Attachment[]> {
  const paths = pathsFor(key);
  const out: Attachment[] = [];
  for (const att of attachments) {
    const { copyFromPath: _c, data, previewUrl: _p, ...rest } = att;
    if (!data || rest.dataPath) {
      out.push(rest as Attachment);
      continue;
    }
    // The bytes get a file of the app's own even when the attachment has a
    // path: that path can be a temporary file, or one the user moves later.
    let stored = paths.get(att.id);
    if (!stored) {
      try {
        stored = await backend!.storeAttachment(key, att.name, data);
        paths.set(att.id, stored);
      } catch (error) {
        report(error, "chatState.storeAttachment");
        if (att.path || data.length > INLINE_PICTURE_MAX) {
          loss.partial = true;
          out.push(rest as Attachment);
        } else {
          out.push({ ...rest, data });
        }
        continue;
      }
    }
    out.push({ ...rest, path: att.path ?? stored, dataPath: stored });
  }
  return out;
}

async function serializeRuntime(state: PersistedRuntime, loss: Loss): Promise<string> {
  const key = state.sessionId;
  const mapMsg = async (message: QueuedMessage): Promise<QueuedMessage> => ({
    ...message,
    attachments: await persistAttachments(key, message.attachments, loss),
  });
  const queue = await Promise.all(state.queue.map(mapMsg));
  const turn = state.turn
    ? { ...state.turn, request: await mapMsg(state.turn.request) }
    : undefined;
  const failure = state.failure
    ? { ...state.failure, request: await mapMsg(state.failure.request) }
    : undefined;
  return JSON.stringify({ ...state, queue, turn, failure });
}

async function serializeDraft(
  key: string,
  draft: SavedDraft,
  loss: Loss,
): Promise<SavedDraftRow> {
  const attachments = await persistAttachments(key, draft.attachments, loss);
  let attachmentsJson = JSON.stringify(attachments);
  if (tooBig(attachmentsJson, DRAFT_FILES_MAX_BYTES)) {
    // Pictures kept in the row for want of a file: the text matters more.
    loss.partial = true;
    attachmentsJson = JSON.stringify(attachments.map(({ data: _drop, ...rest }) => rest));
  }
  return { text: draft.text, attachmentsJson, stash: draft.stash, review: draft.review };
}

function clearLsAfterWrite(sessionId: string): void {
  const lsKey = lsRemoveAfterWrite.get(sessionId);
  if (!lsKey) {
    return;
  }
  try {
    localStorage.removeItem(lsKey);
  } catch (error) {
    report(error, "chatState.localStorage");
    return;
  }
  lsRemoveAfterWrite.delete(sessionId);
}

/** A state that is gone must not come back from the copy an older build left. */
function dropOldCopy(sessionId: string): void {
  lsRemoveAfterWrite.delete(sessionId);
  if (typeof localStorage === "undefined") {
    return;
  }
  try {
    localStorage.removeItem(OLD_KEY_PREFIX + sessionId);
  } catch (error) {
    report(error, "chatState.localStorage");
  }
}

export async function loadSavedChatState(): Promise<void> {
  try {
    if (!backend) {
      return;
    }
    const { runtimes, drafts } = await backend.loadAll();
    for (const [key, raw] of Object.entries(runtimes)) {
      const parsed = parseRuntime(key, raw);
      if (parsed) {
        runtimeMemory.set(key, stripForMemory(parsed));
      }
    }
    for (const [key, row] of Object.entries(drafts)) {
      draftMemory.set(key, parseDraftRow(row));
      reviewChanged(key);
    }

    if (typeof localStorage === "undefined") {
      return;
    }
    const lsKeys: string[] = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const name = localStorage.key(i);
        if (name?.startsWith(OLD_KEY_PREFIX)) {
          lsKeys.push(name);
        }
      }
    } catch (error) {
      report(error, "chatState.localStorage");
      return;
    }

    for (const lsKey of lsKeys) {
      const sessionId = lsKey.slice(OLD_KEY_PREFIX.length);
      if (runtimeMemory.has(sessionId)) {
        try {
          localStorage.removeItem(lsKey);
        } catch (error) {
          report(error, "chatState.localStorage");
        }
        continue;
      }
      let raw: string | null;
      try {
        raw = localStorage.getItem(lsKey);
      } catch (error) {
        report(error, "chatState.localStorage");
        continue;
      }
      if (!raw) {
        continue;
      }
      const parsed = parseRuntime(sessionId, raw);
      if (!parsed) {
        try {
          localStorage.removeItem(lsKey);
        } catch (error) {
          report(error, "chatState.localStorage");
        }
        continue;
      }
      runtimeMemory.set(sessionId, stripForMemory(parsed));
      lsRemoveAfterWrite.set(sessionId, lsKey);
      saveRuntime(parsed);
    }
  } catch (error) {
    report(error, "chatState.load");
  }
}

export type ChatStateRefresh = {
  /** The database answered (or there is none to ask). */
  ok: boolean;
  /** The typed text or files held here were replaced by different ones. */
  draftChanged: boolean;
};

function sameDraft(a: SavedDraft | undefined, b: SavedDraft | undefined): boolean {
  const ids = (draft: SavedDraft | undefined) =>
    (draft?.attachments ?? []).map((file) => file.id).join("\n");
  return (a?.text ?? "") === (b?.text ?? "") && a?.stash === b?.stash && ids(a) === ids(b);
}

/** Read one chat's rows again. Memory that is newer than the database is left alone. */
export async function refreshSavedChatState(key: string): Promise<ChatStateRefresh> {
  let draftChanged = false;
  try {
    if (!backend) {
      return { ok: true, draftChanged };
    }
    // What this window has not written yet is newer than the database: nothing to wait for.
    // Asked before the read: a write that lands while the read is out would
    // otherwise look saved, and the older row just read would replace it.
    // The same goes for a state the database refused for good.
    const runtimeBusy = ahead(runtimeTable, key);
    const draftBusy = ahead(draftTable, key);
    if (runtimeBusy && draftBusy) {
      return { ok: true, draftChanged };
    }
    const runtimeBefore = changeCount(runtimeTable, key);
    const draftBefore = changeCount(draftTable, key);
    const loaded = await backend.loadOne(key);
    const runtimeSame = changeCount(runtimeTable, key) === runtimeBefore;
    const draftSame = changeCount(draftTable, key) === draftBefore;
    if (
      !runtimeBusy &&
      runtimeSame &&
      !ahead(runtimeTable, key) &&
      !stillPartial(runtimeTable, key, loaded.runtime)
    ) {
      forgetPartial(runtimeTable, key);
      const parsed = loaded.runtime ? parseRuntime(key, loaded.runtime) : undefined;
      if (parsed) {
        runtimeMemory.set(key, stripForMemory(parsed));
      } else {
        runtimeMemory.delete(key);
      }
    }
    if (
      !draftBusy &&
      draftSame &&
      !ahead(draftTable, key) &&
      !stillPartial(draftTable, key, draftRowText(loaded.draft))
    ) {
      forgetPartial(draftTable, key);
      const held = draftMemory.get(key);
      if (loaded.draft) {
        draftMemory.set(key, parseDraftRow(loaded.draft));
      } else {
        draftMemory.delete(key);
      }
      draftChanged = !sameDraft(held, draftMemory.get(key));
      reviewChanged(key);
    }
    return { ok: true, draftChanged };
  } catch (error) {
    report(error, "chatState.refresh");
    return { ok: false, draftChanged };
  }
}

export function savedRuntime(sessionId: string): PersistedRuntime | undefined {
  return runtimeMemory.get(sessionId);
}

export function saveRuntime(state: PersistedRuntime): void {
  // Saved state belongs to the window that runs the chat.
  if (viewsChat(state.sessionId)) return;
  changed(runtimeTable, state.sessionId);
  runtimeMemory.set(state.sessionId, stripForMemory(state));
  request(runtimeTable, state.sessionId, state);
}

export function forgetRuntime(sessionId: string): void {
  if (viewsChat(sessionId)) return;
  changed(runtimeTable, sessionId);
  runtimeMemory.delete(sessionId);
  dropOldCopy(sessionId);
  request(runtimeTable, sessionId, undefined);
}

function normalDraft(draft: SavedDraft): SavedDraft {
  return { ...draft, attachments: stripCopyFromPath(draft.attachments) };
}

/** A send can be rejected after a different composer took over this chat.
 * A change to the review notes alone is not one: the typed text is as it was. */
export function savedDraftRevision(key: string): number {
  return changeCount(draftTable, key) - (reviewOnlyChanges.get(key) ?? 0);
}

/** The chat's review notes as this window holds them (its own, for a chat another window runs). */
export function savedReview(key: string): string | undefined {
  // Never through `savedDraft`: that read can save what was typed here, and a
  // look at the notes (a render, a listener) must leave the typed text where it is.
  return heldReview(key);
}

export function saveReview(key: string, review: string | undefined): void {
  const typed = viewerDrafts.get(key);
  if (typed && !runsChat(key)) {
    // Typed here into a chat that is not this window's to save (another window
    // runs it, or it is closed here): the notes stay in this window with that text.
    const next = withReview(typed, review);
    if (draftEmpty(next)) viewerDrafts.delete(key);
    else viewerDrafts.set(key, next);
    reviewChanged(key);
    return;
  }
  writeDraft(key, withReview(savedDraft(key) ?? { text: "", attachments: [] }, review), true);
}

/** Counted before any listener is told, so one that writes in answer is counted on its own. */
function countDraftChange(key: string, notesOnly: boolean): void {
  changed(draftTable, key);
  if (notesOnly) {
    reviewOnlyChanges.set(key, (reviewOnlyChanges.get(key) ?? 0) + 1);
  }
}

/** Told when the chat's review notes, as this window holds them, are different ones. */
export function subscribeDraftReview(key: string, listener: () => void): () => void {
  let last = heldReview(key);
  const told = () => {
    const next = heldReview(key);
    if (next !== last) {
      last = next;
      listener();
    }
  };
  const listeners = reviewListeners.get(key) ?? new Set<() => void>();
  listeners.add(told);
  reviewListeners.set(key, listeners);
  // A chat that becomes this window's shows the notes saved with it: no draft
  // changed, but the notes this window holds for it did.
  const stopOwnership = subscribeChatOwnership(told);
  return () => {
    stopOwnership();
    listeners.delete(told);
    if (!listeners.size && reviewListeners.get(key) === listeners) {
      reviewListeners.delete(key);
    }
  };
}

function heldReview(key: string): string | undefined {
  const typed = viewerDrafts.get(key);
  if (viewsChat(key)) return typed?.review;
  if (!typed) return draftMemory.get(key)?.review;
  if (!runsChat(key)) return typed.review;
  // The chat became this window's and its text has not been read since: the
  // notes are the ones that read will save, this window's joined with the owner's.
  return mergeReviews(typed.review, draftMemory.get(key)?.review, draftTextFits);
}

/** Set while a read is saving what was typed here: a read must not call a listener. */
let reading = false;

function reviewChanged(key: string): void {
  if (!reviewListeners.has(key)) {
    return;
  }
  if (reading) {
    queueMicrotask(() => reviewChanged(key));
    return;
  }
  for (const told of [...(reviewListeners.get(key) ?? [])]) {
    told();
  }
}

export function savedDraft(key: string): SavedDraft | undefined {
  // What is typed into a chat another window runs stays in this window: the
  // saved text is that window's, and two windows writing it would each undo
  // the other.
  if (viewsChat(key)) return viewerDrafts.get(key);
  const typed = viewerDrafts.get(key);
  if (!typed) return draftMemory.get(key);
  // Closed here since it was typed: it waits, unsaved, for the chat to be
  // opened again. The saved text may be another window's to write.
  if (!runsChat(key)) return notesOver(typed, draftMemory.get(key));
  // The chat became this window's: what was typed here goes on as its text.
  reading = true;
  try {
    saveDraft(key, bothDrafts(typed, draftMemory.get(key)));
  } finally {
    reading = false;
  }
  return draftMemory.get(key);
}

const shownOver = new WeakMap<SavedDraft, { saved: SavedDraft; shown: SavedDraft }>();

/** Notes alone, waiting here for a closed chat, do not stand in front of its
 * saved text: the text shows with them. Nothing is stored, so no copy of that
 * text can come back later as if it had been typed here. */
function notesOver(typed: SavedDraft, saved: SavedDraft | undefined): SavedDraft {
  if (!saved || !nothingTyped(typed) || nothingTyped(saved)) return typed;
  const held = shownOver.get(typed);
  if (held?.saved === saved) return held.shown;
  // The saved notes too: a late write of this text must not drop them.
  const shown = withReview(saved, mergeReviews(typed.review, saved.review, draftTextFits));
  shownOver.set(typed, { saved, shown });
  return shown;
}

/** What a move takes from the chat: only what is this window's to move. */
export function draftToMove(key: string): SavedDraft | undefined {
  const typed = viewerDrafts.get(key);
  return viewsChat(key) || (typed && !runsChat(key)) ? typed : savedDraft(key);
}

/** The window that ran the chat had text typed for it as well: neither is
 * dropped. What was typed here comes first, as it is what this window shows. */
function bothDrafts(typed: SavedDraft, saved: SavedDraft | undefined): SavedDraft {
  if (!saved || draftEmpty(saved)) return typed;
  const review = mergeReviews(typed.review, saved.review, draftTextFits);
  if (nothingTyped(saved)) return withReview(typed, review);
  const stash = typed.stash && saved.stash && typed.stash !== saved.stash
    ? `${typed.stash}\n\n${saved.stash}`
    : typed.stash || saved.stash;
  const text =
    !saved.text.trim() || saved.text === typed.text
      ? typed.text
      : typed.text.trim()
        ? `${typed.text}\n\n${saved.text}`
        : saved.text;
  const have = new Set(typed.attachments.map((attachment) => attachment.id));
  return {
    text,
    ...(stash ? { stash } : {}),
    ...(review ? { review } : {}),
    attachments: [
      ...typed.attachments,
      ...saved.attachments.filter((attachment) => !have.has(attachment.id)),
    ],
  };
}

export function saveDraft(key: string, draft: SavedDraft): void {
  writeDraft(key, draft, false);
}

function writeDraft(key: string, draft: SavedDraft, notesOnly: boolean): void {
  const normalised = normalDraft(draft);
  if (viewsChat(key)) {
    if (draftEmpty(normalised)) viewerDrafts.delete(key);
    else viewerDrafts.set(key, normalised);
    reviewChanged(key);
    return;
  }
  viewerDrafts.delete(key);
  if (draftEmpty(normalised)) {
    dropDraft(key, notesOnly);
    return;
  }
  countDraftChange(key, notesOnly);
  draftMemory.set(key, normalised);
  request(draftTable, key, normalised, DRAFT_SAVE_MS);
  reviewChanged(key);
}

/** What was typed here into a chat another window runs, under another key:
 * saved if that key is this window's to save, kept in this window if not. */
function saveTyped(key: string, typed: SavedDraft): void {
  if (runsChat(key)) {
    saveDraft(key, bothDrafts(typed, draftMemory.get(key)));
    return;
  }
  viewerDrafts.set(key, movedOnto(typed, viewerDrafts.get(key)));
  reviewChanged(key);
}

function withReview(draft: SavedDraft, review: string | undefined): SavedDraft {
  const { review: _old, ...rest } = draft;
  return review ? { ...rest, review } : rest;
}

/** A moved draft replaces what the other chat had typed, as it always has.
 * Review notes are never replaced: both chats' notes stay. A draft that is
 * only notes leaves the other chat's typed text alone. */
function movedOnto(moving: SavedDraft, kept: SavedDraft | undefined): SavedDraft {
  const review = mergeReviews(moving.review, kept?.review, draftTextFits);
  return withReview(kept && nothingTyped(moving) ? kept : moving, review);
}

/** Whether something is typed in this window into a chat another window runs. */
export function typedInThisWindow(key: string): boolean {
  return viewerDrafts.has(key);
}

export function forgetDraft(key: string): void {
  dropDraft(key, false);
}

function dropDraft(key: string, notesOnly: boolean): void {
  viewerDrafts.delete(key);
  if (!viewsChat(key)) {
    countDraftChange(key, notesOnly);
    draftMemory.delete(key);
    request(draftTable, key, undefined);
  }
  reviewChanged(key);
}

/**
 * Another window has run the chat since this one last did. What is held here
 * for it is dropped, written or not: the saved rows are newer and are read
 * again. (A write that failed for a chat nobody else has run since is kept
 * and tried again; the app core refuses it once another window has.)
 */
export function dropUnsavedChatState(key: string): void {
  for (const table of [runtimeTable, draftTable] as unknown as Table<unknown>[]) {
    cancel(table, key);
    const chain = table.chains.get(key);
    if (chain) {
      chain.refused = false;
      chain.partial = undefined;
      chain.failures = 0;
    }
  }
  changed(runtimeTable, key);
  changed(draftTable, key);
  runtimeMemory.delete(key);
  draftMemory.delete(key);
  reviewChanged(key);
}

/**
 * Whether a queue or typed text is held for the chat as its own, whoever
 * runs it. Right after `refreshSavedChatState` this is what is saved.
 */
export function hasSavedChatState(key: string): boolean {
  return runtimeMemory.has(key) || draftMemory.has(key);
}

export function moveDraft(from: string, to: string): void {
  moveDraftRows(from, to);
  // Told last: a listener that writes in answer must not be overwritten by the move's own write.
  reviewChanged(from);
  reviewChanged(to);
}

function moveDraftRows(from: string, to: string): void {
  changed(draftTable, from);
  changed(draftTable, to);
  const typed = viewerDrafts.get(from);
  if (viewsChat(from) || (typed && !runsChat(from))) {
    // Typed here into a chat another window runs: it is this window's alone
    // and moves as such. The chat's saved text is that window's and stays.
    viewerDrafts.delete(from);
    if (typed) saveTyped(to, typed);
    return;
  }
  // Typed here before the chat became this window's: it goes on as its text.
  if (typed) savedDraft(from);
  const moving = draftMemory.get(from);
  draftMemory.delete(from);
  if (!moving || draftEmpty(moving)) {
    request(draftTable, from, undefined);
    return;
  }
  const draft = movedOnto(moving, draftMemory.get(to));
  draftMemory.set(to, draft);
  // The files stay where they were stored: the moved row still points at them.
  const paths = attachmentPaths.get(from);
  if (paths) {
    attachmentPaths.set(to, new Map(paths));
    attachmentPaths.delete(from);
  }
  if (!backend) {
    return;
  }
  // The new row is written at once and the old one goes only when it has
  // landed: a crash in between leaves the text under one id or the other.
  cancel(draftTable, from);
  request(draftTable, to, draft);
  chainOf(draftTable, to).written.push(() => {
    if (!draftMemory.has(from)) {
      request(draftTable, from, undefined);
    }
  });
}

function chainsFor(key?: string): Chain<unknown>[] {
  const tables = [runtimeTable, draftTable] as unknown as Table<unknown>[];
  return tables.flatMap((table) =>
    key === undefined ? [...table.chains.values()] : [table.chains.get(key)].filter((c) => c !== undefined),
  ) as Chain<unknown>[];
}

/**
 * Resolves when nothing is on its way for the chat (or for every chat): all of
 * it written, or a failed write waiting for its next try.
 */
export async function chatStateSaved(key?: string): Promise<void> {
  for (;;) {
    const busy = chainsFor(key).filter(active);
    if (!busy.length) {
      return;
    }
    await Promise.all(
      busy.map(
        (chain) =>
          new Promise<void>((resolve) => {
            chain.waiters.push(resolve);
          }),
      ),
    );
  }
}

/**
 * Write everything now (quit, reload): typed text that was waiting for a
 * pause and writes that failed earlier. Rejects when something is still not
 * in the database afterwards.
 */
export async function flushChatState(): Promise<void> {
  for (const table of [runtimeTable, draftTable] as unknown as Table<unknown>[]) {
    for (const [key, chain] of table.chains) {
      if (chain.want && chain.timer) {
        stopTimer(chain);
        void run(table, key);
      }
    }
  }
  await chatStateSaved();
  if (chainsFor().some((chain) => chain.want)) {
    throw new Error("Some chat state could not be saved.");
  }
}

export function resetSavedChatState(): void {
  backend = undefined;
  runtimeMemory.clear();
  draftMemory.clear();
  viewerDrafts.clear();
  attachmentPaths.clear();
  lsRemoveAfterWrite.clear();
  changes.clear();
  reviewOnlyChanges.clear();
  reviewListeners.clear();
  gaveUp.clear();
  for (const chain of chainsFor()) {
    stopTimer(chain);
    chain.want = undefined;
    chain.waiters.length = 0;
    chain.written.length = 0;
  }
  runtimeTable.chains.clear();
  draftTable.chains.clear();
}
