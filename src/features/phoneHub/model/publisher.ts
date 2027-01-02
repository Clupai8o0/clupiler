import { projectKey } from "../../../shared/lib/paths";
import { LOCAL_ENGINE_MACHINE_ID } from "../../connections/model/localEngine";
import type { WindowCommand, HostSession, HostSessionSummary, PublishReceipt, UpdateSessionCommand } from "../../connections/model/protocol";
import type { Session } from "../../sessions/model/session";
import { RUNS_IN_ANOTHER_WINDOW } from "../../sessions/owner/chatOwnershipTauri";
import { BUSY_PHASES, type RuntimeCommand, type RuntimePhase, type RuntimeReceipt, type RuntimeSnapshot } from "../../sessions/runtime/runtimeTypes";
import { ICON_BUDGET, MAX_LOOKS, MAX_PUBLISH_BODY, MAX_SEEN, pendingApproval } from "./limits";
import { createLooks } from "./looks";
import { phoneAttachments } from "./phoneAttachments";
import { uploadRemoteAttachments } from "../../connections/model/remoteAttachments";
import { sessionFile } from "../../connections/model/sessionFile";
import {
  buildEntry, lookPaths, needsContent, phoneCommand, projectsFor, shareable, windowQueueError,
  type HubChat, type HubEntry, type PublishedEntry,
} from "./phoneHub";
import { applyBackgroundSummary } from "./running";

export type HubStatus = { lastSent?: number; count?: number; error?: string };
export type PublishedChat = PublishedEntry & { paths: Pick<Session, "cwd" | "worktreeCwd"> };
type Receipt = { accepted: boolean; error?: string };
/** A phone wants this file. `request` names the wait, on hosts that can hear it is missing. */
type FileRequest = { sessionId: string; id: string; request?: string };
type Runtime = {
  dispatch(command: RuntimeCommand): RuntimeReceipt;
  snapshot(): { phase: RuntimePhase; turn?: { seq: number } } &
    Partial<Pick<RuntimeSnapshot, "queue" | "editingId" | "steeringIds" | "pendingSteers">>;
};
export type QueueCommand = Extract<RuntimeCommand, { type: "queue.move" | "queue.sendNow" | "queue.edit" | "queue.remove" | "send" }>;
export type QueueReceipt = Receipt | Promise<Receipt>;
type Target = Runtime | { dispatchQueue(command: QueueCommand, signal?: AbortSignal): QueueReceipt; watched?: boolean };
type Options = {
  machineId: string;
  nodeId: string;
  request: (machineId: string, method: string, params: unknown) => Promise<unknown>;
  /** `clients` in these: a phone of this computer may see its client projects. */
  read: (clients: boolean) => Promise<{
    name: string; chats: HubChat[]; rail?: string[]; seen?: (omitted: string[]) => string[];
    withdrawn?: (outgoing: string[]) => Promise<ReadonlySet<string>>;
  }>;
  onPublished?: (chats: ReadonlyMap<string, PublishedChat>) => void;
  onRuntimeQueueRemoved?: (messageId: string) => void;
  archive?: (cwd: string, clients: boolean, signal: AbortSignal, expired: () => boolean) => Promise<Receipt | undefined>;
  updateSession?: (command: UpdateSessionCommand, chat: PublishedChat, clients: boolean, signal: AbortSignal,
    expired: () => boolean) => Promise<Receipt | undefined>;
  load: (id: string, clients: boolean) => Promise<Session | null>;
  currentRuns?: (id: string) => Session["modelRuns"];
  runtime: (id: string, published: HostSessionSummary, clients: boolean) => Target | undefined | Promise<Target | undefined>;
  saving: () => boolean;
  status: (status: HubStatus) => void;
};

const HEARTBEAT = 15_000;
const MAX_BACKOFF = 30_000;
const backoff = (previous: number) => Math.min(MAX_BACKOFF, previous * 2 || 1000);
const encoder = new TextEncoder();
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
// The native transport adds version, method and the host environment UUID.
// Reserve extra space for any differences in native JSON number formatting.
const RPC_OVERHEAD = 1024;
const CONTENT_FIELD = ',"content":'.length;

