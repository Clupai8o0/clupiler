import { report } from "../../../platform/errors/report";
import type { Attachment, QueuedMessage } from "../model/session";
import type { PersistedRuntime } from "../runtime/runtimeTypes";

export const DRAFT_SAVE_MS = 300;

export type SavedDraft = { text: string; attachments: Attachment[] };
export type SavedDraftRow = { text: string; attachmentsJson: string };

export type ChatStateBackend = {
  loadAll(): Promise<{ runtimes: Record<string, string>; drafts: Record<string, SavedDraftRow> }>;
  loadOne(key: string): Promise<{ runtime?: string; draft?: SavedDraftRow }>;
  setRuntime(sessionId: string, stateJson: string): Promise<void>;
  removeRuntime(sessionId: string): Promise<void>;
  setDraft(key: string, text: string, attachmentsJson: string): Promise<void>;
  removeDraft(key: string): Promise<void>;
  storeAttachment(key: string, name: string, data: string): Promise<string>;
};

const OLD_KEY_PREFIX = "monocode.sessionRuntime.v1:";

let backend: ChatStateBackend | undefined;

const runtimeMemory = new Map<string, PersistedRuntime>();
const draftMemory = new Map<string, SavedDraft>();
const attachmentPaths = new Map<string, Map<string, string>>();
const lsRemoveAfterWrite = new Map<string, string>();
/** Counts this window's changes per chat, so a slow re-read cannot undo one. */
const changes = new Map<string, number>();

function changed(key: string): void {
  changes.set(key, (changes.get(key) ?? 0) + 1);
}

type RuntimeChain = {
  inFlight: boolean;
  pending: PersistedRuntime | undefined;
  removeAfter: boolean;
  waiters: Set<() => void>;
};

function emptyRuntimeChain(): RuntimeChain {
  return { inFlight: false, pending: undefined, removeAfter: false, waiters: new Set() };
}

type DraftChain = {
  timer: ReturnType<typeof setTimeout> | undefined;
  pending: SavedDraft | undefined;
  removeAfter: boolean;
  inFlight: boolean;
  waiters: Set<() => void>;
};

const runtimeChains = new Map<string, RuntimeChain>();
const draftChains = new Map<string, DraftChain>();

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
  try {
    const attachments = JSON.parse(row.attachmentsJson) as Attachment[];
    if (!Array.isArray(attachments)) {
      throw new Error("attachments not an array");
    }
    return { text: row.text, attachments };
  } catch (error) {
    report(error, "chatState.load");
    return { text: row.text, attachments: [] };
  }
}

function draftEmpty(draft: SavedDraft): boolean {
  return !draft.text && draft.attachments.length === 0;
}

function runtimeChain(key: string): RuntimeChain {
  let chain = runtimeChains.get(key);
  if (!chain) {
    chain = emptyRuntimeChain();
    runtimeChains.set(key, chain);
  }
  return chain;
}

function draftChain(key: string): DraftChain {
  let chain = draftChains.get(key);
  if (!chain) {
    chain = {
      timer: undefined,
      pending: undefined,
      removeAfter: false,
      inFlight: false,
      waiters: new Set(),
    };
    draftChains.set(key, chain);
  }
  return chain;
}

function wakeRuntimeWaiters(key: string): void {
  const chain = runtimeChains.get(key);
  if (!chain || chain.inFlight || chain.pending || chain.removeAfter) {
    return;
  }
  for (const w of chain.waiters) {
    w();
  }
  chain.waiters.clear();
}

function wakeDraftWaiters(key: string): void {
  const chain = draftChains.get(key);
  if (!chain || chain.inFlight || chain.timer || chain.removeAfter) {
    return;
  }
  for (const w of chain.waiters) {
    w();
  }
  chain.waiters.clear();
}

function runtimeBusy(key: string): boolean {
  const chain = runtimeChains.get(key);
  return Boolean(chain?.inFlight || chain?.pending || chain?.removeAfter);
}

function draftBusy(key: string): boolean {
  const chain = draftChains.get(key);
  return Boolean(chain?.inFlight || chain?.timer || chain?.removeAfter);
}

async function persistAttachments(
  key: string,
  attachments: Attachment[],
): Promise<Attachment[]> {
  const paths = pathsFor(key);
  const out: Attachment[] = [];
  for (const att of attachments) {
    const { copyFromPath: _c, data, previewUrl: _p, ...rest } = att;
    if (att.path) {
      out.push(rest as Attachment);
      continue;
    }
    if (data) {
      const remembered = paths.get(att.id);
      if (remembered) {
        out.push({ ...rest, path: remembered });
        continue;
      }
      try {
        const path = await backend!.storeAttachment(key, att.name, data);
        paths.set(att.id, path);
        out.push({ ...rest, path });
      } catch (error) {
        report(error, "chatState.storeAttachment");
        out.push({ ...rest, data });
      }
      continue;
    }
    out.push(rest as Attachment);
  }
  return out;
}