const RECEIPTS_KEY = "monocode.phoneHub.receipts.v1";
const MAX_RECEIPTS = 500;
const RECEIPT_MS = 10 * 60_000;
type StoredReceipt = { key: string; expires: number; receipt: Receipt };

function recentReceipts(): StoredReceipt[] {
  const stored: StoredReceipt[] = JSON.parse(localStorage.getItem(RECEIPTS_KEY) ?? "[]");
  const now = Date.now();
  return stored.filter(item => item.expires > now);
}

function recordReceipt(key: string, receipt: Receipt) {
  const recent = recentReceipts().filter(item => item.key !== key);
  recent.push({ key, expires: Date.now() + RECEIPT_MS, receipt });
  localStorage.setItem(RECEIPTS_KEY, JSON.stringify(recent.slice(-MAX_RECEIPTS)));
}

/** Replace the success reservation made before dispatch. If storage is too
 * full for the rejection, drop the reservation so a redelivery never reads as
 * a success: the runtime rejected it, so running it again is safe. */
function keepRejection(key: string, receipt: Receipt) {
  try {
    recordReceipt(key, receipt);
  } catch (error) {
    console.warn("[phoneHub] Could not store a rejected command; dropping its reservation", error);
    const rest = recentReceipts().filter(item => item.key !== key);
    localStorage.setItem(RECEIPTS_KEY, JSON.stringify(rest));
  }
}

/** Only shorten a tail if it can't fit in a request all by itself. The
 * blocks array is the publisher's slice, never the workspace's array. */
function fitSnapshot(content: HostSession, budget: number, size = CONTENT_FIELD + bytes(content)) {
  if (size > budget && content.session.earlier) {
    size -= ',"earlier":'.length + bytes(content.session.earlier);
    delete content.session.earlier;
  }
  const { blocks } = content.session;
  const hasAsk = content.session.pendingQuestion || blocks.some(pendingApproval);
  for (let i = 0; size > budget && i < blocks.length;) {
    if (!hasAsk && blocks.length === 1) break;
    if (pendingApproval(blocks[i])) {
      i++;
    } else {
      size -= bytes(blocks.splice(i, 1)[0]) + (blocks.length ? 1 : 0);
    }
  }
  return size;
}

/** Last publishes still on their way, by hub. A new publisher waits for its
 * hub's, so an old empty list can't land on top of its chats. */
const retiring = new Map<string, Promise<void>>();

export function startPublisher(options: Options) {
  const { machineId, nodeId, request } = options;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let sent = new Map<string, PublishedChat>();
  let commandTargets: ReadonlyMap<string, PublishedChat> | undefined;
  let projectTargets: Map<string, string> | undefined;
  let changeVersion = 0;
  let need = new Set<string>();
  let needIcons = new Set<string>();
  const buildLooks = createLooks(changed);
  let waiting = new Map<string, number>();
  const retryContentAt = new Map<string, number>();
  let lastSuccess: HubStatus = {};
  let computer = "Mac";
  let sending: Promise<unknown> | undefined;
  const here = machineId === LOCAL_ENGINE_MACHINE_ID || undefined;
  /** What the engine here last said. Another computer never gets client projects, whatever it says. */
  let clients = false;
  type Channel = "publish" | "commands" | `ack:${string}`;
  const errors = new Map<Channel, string>();

  function report(channel: Channel, failure?: string) {
    errors.delete(channel);
    if (failure) {
      console.warn("[phoneHub]", failure);
      errors.set(channel, failure);
    }
    const messages = [...errors.values()];
    options.status({ ...lastSuccess, error: messages[messages.length - 1] });
  }

  async function dispatch(command: WindowCommand, key: string): Promise<Receipt | undefined> {
    if (command.type === "archiveProject" || command.type === "updateSession") {
      // The monotonic clock ignores clock corrections. The wall clock counts time asleep.
      const expired = () => !Number.isFinite(command.expiresAfterPollMs) ||
        Math.max(performance.now() - pollStartedAt, Date.now() - pollWallTime) >= command.expiresAfterPollMs;
      let result: Receipt | undefined;
      if (command.type === "archiveProject") {
        const cwd = projectTargets?.get(command.projectId);
        if (cwd) result = await options.archive?.(cwd, clients, signal, expired);
      } else {
        const chat = sent.get(command.sessionId);
        const { patch } = command;
        if (!patch || typeof patch !== "object" || Object.keys(patch).length !== 1 ||
          !("title" in patch && typeof patch.title === "string" && patch.title.trim() && patch.title.length <= 200 ||
            "pinned" in patch && typeof patch.pinned === "boolean" ||
            "muted" in patch && typeof patch.muted === "boolean" || "archived" in patch && patch.archived === true)) {
          return { accepted: false, error: "Invalid chat change" };
        }
        if (expired()) return { accepted: false, error: "Chat request expired" };
        if (downloading.has(command.sessionId)) return { accepted: false, error: "Wait for the files to finish sending" };
        if (chat) result = await options.updateSession?.(command, chat, clients, signal, expired);
      }
      if (!result) return { accepted: false, error: "Open it on the Mac" };
      if (result.accepted) {
        try {
          recordReceipt(key, result);
        } catch (error) {
          console.warn("[phoneHub] Could not store the receipt for an applied change", error);
        }
        // No older snapshot may land after node.ack and undo the change.
        changeVersion++;
        changed();
        await sending?.catch(() => {});
      }
      return result;
    }
    let mapped: RuntimeCommand | undefined;
    if (command.type === "send" && command.attachments?.length && commandTargets?.has(command.sessionId)) {
      try {
        const files = await phoneAttachments(command, !!here, (id, offset) => {
          if (signal.aborted || !commandTargets?.has(command.sessionId)) throw new Error("Chat closed");
          return request(machineId, "node.attachment", { nodeId, commandId: command.commandId, id, offset });
        });
        mapped = phoneCommand(command, files);
      } catch {
        return { accepted: false, error: "The Mac couldn't save all the files. Try sending again." };
      }
    } else {
      mapped = phoneCommand(command);
    }
    if (!mapped || !("sessionId" in command)) {
      return { accepted: false, error: "Open it on the Mac" };
    }
    const summary = commandTargets?.get(command.sessionId)?.summary;
    const runtime = summary && await options.runtime(command.sessionId, summary, clients);
    if (signal.aborted) return;
    if (!runtime || !commandTargets?.has(command.sessionId)) {
      return { accepted: false, error: "Open it on the Mac to answer this chat" };
    }
    // Request ids may start at 1 again after a provider restart.
    if ("dispatchQueue" in runtime && runtime.watched &&
      (command.type === "cancel" || command.type === "approve" || command.type === "answer")) {
      return { accepted: false, error: RUNS_IN_ANOTHER_WINDOW };
    }
    if ("snapshot" in runtime && (command.type === "cancel" || command.type === "approve" || command.type === "answer")) {
      const { phase, turn } = runtime.snapshot();
      if (!turn || !BUSY_PHASES.has(phase) || command.runId !== `turn-${turn.seq}`) {
        return { accepted: false, error: command.type === "cancel" ? "That turn has ended" : "That request has ended" };
      }
    }
    if ("snapshot" in runtime && (mapped.type === "queue.remove" || mapped.type === "queue.edit")) {
      const { queue, editingId, steeringIds, pendingSteers } = runtime.snapshot();
      const sending = steeringIds?.includes(mapped.id) || pendingSteers?.some(row => row.id === mapped.id);
      const error = windowQueueError(mapped, queue, editingId, !!sending);
      if (error) return { accepted: false, error };
    }
    // The window may die after the runtime acts but before node.ack. Reserve
    // the id synchronously first. A failed write must prevent dispatch.
    // A phone drops an edit's text once it is accepted, and a deleted message must not run, so those have to be true.
    const unsure = mapped.type === "queue.edit" || mapped.type === "queue.remove" ||
      ("dispatchQueue" in runtime && (runtime.watched || mapped.type === "queue.sendNow" || mapped.type === "send"));
    recordReceipt(key, unsure
      ? { accepted: false, error: "The Mac hasn't confirmed delivery. Check the chat before trying again." }
      : { accepted: true });
    const confirm = (receipt: Receipt) => {
      if (!unsure || !receipt.accepted) return;
      try {
        recordReceipt(key, receipt);
      } catch (error) {
        // Already done. Keep the reservation so a retry cannot do it again.
        console.warn("[phoneHub] Could not save the Mac's confirmation", error);
      }
    };
    try {
      if ("dispatchQueue" in runtime) {
        if (mapped.type !== "queue.move" && mapped.type !== "queue.edit" && mapped.type !== "queue.remove" &&
          mapped.type !== "queue.sendNow" && mapped.type !== "send") {
          return { accepted: false, error: "Open it on the Mac to answer this chat" };
        }
        const receipt = await (runtime.watched ? runtime.dispatchQueue(mapped, signal) : runtime.dispatchQueue(mapped));
        confirm(receipt);
        return receipt;
      }
      const result = runtime.dispatch(mapped);
      if (result.accepted) {
        if (mapped.type === "queue.remove") options.onRuntimeQueueRemoved?.(mapped.id);
        confirm({ accepted: true });
        return { accepted: true };
      }
      if (result.reason === "unknown-message")
        return { accepted: false, error: "This message was already sent or removed" };
      if (result.reason === "held")
        return { accepted: false, error: "Wait until this chat finishes moving before sending the message" };
      return { accepted: false, error: mapped.type === "send" && mapped.message.attachments.length
        ? "The Mac couldn't send this message. Try again." : result.reason };
    } catch (error) {
      console.warn("[phoneHub] Runtime failed to handle phone command", error);
      return { accepted: false, error: "Could not run this command on the Mac" };
    }
  }

  async function receiptFor(command: WindowCommand): Promise<Receipt | undefined> {
    const key = JSON.stringify([machineId, nodeId, command.commandId]);
    try {
      // A redelivered approval can arrive after its turn or runtime is gone.
      const cached = recentReceipts().find(item => item.key === key);
      if (cached) return cached.receipt;
      const receipt = await dispatch(command, key);
      if (receipt && !receipt.accepted) keepRejection(key, receipt);
      return receipt;
    } catch (error) {
      if (signal.aborted) return;
      console.warn("[phoneHub] Could not dispatch phone command", error);
      return { accepted: false, error: "Could not run this command on the Mac" };
    }
  }

  const retryTimers = new Set<ReturnType<typeof setTimeout>>();
  function wait(ms: number) {
    return new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        retryTimers.delete(timer);
        resolve();
      }, ms);
      retryTimers.add(timer);
    });
  }

  // A transport outage can outlast the local receipt retention window.
  async function acknowledge(commandId: string, receipt: Receipt | undefined) {
    let delay = 0;
    const channel = `ack:${commandId}` as const;
    while (receipt && !signal.aborted) {
      try {
        const ack = await request(machineId, "node.ack", { nodeId, commandId, receipt }) as { ok: boolean };
        if (!ack.ok) throw new Error("The hub refused the command receipt");
        break;
      } catch (error) {
        if (signal.aborted) return;
        if (/Unknown node command|expired node command/i.test(String(error))) {
          console.warn("[phoneHub] Dropping expired command receipt", commandId, error);
          break;
        }
        report(channel, `node.ack failed: ${String(error)}`);
        delay = backoff(delay);
        await wait(delay);
      }
    }
    if (delay && !signal.aborted) report(channel);
  }

  // Only the chat receiving files has to wait. A second poll can redeliver
  // the same command before the download even reaches the runtime.
  const downloading = new Map<string, Promise<Receipt | undefined>>();
  const inFlight = new Map<string, Promise<Receipt | undefined>>();
  function queueBehindFiles(command: WindowCommand) {
    if (!("sessionId" in command) || command.type === "updateSession") return false;
    const { sessionId, commandId } = command;
    const previous = downloading.get(sessionId);
    if (!previous && !(command.type === "send" && command.attachments?.length)) return false;
    const ready = previous ?? Promise.resolve();
    const result = inFlight.get(commandId) ?? ready.then(() =>
      signal.aborted ? undefined : receiptFor(command));
    inFlight.set(commandId, result);
    // A lost ack response must not delay the next action the hub releases.
    const done = ready.then(() => result).finally(() => {
      if (downloading.get(sessionId) === done) downloading.delete(sessionId);
    });
    downloading.set(sessionId, done);
    void done.then(receipt => acknowledge(commandId, receipt)).finally(() => inFlight.delete(commandId));
    return true;
  }

  /** False when this window has no such file to share. */
  async function shareFile({ sessionId, id }: { sessionId: string; id: string }) {
    if (!commandTargets?.has(sessionId)) return false;
    const { chats, withdrawn } = await options.read(clients);
    const chat = chats.find(item => item.row.id === sessionId);
    if (!chat) return false;
    const session = chat.session ?? await options.load(sessionId, clients);
    const removed = await withdrawn?.([sessionId]);
    if (!session || session.id !== sessionId || !shareable(session, clients) || signal.aborted ||
      !commandTargets?.has(sessionId) || removed?.has(sessionId)) return false;
    const file = sessionFile(session, id);
    if (file) await uploadRemoteAttachments(machineId, [file]);
    return !!file;
  }

  async function answerFile({ sessionId, id, request: asked }: FileRequest) {
    const shared = await shareFile({ sessionId, id }).catch(() => {
      console.warn("[phoneHub] Could not share this file");
      return false;
    });
    // An older host doesn't name its requests, and lets the phone wait instead.
    if (!shared && asked && !signal.aborted) await request(machineId, "node.missing", { nodeId, request: asked }).catch(() => undefined);
  }

  let polling = false;
  let pollStartedAt = 0;
  let pollWallTime = 0;
  // A completed long poll starts the next one, even in a hidden webview.
  // Keep unacknowledged receipts across transport failures, never redo a send.
  async function poll() {
    polling = true;
    let delay = 0;
    let pending: WindowCommand[] = [];
    while (!signal.aborted) {
      let method = "node.commands";
      try {
        if (!pending.length) {
          pollStartedAt = performance.now();
          pollWallTime = Date.now();
          const result = await request(machineId, method, {
            nodeId, timeoutMs: 25_000,
            ...(inFlight.size ? { inFlight: [...inFlight.keys()] } : {}),
          }) as { commands: WindowCommand[]; images?: FileRequest[] };
          if (signal.aborted) return;
          if (!Array.isArray(result.commands)) throw new Error("Invalid command list");
          pending = [...result.commands];
          for (const file of result.images ?? []) {
            void answerFile(file);
          }
        }
        method = "node.ack";
        while (pending.length && !signal.aborted) {
          const command = pending[0];
          if (!queueBehindFiles(command)) await acknowledge(command.commandId, await receiptFor(command));
          pending.shift();
          delay = 0;
        }
        if (signal.aborted) return;
        delay = 0;
        if (errors.has("commands")) report("commands");
        // A hidden webview may suspend the throttle or heartbeat timeout.
        schedule();
      } catch (error) {
        if (signal.aborted) return;
        report("commands", `${method} failed: ${String(error)}`);
        delay = backoff(delay);
        await wait(delay);
      }
    }
  }

  let dirty = true;
  let publishing = false;
  let lastAttempt = -Infinity;
  let retryAt = 0;
  let delay = 0;
  let scheduledFor: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function schedule() {
    if (signal.aborted || publishing) return;
    const interval = dirty ? (options.saving() ? 5000 : 1000) : HEARTBEAT;
    const due = Math.max(lastAttempt + interval, retryAt);
    if (scheduledFor === due && (timer === undefined || due > Date.now())) return;
    clearTimeout(timer);
    timer = undefined;
    scheduledFor = due;
    if (due <= Date.now()) {
      // The runtime announces requests immediately before App applies the
      // matching transcript event. Capture both in this turn of the event loop.
      queueMicrotask(() => {
        if (scheduledFor === due) void publish();
      });
    } else {
      timer = setTimeout(publish, due - Date.now());
    }
  }

  async function publish() {
    scheduledFor = undefined;
    if (signal.aborted) return;
    publishing = true;
    dirty = false;
    try {
      const leaving = retiring.get(machineId);
      if (leaving) await leaving;
      if (signal.aborted) return;
      const version = changeVersion;
      const { name, chats, rail = [], seen, withdrawn } = await options.read(clients);
      computer = name;
      const entries = new Map<string, HubEntry>();
      const next = new Map<string, PublishedChat>();
      const candidates: { entry: HubEntry; content: HostSession; size: number }[] = [];
      const ready = new Set([...need].filter(id => (retryContentAt.get(id) ?? 0) <= Date.now()));
      const oversized = new Set<string>();
      function tooLarge(id: string) {
        console.warn("[phoneHub] Latest block exceeds the hub request limit", id);
        oversized.add(id);
        skipped++;
      }
      let proposed = 0;
      let skipped = 0;
      const deferred = new Set<string>();
      // Give last time's overflow first choice, even if the newest chat is
      // streaming. Keep the wire list in its original order.
      const rank = (chat: HubChat) => waiting.get(chat.row.id) ?? waiting.size;
      const ordered = [...chats].sort((a, b) => rank(a) - rank(b));
      for (const chat of ordered) {
        if (signal.aborted) return;
        const { id } = chat.row;
        const previous = sent.get(id);
        const include = needsContent(chat, previous, ready);
        let source = chat;
        if (include && !chat.session) {
          try {
            const session = await options.load(id, clients);
            if (!session || session.id !== id || !shareable(session, clients)) continue;
            source = { ...chat, session, saved: true };
          } catch (error) {
            console.warn("[phoneHub] Could not read saved chat", id, error);
            skipped++;
            continue;
          }
        }
        // Even a deferred summary must pass the saved session's path checks.
        if (include && proposed >= MAX_PUBLISH_BODY) deferred.add(id);
        const entry = buildEntry(source, include && !deferred.has(id), previous);
        entries.set(id, entry);
        // A history row can lack the transcript's worktree. Keep its paths
        // with the accepted content key, including on summary-only heartbeats.
        const { cwd, worktreeCwd } = (!include && previous ? previous.paths : source.session) ?? chat.row;
        next.set(id, { summary: entry.summary, contentKey: entry.contentKey, paths: { cwd, worktreeCwd } });
        if (entry.content) {
          const size = fitSnapshot(entry.content, MAX_PUBLISH_BODY);
          if (size > MAX_PUBLISH_BODY) {
            tooLarge(id);
          } else {
            candidates.push({ entry, content: entry.content, size });
            proposed += size;
          }
          delete entry.content;
        }
      }
      if (signal.aborted) return;
      const removed = await withdrawn?.([...entries.keys()]);
      if (signal.aborted) return;
      for (const id of removed ?? []) {
        entries.delete(id);
        next.delete(id);
        deferred.delete(id);
        dirty = true;
      }
      const sessions = chats.flatMap(chat => entries.get(chat.row.id) ?? []);
      const projects = projectsFor(sessions);
      const paths = lookPaths(rail, projects);
      const { looks, icons } = buildLooks(paths.slice(0, MAX_LOOKS));
      const listed = new Set(rail.map(projectKey));
      for (const look of looks) {
        if (!listed.has(projectKey(look.cwd))) look.offRail = true;
      }
      const params = {
        nodeId, name, here, projects, sessions, looks, phoneAttachments: true,
        seen: here && seen?.(paths.slice(MAX_LOOKS).filter(path => listed.has(projectKey(path)))).slice(0, MAX_SEEN),
      };
      const budget = MAX_PUBLISH_BODY - RPC_OVERHEAD - bytes(params);
      if (budget < 0) throw new Error("Chat summaries exceed the hub request limit");
      let remaining = budget;
      for (const candidate of candidates) {
        const { entry, content } = candidate;
        if (!entries.has(entry.summary.id)) continue;
        const size = fitSnapshot(content, budget, candidate.size);
        if (size > budget) {
          tooLarge(entry.summary.id);
        } else if (size > remaining) {
          deferred.add(entry.summary.id);
        } else {
          entry.content = content;
          remaining -= size;
        }
      }
      // Icons only get space left after chats. A later heartbeat can carry the rest.
      const batch: Record<string, string> = {};
      let room = Math.min(ICON_BUDGET, remaining) - ',"icons":{}'.length;
      for (const key of needIcons) {
        const data = icons.get(key);
        if (!data) continue;
        const size = key.length + data.length + 6;
        if (size > room) continue;
        batch[key] = data;
        room -= size;
      }
      // A restarted Mac can receive commands for chats already on the hub
      // before its first receipt. After that only accepted publishes change targets.
      if (version !== changeVersion) return;
      // A run can end during another chat's disk read. Only remove rows here
      // so the batch still fits and unrelated chats can always make progress.
      for (const { row, detached, session } of chats) {
        const entry = entries.get(row.id);
        const outgoing = entry?.content?.session;
        if (!entry || !outgoing?.running?.some(job => job.task)) continue;
        const original = (detached ?? session)?.modelRuns;
        const runs = options.currentRuns ? options.currentRuns(row.id) : original;
        const now = Date.now();
        const live = outgoing.running.filter(job => !job.task || runs?.some(run =>
          run.id === job.id && run.startedAt === job.startedAt && run.expiresAt > now &&
          run.task === job.task && run.route === original?.find(item => item.id === job.id)?.route));
        if (live.length === outgoing.running.length) continue;
        outgoing.running = live.length ? live : undefined;
        applyBackgroundSummary(entry.summary, live.length ? live : undefined);
        dirty = true;
      }
      const targets = new Map(looks.map(({ cwd }) => [encodeURIComponent(projectKey(cwd)), cwd]));
      for (const { id, cwd } of projects) targets.set(id, cwd);
      projectTargets ??= targets;
      commandTargets ??= next;
      if (!polling) void poll();
      lastAttempt = Date.now();
      sending = request(machineId, "node.publish", Object.keys(batch).length ? { ...params, icons: batch } : params);
      const result = await sending as PublishReceipt;
      if (signal.aborted) return;
      if (!Array.isArray(result.need)) throw new Error("Invalid publish receipt");
      sent = next;
      needIcons = new Set(Array.isArray(result.needIcons) ? result.needIcons.filter(key => icons.has(key)) : []);
      if ([...needIcons].some(key => !batch[key])) dirty = true;
      const allowed = !!here && result.clients === true;
      if (allowed !== clients) {
        clients = allowed;
        dirty = true;
      }
      commandTargets = sent;
      projectTargets = targets;
      options.onPublished?.(sent);
      waiting = new Map(ordered.filter(chat => deferred.has(chat.row.id)).map((chat, i) => [chat.row.id, i]));
      const requested = result.need.filter(id => sent.has(id));
      // A full hub may immediately evict a requested snapshot. Let other
      // chats through before trying it again. A changed key bypasses this.
      for (const id of retryContentAt.keys()) {
        if (deferred.has(id) || !requested.includes(id)) retryContentAt.delete(id);
      }
      for (const id of requested) {
        if (oversized.has(id) || (need.has(id) && entries.get(id)?.content)) {
          retryContentAt.set(id, Date.now() + HEARTBEAT);
        } else if (!need.has(id)) {
          dirty = true;
        }
      }
      if (deferred.size) dirty = true;
      need = new Set([...requested, ...deferred]);
      retryAt = delay = 0;
      lastSuccess = { lastSent: Date.now(), count: sessions.length };
      report("publish", skipped ? `Could not share ${skipped} ${skipped === 1 ? "chat" : "chats"}. Check the Mac log.` : undefined);
    } catch (error) {
      if (signal.aborted) return;
      if (!polling) void poll();
      report("publish", `Could not send chats: ${String(error)}`);
      delay = backoff(delay);
      retryAt = Date.now() + delay;
      dirty = true;
    } finally {
      publishing = false;
      schedule();
    }
  }

  function stop() {
    lifetime.abort();
    clearTimeout(timer);
    for (const retry of retryTimers) clearTimeout(retry);
  }

  /** Stops, and takes this window's chats off the hub. */
  function retire() {
    stop();
    const last: Promise<void> = Promise.allSettled([sending, retiring.get(machineId)])
      .then(() => request(machineId, "node.publish", {
        nodeId, name: computer, here, projects: [], sessions: [],
      }))
      .then(() => undefined, error => {
        console.warn("[phoneHub] Could not take the chats off the old hub", error);
      })
      .finally(() => {
        if (retiring.get(machineId) === last) retiring.delete(machineId);
      });
    retiring.set(machineId, last);
  }

  function changed() {
    dirty = true;
    schedule();
  }

  schedule();
  return { changed, stop, retire };
}