async function serializeRuntime(state: PersistedRuntime): Promise<string> {
  const key = state.sessionId;
  const mapMsg = async (message: QueuedMessage): Promise<QueuedMessage> => ({
    ...message,
    attachments: await persistAttachments(key, message.attachments),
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

async function serializeDraft(key: string, draft: SavedDraft): Promise<{ text: string; attachmentsJson: string }> {
  const attachments = await persistAttachments(key, draft.attachments);
  return { text: draft.text, attachmentsJson: JSON.stringify(attachments) };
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

async function drainRuntime(key: string): Promise<void> {
  const chain = runtimeChain(key);
  if (chain.inFlight || !backend) {
    return;
  }
  if (!chain.pending && !chain.removeAfter) {
    wakeRuntimeWaiters(key);
    return;
  }
  chain.inFlight = true;
  try {
    while (chain.removeAfter || chain.pending) {
      if (chain.removeAfter && !chain.pending) {
        try {
          await backend.removeRuntime(key);
        } catch (error) {
          report(error, "chatState.removeRuntime");
        }
        chain.removeAfter = false;
        continue;
      }
      const state = chain.pending;
      chain.pending = undefined;
      if (!state) {
        break;
      }
      try {
        const stateJson = await serializeRuntime(state);
        await backend.setRuntime(key, stateJson);
        clearLsAfterWrite(key);
      } catch (error) {
        report(error, "chatState.setRuntime");
      }
      if (chain.removeAfter && !chain.pending) {
        continue;
      }
      if (!chain.pending) {
        break;
      }
    }
  } finally {
    chain.inFlight = false;
    if (chain.pending || chain.removeAfter) {
      void drainRuntime(key);
    } else {
      wakeRuntimeWaiters(key);
    }
  }
}

function queueRuntimeWrite(state: PersistedRuntime): void {
  if (!backend) {
    return;
  }
  const chain = runtimeChain(state.sessionId);
  chain.pending = state;
  chain.removeAfter = false;
  void drainRuntime(state.sessionId);
}

async function drainDraft(key: string): Promise<void> {
  const chain = draftChain(key);
  if (chain.inFlight || !backend) {
    return;
  }
  if (!chain.pending && !chain.removeAfter) {
    wakeDraftWaiters(key);
    return;
  }
  chain.inFlight = true;
  try {
    while (chain.removeAfter || chain.pending) {
      if (chain.removeAfter && !chain.pending) {
        try {
          await backend.removeDraft(key);
        } catch (error) {
          report(error, "chatState.removeDraft");
        }
        chain.removeAfter = false;
        continue;
      }
      const draft = chain.pending;
      chain.pending = undefined;
      if (!draft || draftEmpty(draft)) {
        break;
      }
      try {
        const row = await serializeDraft(key, draft);
        await backend.setDraft(key, row.text, row.attachmentsJson);
      } catch (error) {
        report(error, "chatState.setDraft");
      }
      if (chain.removeAfter && !chain.pending) {
        continue;
      }
      if (!chain.pending) {
        break;
      }
    }
  } finally {
    chain.inFlight = false;
    if (chain.pending || chain.removeAfter) {
      void drainDraft(key);
    } else {
      wakeDraftWaiters(key);
    }
  }
}

function scheduleDraftWrite(key: string): void {
  if (!backend) {
    return;
  }
  const chain = draftChain(key);
  chain.pending = draftMemory.get(key);
  chain.removeAfter = false;
  void drainDraft(key);
}

function waitRuntime(key: string): Promise<void> {
  if (!runtimeBusy(key)) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    runtimeChain(key).waiters.add(resolve);
  });
}

function waitDraft(key: string): Promise<void> {
  if (!draftBusy(key)) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    draftChain(key).waiters.add(resolve);
  });
}

function collectKeys(filter?: string): string[] {
  if (filter) {
    return [filter];
  }
  const keys = new Set<string>();
  for (const key of runtimeMemory.keys()) {
    keys.add(key);
  }
  for (const key of draftMemory.keys()) {
    keys.add(key);
  }
  for (const key of runtimeChains.keys()) {
    keys.add(key);
  }
  for (const key of draftChains.keys()) {
    keys.add(key);
  }
  for (const key of lsRemoveAfterWrite.keys()) {
    keys.add(key);
  }
  return [...keys];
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

export async function refreshSavedChatState(key: string): Promise<void> {
  try {
    if (!backend) {
      return;
    }
    if (runtimeBusy(key) || draftBusy(key)) {
      await chatStateSaved(key);
      return;
    }
    const before = changes.get(key) ?? 0;
    const loaded = await backend.loadOne(key);
    if ((changes.get(key) ?? 0) !== before) {
      return;
    }
    if ("runtime" in loaded && loaded.runtime) {
      const parsed = parseRuntime(key, loaded.runtime);
      if (parsed) {
        runtimeMemory.set(key, stripForMemory(parsed));
      } else {
        runtimeMemory.delete(key);
      }
    } else {
      runtimeMemory.delete(key);
    }
    if ("draft" in loaded && loaded.draft) {
      draftMemory.set(key, parseDraftRow(loaded.draft));
    } else {
      draftMemory.delete(key);
    }
  } catch (error) {
    report(error, "chatState.refresh");
  }
}

export function savedRuntime(sessionId: string): PersistedRuntime | undefined {
  return runtimeMemory.get(sessionId);
}

export function saveRuntime(state: PersistedRuntime): void {
  changed(state.sessionId);
  runtimeMemory.set(state.sessionId, stripForMemory(state));
  queueRuntimeWrite(state);
}

export function forgetRuntime(sessionId: string): void {
  changed(sessionId);
  runtimeMemory.delete(sessionId);
  attachmentPaths.delete(sessionId);
  if (!backend) {
    return;
  }
  const chain = runtimeChain(sessionId);
  chain.pending = undefined;
  chain.removeAfter = true;
  void drainRuntime(sessionId);
}

export function savedDraft(key: string): SavedDraft | undefined {
  return draftMemory.get(key);
}

export function saveDraft(key: string, draft: SavedDraft): void {
  changed(key);
  const normalised: SavedDraft = {
    text: draft.text,
    attachments: stripCopyFromPath(draft.attachments),
  };
  if (draftEmpty(normalised)) {
    draftMemory.delete(key);
    if (!backend) {
      return;
    }
    const chain = draftChain(key);
    if (chain.timer) {
      clearTimeout(chain.timer);
      chain.timer = undefined;
    }
    chain.pending = undefined;
    chain.removeAfter = true;
    void drainDraft(key);
    return;
  }
  draftMemory.set(key, normalised);
  if (!backend) {
    return;
  }
  const chain = draftChain(key);
  chain.removeAfter = false;
  if (chain.timer) {
    clearTimeout(chain.timer);
  }
  chain.timer = setTimeout(() => {
    chain.timer = undefined;
    scheduleDraftWrite(key);
  }, DRAFT_SAVE_MS);
}

export function forgetDraft(key: string): void {
  changed(key);
  draftMemory.delete(key);
  if (!backend) {
    return;
  }
  const chain = draftChain(key);
  if (chain.timer) {
    clearTimeout(chain.timer);
    chain.timer = undefined;
  }
  chain.pending = undefined;
  chain.removeAfter = true;
  void drainDraft(key);
}

export function moveDraft(from: string, to: string): void {
  changed(from);
  changed(to);
  const draft = draftMemory.get(from);
  draftMemory.delete(from);
  if (draft) {
    draftMemory.set(to, draft);
  }
  // The files stay where they were stored: the moved row still points at them.
  const paths = attachmentPaths.get(from);
  if (paths) {
    attachmentPaths.set(to, new Map(paths));
    attachmentPaths.delete(from);
  }
  if (!backend) {
    return;
  }
  const fromChain = draftChain(from);
  if (fromChain.timer) {
    clearTimeout(fromChain.timer);
    fromChain.timer = undefined;
  }
  fromChain.pending = undefined;
  fromChain.removeAfter = true;
  void drainDraft(from);
  if (draft && !draftEmpty(draft)) {
    saveDraft(to, draft);
  }
}

export async function chatStateSaved(key?: string): Promise<void> {
  const keys = collectKeys(key);
  await Promise.all(
    keys.flatMap((k) => [waitRuntime(k), waitDraft(k)]),
  );
}

export async function flushChatState(): Promise<void> {
  for (const [key, chain] of draftChains) {
    if (chain.timer) {
      clearTimeout(chain.timer);
      chain.timer = undefined;
      scheduleDraftWrite(key);
    }
  }
  await chatStateSaved();
}

export function resetSavedChatState(): void {
  backend = undefined;
  runtimeMemory.clear();
  draftMemory.clear();
  attachmentPaths.clear();
  lsRemoveAfterWrite.clear();
  changes.clear();
  for (const chain of runtimeChains.values()) {
    chain.waiters.clear();
  }
  runtimeChains.clear();
  for (const chain of draftChains.values()) {
    if (chain.timer) {
      clearTimeout(chain.timer);
    }
    chain.waiters.clear();
  }
  draftChains.clear();
}