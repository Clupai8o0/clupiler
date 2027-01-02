import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { crc32 } from "node:zlib";
import {
  SESSION_WATCH_MAX_MS,
  type CommandReceipt,
  type HostCommand,
  type HostChatRequest,
  type HostProject,
  type HostSession,
  type HostSessionSummary,
  type PublishedLook,
  type PublishReceipt,
  type SessionSync,
  type UpdateSessionCommand,
  type WindowCommand,
} from "../src/features/connections/model/protocol";
import { isClientPath } from "../src/features/sync/model/projectKeys";
import { sessionDisplayTitle, type Block } from "../src/features/sessions/model/session";
import { MAX_EARLIER } from "../src/features/phoneHub/model/earlier";
import { ICON_BUDGET, MAX_ICON_BYTES, MAX_LOOKS, MAX_SEEN, pendingApproval, RECENT_BLOCKS } from "../src/features/phoneHub/model/limits";
import { chatLine, chatRequest, chatText } from "./chat-line";
import { applyBackgroundSummary, publishedWork } from "../src/features/phoneHub/model/running";
import { WindowRequests, type ArchiveTarget, type WindowChange } from "./project-archive";
import { keepUploads, protectSession, readUpload, releaseUploads, resolveAttachments, sentFile, uploadKept } from "./attachments";
import type { HostStore } from "./store";
import { WindowImages } from "./window-images";

const ONLINE_MS = 45_000;
const ACK_MS = 15_000;
const RECEIPT_MS = 10 * 60_000;
const NO_ANSWER = "The Mac didn't answer yet; it may still run it";
const OPEN_ON_MAC = "Open it on the Mac";
const NOT_ALLOWED = "This device is no longer allowed to send this command";
const NODE_CONTENT_BYTES = 16 * 1024 * 1024;
const MIRROR_CONTENT_BYTES = 64 * 1024 * 1024;
type Params = Record<string, unknown>;
type Entry = { summary: HostSessionSummary; contentKey: string; content?: HostSession };
/** `places` are the folders the chat's content named, kept when the content isn't. */
type Row = Entry & { revision: number; places?: string[] };
/** `own` is the engine's project for the same folder (see `HostEngine.publish`). */
type NodeProject = HostProject & { own?: string };
/** A link on the rail can itself be in a hidden folder. */
type NodeLook = PublishedLook & { source?: string };
type Edit = Pick<HostSessionSummary, "id" | "projectId" | "updatedAt" | "pinned" | "muted" | "archived"> & { title?: string; at?: number };
/** Longer than a publication can be on its way. After this the window is right, also when it undid the change itself. */
const EDIT_MS = 30_000;
type NodeState = {
  nodeId: string;
  name: string;
  /** The window on this computer, which only phones need to hear of. */
  here?: boolean;
  phoneAttachments?: boolean;
  lastSeenAt: number;
  projects: NodeProject[];
  looks: NodeLook[];
  seen: string[];
  removedAt: Record<string, number>;
  /** The path `looks` has for each engine project here, as two can be one folder. */
  places: Record<string, string>;
  sessions: Map<string, Row>;
  /** Acknowledged changes the window's next snapshot hasn't caught up with yet. */
  edits?: Edit[];
};
type LocalWindow = {
  own: ReadonlyMap<string, string>;
  clients?: true;
  looks: NodeLook[];
  projects: HostProject[];
};
type Receipt = {
  nodeId: string;
  signature: string;
  /** Provisional: kept only because the window has its path. */
  uploads?: { id: string; size: number; provisional?: boolean }[];
  expires: number;
  result: CommandReceipt;
  error?: string;
};
type SavedMirror = {
  revision: number;
  archived?: Record<string, number>;
  nodes: Array<Omit<NodeState, "sessions"> & { sessions: Row[] }>;
  receipts: Receipt[];
};
type Pending = {
  receipt: Receipt;
  command: HostCommand;
  deliveries: number;
  inFlight?: boolean;
  /** False once the phone that sent it was removed. */
  wanted: () => boolean;
  answer: Promise<CommandReceipt>;
  finish: (error?: string) => void;
};
type Poll = { startedAt: number; authenticated: () => boolean; deliver: (commands: WindowCommand[]) => void; stop: () => void };

function identifier(value: unknown, label: string, max = 128): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0")) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function nodeIdOf(value: unknown): string {
  const id = identifier(value, "node ID");
  if (id.includes(":")) throw new Error("Invalid node ID");
  return id;
}

function prefix(nodeId: string, local: string): string {
  return `node:${nodeId}:${local}`;
}

function splitId(id: string) {
  const separator = id.indexOf(":", 5);
  if (!id.startsWith("node:") || separator < 6 || separator === id.length - 1) return undefined;
  return { nodeId: id.slice(5, separator), local: id.slice(separator + 1) };
}

/** `clients`: only for the window on this computer, so a client project never leaves it for another one. */
function checkPath(cwd: unknown, clients: boolean): string {
  const path = identifier(cwd, "working directory", 4096);
  if (!clients && isClientPath(path)) throw new Error("Client projects cannot be mirrored");
  return path;
}

/** What a window sends right after client projects were switched off, before it heard of it. */
export function withoutClients(params: Params): Params {
  const isClient = (...folders: unknown[]) => folders.some((folder) => typeof folder === "string" && isClientPath(folder));
  const { projects, sessions } = params as { projects: HostProject[]; sessions: unknown };
  const gone = new Set(projects.filter((project) => isClient(project?.cwd)).map(({ id }) => id));
  return {
    ...params,
    projects: projects.filter((project) => !gone.has(project?.id)),
    looks: Array.isArray(params.looks) ? params.looks.filter(look => !isClient(look?.cwd)) : undefined,
    sessions: !Array.isArray(sessions) ? sessions : (sessions as Partial<Entry>[]).filter((entry) => {
      const { summary, content } = entry ?? {};
      return !(summary && gone.has(summary.projectId)) && !isClient(
        summary?.cwd, summary?.worktreeCwd, content?.session?.cwd, content?.session?.worktreeCwd);
    }),
  };
}

export function readLooks(input: unknown, clients: boolean, saved = false): NodeLook[] {
  if (!Array.isArray(input)) return [];
  const looks: NodeLook[] = [];
  for (const item of input.slice(0, MAX_LOOKS)) {
    if (!item || typeof item.color !== "string" || !/^#[0-9a-f]{6}$/.test(item.color) ||
      typeof item.sprite !== "string" || !/^[0-9a-f]{16}$/.test(item.sprite) ||
      (item.icon !== undefined && (typeof item.icon !== "string" || !/^[0-9a-f]{64}$/.test(item.icon)))) continue;
    try {
      const cwd = checkPath(item.cwd, clients);
      const name = item.name === undefined ? undefined : identifier(item.name, "project name", 512);
      const source = saved && item.source !== undefined ? checkPath(item.source, clients) : undefined;
      looks.push({ cwd, source, name, color: item.color, sprite: item.sprite, icon: item.icon,
        offRail: item.offRail === true || undefined });
    } catch {
      // A bad label or path must not cost the window its chats.
    }
  }
  return looks;
}

function readSeen(input: unknown): string[] {
  return Array.isArray(input) ? input.slice(0, MAX_SEEN).filter(id =>
    typeof id === "string" && id.trim() && id.length <= 128 && !id.includes("\0")) : [];
}

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

function validIcon(hash: string, data: string) {
  if (data.length > Math.ceil(MAX_ICON_BYTES / 3) * 4) return false;
  const bytes = Buffer.from(data, "base64");
  if (bytes.length < 33 || bytes.length > MAX_ICON_BYTES || bytes.toString("base64") !== data ||
    !bytes.subarray(0, PNG.length).equals(PNG)) return false;
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (!width || width > 128 || !height || height > 128 || createHash("sha256").update(bytes).digest("hex") !== hash)
    return false;
  let pixels = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    const end = offset + 8 + size;
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return false;
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (type === "IDAT" && size) pixels = true;
    if (type === "IEND") return pixels && size === 0 && end + 4 === bytes.length;
    offset = end + 4;
  }
  return false;
}

function readProjects(input: unknown, clients: boolean): HostProject[] {
  if (!Array.isArray(input)) throw new Error("Invalid node projects");
  const ids = new Set<string>();
  return input.map((project) => {
    const id = identifier(project?.id, "project ID", 4096);
    if (ids.has(id)) throw new Error("Duplicate project ID");
    ids.add(id);
    return { id, name: identifier(project.name, "project name", 512), cwd: checkPath(project.cwd, clients) };
  });
}

function validEarlier(block: Block): boolean {
  const { id, role, text, attachments, image } = block ?? {};
  const file = (item: { name: string; mimeType: string; size: number } | null) => typeof item?.name === "string" &&
    typeof item.mimeType === "string" && Number.isSafeInteger(item.size);
  return [id, role, text].every(value => typeof value === "string") &&
    (attachments === undefined || (Array.isArray(attachments) &&
      attachments.every(item => file(item) && typeof item.id === "string" && typeof item.kind === "string"))) &&
    (image === undefined || (file(image) && typeof image.path === "string" &&
      (image.alt == null || typeof image.alt === "string")));
}

function checkEntry(entry: Entry, projects: Set<string>, clients: boolean): void {
  if (!entry || typeof entry !== "object") throw new Error("Invalid node session");
  const { summary, content, contentKey } = entry;
  identifier(summary?.id, "session ID");
  if (!projects.has(summary.projectId) || typeof contentKey !== "string" ||
    typeof summary.title !== "string" || typeof summary.harness !== "string" ||
    !Number.isSafeInteger(summary.updatedAt) || !["idle", "running", "interrupted"].includes(summary.status)) {
    throw new Error("Invalid node session summary");
  }
  if (summary.cwd !== undefined) checkPath(summary.cwd, clients);
  if (summary.worktreeCwd !== undefined) checkPath(summary.worktreeCwd, clients);
  if (content === undefined) return;
  const earlier = content?.session?.earlier;
  if (content?.projectId !== summary.projectId || content.session?.id !== summary.id ||
    !Array.isArray(content.session.blocks) ||
    (earlier !== undefined && (!Array.isArray(earlier) || earlier.length > MAX_EARLIER ||
      !earlier.every(validEarlier))) ||
    !content.session.blocks.slice(0, -RECENT_BLOCKS).every(pendingApproval)) {
    throw new Error("Invalid session content or too many history blocks");
  }
  checkPath(content.session.cwd, clients);
  if (content.session.worktreeCwd !== undefined) checkPath(content.session.worktreeCwd, clients);
}

/** An offline transcript cannot vouch for live work. A matching heartbeat must refill it. */
function withoutWork(row: Row): Row {
  const { background, waiting: _waiting, ...summary } = row.summary;
  if (!background && !row.content?.session.running) return row;
  const content = row.content && { ...row.content, session: { ...row.content.session, running: undefined } };
  return { ...row, summary, content, contentKey: "", revision: 0 };
}

function offlineMessage(node: NodeState): string {
  if (node.here) return "This chat needs the Clupiler window, which is closed on this computer";
  const date = new Date(node.lastSeenAt);
  const time = [date.getHours(), date.getMinutes()].map((n) => String(n).padStart(2, "0")).join(":");
  return `${node.name} is offline since ${time}`;
}

function staleTarget(command: HostCommand, row: Row | undefined): string | undefined {
  if (!row) return "Session not found on this machine";
  if ("runId" in command && (row.summary.status !== "running" ||
    (row.summary.runId ?? row.content?.runId) !== command.runId)) {
    return "This request belongs to a finished or replaced turn";
  }
}

/** Node data never goes into the host's local project or provider registries. */
export class NodeMirror {
  readonly images = new WindowImages();
  private readonly path?: string;
  private revision = 0;
  private nodes = new Map<string, NodeState>();
  private icons = new Map<string, string>();
  // Missing = never published this boot. Null = expired, a poll can revive it.
  private expiry = new Map<string, ReturnType<typeof setTimeout> | null>();
  private receipts = new Map<string, Receipt>();
  private pending = new Map<string, Pending>();
  private downloading = new Map<string, string>();
  private polls = new Map<string, Poll>();
  private requests = new WindowRequests();
  private archived: Record<string, number> = {};
  private contentSizes = new WeakMap<HostSession, number>();
  private closed = false;

  constructor(
    directory: string | undefined,
    private readonly changed: (waiting?: string[]) => void,
    private readonly parseCommand: (raw: unknown) => HostCommand,
    private readonly store?: HostStore,
    restored?: (id: string, row: { projectId: string; request?: HostChatRequest }) => void,
  ) {
    if (!directory) return;
    this.path = join(directory, "node-mirror.json");
    if (!existsSync(this.path)) return;
    try {
      const saved: SavedMirror = JSON.parse(readFileSync(this.path, "utf8"));
      if (!Number.isSafeInteger(saved.revision)) throw new Error("Invalid mirror revision");
      const nodes = new Map<string, NodeState>();
      for (const node of saved.nodes) {
        const projects = readProjects(node.projects, !!node.here)
          .map((project, index): NodeProject => ({ ...project, own: node.projects[index].own }));
        const ids = new Set(projects.map((project) => project.id));
        const sessions = new Map<string, Row>();
        for (const row of node.sessions) {
          checkEntry(row, ids, !!node.here);
          sessions.set(row.summary.id, row);
        }
        const looks = readLooks(node.looks, !!node.here, true);
        const seen = node.here ? readSeen(node.seen) : [];
        const removedAt = Object.fromEntries(seen.filter(id => Number.isSafeInteger(node.removedAt?.[id]))
          .map(id => [id, node.removedAt[id]]));
        const places = node.places ?? {};
        nodes.set(nodeIdOf(node.nodeId), { ...node, projects, sessions, looks, seen, removedAt, places });
      }
      this.receipts = new Map(saved.receipts.map((receipt) => [receipt.result.commandId, receipt]));
      this.pruneReceipts();
      this.revision = saved.revision;
      this.archived = saved.archived ?? {};
      this.nodes = nodes;
      for (const node of nodes.values()) {
        // Remember the request before settling a local window. It can
        // republish the very same turn when it reconnects after startup.
        if (restored) {
          for (const { summary } of node.sessions.values()) {
            if (!summary.needsInput) continue;
            const id = prefix(node.nodeId, summary.id);
            const pending = this.pendingChat(id);
            if (pending?.request) restored(id, pending);
          }
        }
        this.settle(node);
      }
      this.trimContent();
      // No live deadlines or queued commands survive a restart. A node must
      // publish again before a poll can keep its projects online.
    } catch (error) {
      console.error("Could not load the phone hub mirror:", error);
    }
  }

  private pruneReceipts(): void {
    for (const [id, receipt] of this.receipts) {
      if (receipt.expires <= Date.now() && !this.pending.has(id)) this.receipts.delete(id);
    }
  }

  // Content is immutable between publishes. Measure new snapshots only, then
  // evict by session activity, first within each node and then across nodes.
  private trimContent(publishing?: NodeState) {
    type Snapshot = { node: NodeState; row: Row; size: number };
    const retained: Snapshot[] = [];
    const evicted: Snapshot[] = [];
    const oldest = (a: Snapshot, b: Snapshot) => a.row.summary.updatedAt - b.row.summary.updatedAt;
    let total = 0;
    for (const node of this.nodes.values()) {
      const local: Snapshot[] = [];
      let bytes = 0;
      for (const row of node.sessions.values()) {
        if (!row.content) continue;
        let size = this.contentSizes.get(row.content);
        if (size === undefined) {
          size = Buffer.byteLength(JSON.stringify(row.content));
          this.contentSizes.set(row.content, size);
        }
        bytes += size;
        local.push({ node, row, size });
      }
      if (bytes > NODE_CONTENT_BYTES) local.sort(oldest);
      for (const item of local) {
        if (bytes > NODE_CONTENT_BYTES) {
          bytes -= item.size;
          evicted.push(item);
        } else {
          retained.push(item);
        }
      }
      total += bytes;
    }
    if (total > MIRROR_CONTENT_BYTES) {
      for (const item of retained.sort(oldest)) {
        if (total <= MIRROR_CONTENT_BYTES) break;
        total -= item.size;
        evicted.push(item);
      }
    }
    for (const { node, row } of evicted) {
      // The publishing node gets its final revisions after trimming.
      const revision = node === publishing ? row.revision : ++this.revision;
      node.sessions.set(row.summary.id, { ...row, content: undefined, revision });
    }
    return evicted;
  }

  private save(): void {
    if (!this.path) return;
    this.pruneReceipts();
    const saved: SavedMirror = {
      revision: this.revision,
      archived: this.archived,
      nodes: [...this.nodes.values()].map((node) => ({ ...node, sessions: [...node.sessions.values()].map(withoutWork) })),
      receipts: [...this.receipts.values()],
    };
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(saved), { mode: 0o600, flag: "wx" });
      renameSync(temporary, this.path);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  private online(node: NodeState): boolean {
    return this.expiry.get(node.nodeId) != null && Date.now() - node.lastSeenAt < ONLINE_MS;
  }

  private scheduleExpiry(node: NodeState): void {
    const { nodeId } = node;
    const previous = this.expiry.get(nodeId);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      this.expiry.set(nodeId, null);
      this.changed(this.settle(this.nodes.get(nodeId)));
    }, Math.max(0, node.lastSeenAt + ONLINE_MS - Date.now()));
    timer.unref?.();
    this.expiry.set(nodeId, timer);
  }

  /** Turns end with the window they ran in. Another computer that is out of
   * reach may well go on, so there the last known state stays. */
  private settle(node: NodeState | undefined): string[] {
    const waiting: string[] = [];
    if (!node) return waiting;
    for (const [id, row] of node.sessions) {
      const quiet = withoutWork(row);
      const { summary } = quiet;
      const interrupt = node.here && (summary.status === "running" || summary.needsInput);
      if (!interrupt && quiet === row && row.revision !== 0) continue;
      if (interrupt && summary.needsInput) waiting.push(prefix(node.nodeId, id));
      node.sessions.set(id, {
        ...quiet,
        summary: interrupt ? { ...summary, status: "interrupted", runId: null, needsInput: false } : summary,
        revision: ++this.revision,
      });
    }
    return waiting;
  }

  publish(params: Params, local?: LocalWindow): PublishReceipt {
    if (this.closed) throw new Error("Host is stopping");
    const { own, clients = false } = local ?? {};
    const nodeId = nodeIdOf(params.nodeId);
    const name = identifier(params.name || "Mac", "node name", 256);
    const projects = readProjects(params.projects, clients).map((project): NodeProject => ({ ...project, own: own?.get(project.id) }));
    const ids = new Set(projects.map((project) => project.id));
    if (!Array.isArray(params.sessions) || params.sessions.length > 200) {
      throw new Error("A node can publish up to 200 sessions");
    }
    const previous = this.nodes.get(nodeId);
    const sessions = new Map<string, Row>();
    const edits: Edit[] = [];
    for (const entry of params.sessions as Entry[]) {
      checkEntry(entry, ids, clients);
      const { contentKey } = entry;
      const { background, waiting: _waiting, ...fields } = entry.summary;
      const summary: HostSessionSummary = fields;
      const id = summary.id;
      if (sessions.has(id)) throw new Error("Duplicate session ID");
      const old = previous?.sessions.get(id);
      const matches = old?.contentKey === contentKey && old.summary.projectId === summary.projectId;
      let content = matches ? old.content : undefined;
      if (entry.content) {
        const { jobs: _jobs, modelRuns: _runs, running, ...session } = entry.content.session;
        content = { ...entry.content, session: { ...session, running: publishedWork(running) } };
      }
      // Prefer the validated rows, even for a publisher predating the count.
      if (content?.session.running?.length) {
        applyBackgroundSummary(summary, content.session.running);
      } else if (!content && typeof background === "number" && Number.isSafeInteger(background) && background > 0) {
        summary.background = Math.min(50, background);
        if (entry.summary.waiting === true) summary.waiting = true;
      } else {
        applyBackgroundSummary(summary, undefined);
      }
      const places = entry.content
        ? [entry.content.session.cwd, entry.content.session.worktreeCwd].filter((cwd): cwd is string => !!cwd)
        : old?.places;
      const row = { summary, contentKey, content, revision: 0, places };
      // Once the window has confirmed an edit, a delayed earlier publication
      // can still carry its old title or pin. Always recheck the incoming paths.
      if (old && old.summary.projectId === summary.projectId && summary.updatedAt < old.summary.updatedAt) {
        const { updatedAt, title, pinned, muted } = old.summary;
        row.summary = { ...summary, updatedAt, title, pinned, muted };
      }
      const edit = previous?.edits?.find(item =>
        item.id === id && item.projectId === summary.projectId && Date.now() - (item.at ?? 0) < EDIT_MS);
      // A missing row confirms an archive. A later restore can have the same
      // timestamp, since pinning and archiving don't touch the transcript.
      if (edit && summary.updatedAt <= edit.updatedAt) {
        if (edit.archived) {
          edits.push(edit);
          continue;
        }
        const pending: Edit = { id, projectId: summary.projectId, updatedAt: edit.updatedAt, at: edit.at };
        const older = summary.updatedAt < edit.updatedAt;
        if (edit.title !== undefined && (older || (edit.title !== summary.title &&
          edit.title !== sessionDisplayTitle(summary.title, summary.harness)))) pending.title = edit.title;
        if (edit.pinned !== undefined && (older || edit.pinned !== !!summary.pinned)) pending.pinned = edit.pinned;
        if (edit.muted !== undefined && (older || edit.muted !== !!summary.muted)) pending.muted = edit.muted;
        if (pending.title !== undefined || pending.pinned !== undefined || pending.muted !== undefined) edits.push(pending);
        if (pending.title !== undefined) row.summary = { ...row.summary, title: pending.title };
        if (pending.pinned !== undefined) row.summary = { ...row.summary, pinned: pending.pinned };
        if (pending.muted !== undefined) row.summary = { ...row.summary, muted: pending.muted };
        row.summary = { ...row.summary, updatedAt: edit.updatedAt };
      }
      sessions.set(id, row);
    }
    const looks = local?.looks ?? readLooks(params.looks, false);
    const seen = local && Array.isArray(params.looks) ? readSeen(params.seen) : [];
    const folders = new Set(looks.filter(look => !look.offRail).map(look => look.cwd));
    const now = Date.now();
    const removedAt: Record<string, number> = {};
    const places: Record<string, string> = {};
    for (const { id, cwd } of local?.projects ?? []) {
      if (looks.some(look => look.cwd === cwd)) places[id] = cwd;
      if (seen.includes(id) && !folders.has(cwd)) removedAt[id] = previous?.removedAt[id] ?? this.archived[id] ?? now;
    }
    const changed = !previous || !this.online(previous) || previous.name !== name ||
      !isDeepStrictEqual(previous.looks, looks) || !isDeepStrictEqual(previous.removedAt, removedAt) ||
      !isDeepStrictEqual(previous.places, places) ||
      !isDeepStrictEqual(previous.projects, projects) || previous.sessions.size !== sessions.size;
    const node: NodeState = { nodeId, name, here: own && true, projects, sessions, looks, seen, removedAt, places, lastSeenAt: now };
    if (edits.length) node.edits = edits;
    node.phoneAttachments = params.phoneAttachments === true;
    // Only commands that haven't left the hub can be withdrawn. A cancel or
    // decision for an older run must never reach a replacement turn.
    const withdrawn: Pending[] = [];
    for (const pending of this.pending.values()) {
      const { command, receipt } = pending;
      if (receipt.nodeId !== nodeId || pending.deliveries || !("sessionId" in command)) continue;
      const error = staleTarget(command, sessions.get(command.sessionId));
      if (error) {
        receipt.error = error;
        withdrawn.push(pending);
      }
    }
    const oldRevision = this.revision;
    // A restored rail entry supersedes a phone archive. An off-rail chat,
    // or another machine with the same folder name, does not.
    const beforeArchive = this.archived;
    this.archived = { ...beforeArchive };
    for (const { id, cwd } of local?.projects ?? []) {
      if (folders.has(cwd)) delete this.archived[id];
    }
    const rail = new Set(looks.filter(look => !look.offRail).map(look => look.source ?? look.cwd));
    for (const project of projects) {
      if (rail.has(project.cwd)) {
        delete this.archived[project.own ?? prefix(nodeId, project.id)];
      }
    }
    // A row names its project by `own`, so a change there is a change to the row.
    const ownOf = (state?: NodeState) => new Map(state?.projects.map((project) => [project.id, project.own]));
    const [ownBefore, ownNow] = [ownOf(previous), ownOf(node)];
    const waiting: string[] = [];
    let retained = 0;
    this.nodes.set(nodeId, node);
    let evicted: { node: NodeState; row: Row }[] = [];
    try {
      evicted = this.trimContent(node);
      for (const [id, row] of sessions) {
        const old = previous?.sessions.get(id);
        if (old) retained++;
        const same = old?.contentKey === row.contentKey && isDeepStrictEqual(old.summary, row.summary) &&
          isDeepStrictEqual(old.content, row.content) &&
          ownBefore.get(row.summary.projectId) === ownNow.get(row.summary.projectId);
        if (same) sessions.set(id, old);
        else {
          row.revision = ++this.revision;
          // On startup settle() marked a saved local request as interrupted.
          if (row.summary.needsInput || old?.summary.needsInput || old?.summary.status === "interrupted") {
            waiting.push(prefix(nodeId, id));
          }
        }
      }
      this.save();
    } catch (error) {
      for (const { node, row } of evicted) node.sessions.set(row.summary.id, row);
      for (const pending of withdrawn) pending.receipt.error = NO_ANSWER;
      this.revision = oldRevision;
      this.archived = beforeArchive;
      if (previous) this.nodes.set(nodeId, previous);
      else this.nodes.delete(nodeId);
      throw error;
    }
    for (const pending of withdrawn) pending.finish(pending.receipt.error);
    if (previous && retained < previous.sessions.size) {
      for (const [id, row] of previous.sessions) {
        if ((row.summary.needsInput || row.summary.status === "interrupted") && !sessions.has(id)) waiting.push(prefix(nodeId, id));
      }
    }
    for (const item of evicted) {
      if (item.node !== node && item.row.summary.needsInput) waiting.push(prefix(item.node.nodeId, item.row.summary.id));
    }
    this.scheduleExpiry(node);
    const before = this.icons.size;
    const needIcons = this.receiveIcons(looks, params.icons);
    if (changed || this.revision !== oldRevision || before !== this.icons.size ||
      !isDeepStrictEqual(beforeArchive, this.archived)) this.changed(waiting);
    const need = [...sessions.values()].filter(row => !row.content).map(row => row.summary.id);
    return needIcons.length ? { need, needIcons } : { need };
  }

  private receiveIcons(looks: PublishedLook[], input: unknown): string[] {
    const named = new Set<string>();
    for (const node of this.nodes.values()) {
      for (const { icon } of node.looks) if (icon) named.add(icon);
    }
    for (const key of this.icons.keys()) if (!named.has(key)) this.icons.delete(key);
    const offered = input && typeof input === "object" && !Array.isArray(input) ? input as Params : {};
    const missing = new Set<string>();
    let room = ICON_BUDGET;
    for (const { icon } of looks) {
      if (!icon || this.icons.has(icon) || missing.has(icon)) continue;
      const data = offered[icon];
      if (typeof data === "string" && data.length <= room && validIcon(icon, data)) {
        this.icons.set(icon, data);
        room -= data.length;
      } else {
        missing.add(icon);
      }
    }
    return [...missing];
  }

  private get localWindow() {
    let latest: NodeState | undefined;
    for (const node of this.nodes.values()) {
      if (node.here && (!latest || node.lastSeenAt >= latest.lastSeenAt)) latest = node;
    }
    return latest;
  }

  get removedAt(): Readonly<Record<string, number>> {
    const removed = { ...this.localWindow?.removedAt };
    for (const [id, at] of Object.entries(this.archived)) removed[id] = Math.max(removed[id] ?? 0, at);
    return removed;
  }

  /** Hot path for transcript updates: no copy of the full list. */
  removalTime(id: string): number | undefined {
    const local = this.localWindow?.removedAt[id];
    const phone = this.archived[id];
    return local === undefined ? phone : Math.max(local, phone ?? 0);
  }

  markArchived(id: string) {
    const before = this.archived;
    this.archived = { ...before, [id]: Date.now() };
    try {
      this.save();
    } catch (error) {
      this.archived = before;
      throw error;
    }
    this.changed();
  }

  archiveTarget({ id, cwd }: HostProject, windowOnly: boolean): ArchiveTarget | undefined {
    const key = splitId(id);
    let target: (ArchiveTarget & { lastSeenAt: number }) | undefined;
    for (const node of this.nodes.values()) {
      if (key ? key.nodeId !== node.nodeId : !node.here) continue;
      const project = node.projects.find(p => key ? p.id === key.local && !p.own : p.own === id);
      if (key && !project) continue;
      const look = node.looks.find(item => item.cwd === (key ? project?.cwd : node.places[id] ?? cwd));
      // Only a window project or a rail entry requires the window. An engine
      // project can have an old off-rail chat in a window too.
      const folder = look && !look.offRail ? look.source ?? look.cwd
        : key || windowOnly || !look ? project?.cwd : undefined;
      if (!folder || (target && node.lastSeenAt < target.lastSeenAt)) continue;
      const projectId = project?.cwd === folder ? project.id : encodeURIComponent(folder);
      target = { nodeId: node.nodeId, projectId, folder, online: this.online(node), lastSeenAt: node.lastSeenAt };
    }
    return target;
  }

  requestChange(nodeId: string, change: WindowChange, open: string, check: () => string | undefined) {
    const answer = this.requests.request(nodeId, change, open, check, ACK_MS);
    const poll = this.polls.get(nodeId);
    if (poll?.authenticated()) poll.deliver(this.takeCommands(nodeId));
    return answer;
  }

  async updateSession(id: string, projectId: string, patch: UpdateSessionCommand["patch"] | { archived: false }, allowed: () => boolean) {
    const missing = "Session not found on this machine";
    const key = splitId(id);
    const first = key && this.nodes.get(key.nodeId);
    if (!first || !key) throw new Error(missing);
    const { nodeId, local } = key;
    const open = `Open Clupiler on ${first.name} to change this chat`;
    const target = () => {
      const node = this.nodes.get(nodeId);
      const row = node?.sessions.get(local);
      const project = node?.projects.find(item => item.id === row?.summary.projectId);
      if (node && row && !row.summary.archived && project &&
        (project.own ?? prefix(nodeId, project.id)) === projectId) return { node, row };
    };
    const check = () => {
      const current = target();
      if (!current || !allowed()) return missing;
      if (!this.online(current.node)) return open;
      if ("archived" in patch && patch.archived && current.row.summary.status === "running") {
        return "This chat is still running. Stop it first";
      }
    };
    const error = check();
    if (error) throw new Error(error);
    if ("archived" in patch && !patch.archived) throw new Error("Restore this chat on the Mac");
    await this.requestChange(nodeId, { type: "updateSession", sessionId: local, patch }, open, check);
    const current = target();
    if (!current) return;
    const { node, row } = current;
    const { summary } = row;
    const previous = node.edits ?? [];
    const edit = { ...previous.find(item => item.id === local), id: local,
      projectId: summary.projectId, updatedAt: summary.updatedAt, at: Date.now(), ...patch };
    node.edits = [...previous.filter(item => item.id !== local), edit];
    if ("archived" in patch) node.sessions.delete(local);
    else node.sessions.set(local, { ...row, summary: { ...summary, ...patch }, revision: ++this.revision });
    try {
      this.save();
    } catch (error) {
      node.sessions.set(local, row);
      node.edits = previous;
      throw error;
    }
    this.changed(summary.needsInput ? [id] : undefined);
  }

  lookFor(id: string, cwd?: string) {
    const key = splitId(id);
    const node = key ? this.nodes.get(key.nodeId) : this.localWindow;
    if (!key) cwd = node?.places[id] ?? cwd;
    else cwd = node?.projects.find(project => project.id === key.local && !project.own)?.cwd;
    return node?.looks.find(look => look.cwd === cwd);
  }

  icon(id: string, icon: string, cwd?: string) {
    const key = splitId(id);
    // The same answer as for a hidden one, so guessing doesn't show which exist.
    if (key && !this.nodes.get(key.nodeId)?.projects.some(project => project.id === key.local && !project.own))
      throw new Error("Project not found on this machine");
    const look = this.lookFor(id, cwd);
    if (look?.icon !== icon) return { data: null };
    return { data: this.icons.get(icon) ?? null, folders: look.source ? [look.cwd, look.source] : [look.cwd] };
  }

  /** With `here`, also what the window on this computer has open and the
   * engine has no project of its own for. */
  projects(here = false) {
    return [...this.nodes.values()].filter((node) => here || !node.here).flatMap((node) => {
      const machine = { id: node.nodeId, name: node.name, online: this.online(node), lastSeenAt: node.lastSeenAt };
      return node.projects.filter((project) => !project.own && (!here || !this.archived[prefix(node.nodeId, project.id)]))
        .map(({ own: _own, ...project }) => ({ ...project, id: prefix(node.nodeId, project.id), machine }));
    });
  }

  /** The chats of the window on this computer in one of the engine's projects. */
  windowSummaries(projectId: string): HostSessionSummary[] {
    return [...this.nodes.values()].flatMap((node) => {
      const ids = new Set(node.projects.filter((project) => project.own === projectId).map((project) => project.id));
      return ids.size ? this.rowsOf(node, projectId, (summary) => ids.has(summary.projectId)) : [];
    });
  }

  /** All chats of the window on this computer, also those in folders the engine doesn't have. */
  windowChats(): HostSessionSummary[] {
    return [...this.nodes.values()].filter((node) => node.here)
      .flatMap((node) => [...node.sessions.values()].map(({ summary }) => summary));
  }

  private rowsOf(node: NodeState, projectId: string, takes: (summary: HostSessionSummary) => boolean): HostSessionSummary[] {
    return [...node.sessions.values()].filter(({ summary }) => takes(summary))
      .map(({ summary, revision }) => ({ ...summary, id: prefix(node.nodeId, summary.id), projectId, revision }));
  }

  summaries(projectId: string): HostSessionSummary[] {
    const key = splitId(projectId);
    const node = key && this.nodes.get(key.nodeId);
    const project = node?.projects.find((item) => item.id === key?.local);
    if (!node || !project) throw new Error("Project not found on this machine");
    return this.rowsOf(node, projectId, (summary) => summary.projectId === project.id)
      .map((summary) => ({ ...summary, repo: summary.repo ?? project.name }));
  }

  /** Every chat that isn't archived, with the ids `projects`, `summaries` and
   * `windowSummaries` give them. With `here`, also this computer's window. */
  recentSummaries(here: boolean): HostSessionSummary[] {
    return [...this.nodes.values()].filter((node) => here || !node.here).flatMap((node) =>
      [...node.sessions.values()].filter(({ summary }) => !summary.archived).map(({ summary, revision, content }) => ({
        ...summary,
        id: prefix(node.nodeId, summary.id),
        projectId: node.projects.find(({ id }) => id === summary.projectId)?.own ?? prefix(node.nodeId, summary.projectId),
        revision,
        // Never what the node says: a card is answered from these.
        line: content && chatLine(content.session, summary.status === "running"),
        request: content && chatRequest(content.session, summary.runId ?? null),
      })));
  }

  /** Whether this project or chat is of the window on this computer. Only phones get its ids, so a computer that asks for
   * one has them from somewhere else. */
  isHere(id: unknown): boolean {
    const key = typeof id === "string" ? splitId(id) : undefined;
    return !!key && !!this.nodes.get(key.nodeId)?.here;
  }

  /** The folders behind a project or chat, for what a phone may see. */
  folders({ projectId, sessionId }: { projectId?: string; sessionId?: string }): string[] {
    const key = splitId(projectId ?? sessionId ?? "");
    const node = key && this.nodes.get(key.nodeId);
    if (!node) return [];
    if (projectId !== undefined) return node.projects.filter(({ id }) => id === key.local).map(({ cwd }) => cwd);
    const row = node.sessions.get(key.local);
    if (!row) return [];
    const { summary, content, places = [] } = row;
    return [
      node.projects.find(({ id }) => id === summary.projectId)?.cwd,
      summary.cwd, summary.worktreeCwd, content?.session.cwd, content?.session.worktreeCwd, ...places,
    ].filter((folder): folder is string => !!folder);
  }

  private row(id: string): Row | undefined {
    const key = splitId(id);
    return key && this.nodes.get(key.nodeId)?.sessions.get(key.local);
  }

  /** As in recentSummaries, only the actual content can vouch for a request. */
  pendingChat(id: string) {
    const key = splitId(id);
    if (!key) return;
    const node = this.nodes.get(key.nodeId);
    const row = node?.sessions.get(key.local);
    if (!node || !row?.content || !row.summary.needsInput || row.summary.archived) return;
    const { summary, content } = row;
    if (content.runId != null && content.runId !== summary.runId) return;
    const projectId = node.projects.find(project => project.id === summary.projectId)?.own ?? prefix(node.nodeId, summary.projectId);
    try {
      return { projectId, muted: summary.muted, request: chatRequest(content.session, summary.runId ?? null) };
    } catch {
      // A partial or malformed transcript cannot establish a pending request.
      return;
    }
  }

  revisionOf(id: string): number | undefined {
    return this.row(id)?.revision;
  }

  chatText(id: string) {
    const session = this.row(id)?.content?.session;
    return session ? chatText(session) : "";
  }

  /** Use the same project id the phone got, including a window mapped to a local project. */
  assetSession(id: string) {
    const snapshot = this.sync(id);
    if (snapshot.kind === "snapshot") {
      const { projectId, session } = snapshot.value;
      return { projectId, blocks: session.earlier ? session.blocks.concat(session.earlier) : session.blocks };
    }
  }

  async fileSession(id: string, fileId: unknown) {
    const key = splitId(id);
    const node = key && this.nodes.get(key.nodeId);
    const session = this.row(id)?.content?.session;
    if (!key || !node || !session) throw new Error("Attachment not found");
    const file = sentFile(session, fileId);
    if (this.store && node.phoneAttachments && this.online(node)) {
      await this.images.ensure(this.store, key.nodeId, { sessionId: key.local, id: file.id }, file.size, () => {
        const poll = this.polls.get(key.nodeId);
        if (poll?.authenticated()) poll.deliver([]);
      });
      const latest = this.row(id)?.content?.session;
      if (!latest) throw new Error("Attachment not found");
      return latest;
    }
    return session;
  }

  protectUploads(expired: Set<string>) {
    for (const node of this.nodes.values()) {
      for (const row of node.sessions.values()) {
        if (row.content) protectSession(row.content.session, expired);
      }
    }
    this.pruneReceipts();
    for (const { uploads } of this.receipts.values()) {
      for (const file of uploads ?? []) expired.delete(file.id.toLowerCase());
    }
    for (const { command, deliveries } of this.pending.values()) {
      if (!deliveries && command.type === "send") {
        for (const file of command.attachments ?? []) expired.delete(file.id.toLowerCase());
      }
    }
  }

  attachment(params: Params) {
    const nodeId = nodeIdOf(params.nodeId);
    const pending = this.pending.get(identifier(params.commandId, "command ID"));
    const command = pending?.command;
    const file = command?.type === "send" && command.attachments?.find(item => item.id === params.id);
    if (!this.store || !file || pending?.receipt.nodeId !== nodeId || !pending.deliveries || !pending.wanted()) {
      throw new Error("This file is unavailable for this message.");
    }
    if (this.nodes.get(nodeId)?.here) {
      const [local] = resolveAttachments(this.store, [file]);
      // The window saves this path before it acknowledges. A crash in between
      // must not let the cleanup delete a file that its message points at.
      const upload = pending.receipt.uploads?.find(({ id }) => id === file.id);
      if (upload && !uploadKept(this.store, file.id)) {
        upload.provisional = true;
        keepUploads(this.store, [file]);
      }
      return { path: local.path, size: file.size };
    }
    return readUpload(this.store, file, params.offset);
  }

  sync(id: string, known?: number): SessionSync {
    const key = splitId(id);
    const row = this.row(id);
    if (!key || !row) throw new Error("Session not found on this machine");
    const { revision, summary, content } = row;
    if (known === revision) return { kind: "unchanged", revision };
    const projectId = this.nodes.get(key.nodeId)?.projects.find(({ id }) => id === summary.projectId)?.own ??
      prefix(key.nodeId, summary.projectId);
    if (!content) {
      // Between need[] and the follow-up publish, never show a stale approval.
      // Filling the blocks assigns another revision and wakes this viewer.
      return { kind: "snapshot", value: {
        projectId, revision, status: summary.status, updatedAt: summary.updatedAt, runId: summary.runId, pinned: summary.pinned,
        session: {
          id, title: summary.title, harness: summary.harness, cwd: summary.cwd ?? "", blocks: [],
          model: summary.model ?? "", runtimeMode: summary.runtimeMode ?? "supervised", modelSettings: {},
        },
      } };
    }
    const { jobs: _legacy, modelRuns: _runs, running, ...session } = content.session;
    return { kind: "snapshot", value: {
      ...content, status: summary.status, runId: summary.runId, projectId, revision, pinned: summary.pinned,
      session: { ...session, id, title: summary.title, running: publishedWork(running) },
    } };
  }

  // A poll can finish after its publisher stopped. Allow one more delivery
  // while the receipt is outstanding. The Mac deduplicates by command id.
  private takeCommands(nodeId: string): WindowCommand[] {
    const commands: WindowCommand[] = this.requests.take(nodeId, this.polls.get(nodeId)?.startedAt);
    for (const pending of this.pending.values()) {
      if (pending.receipt.nodeId !== nodeId || pending.deliveries >= 2 || pending.inFlight) continue;
      const { command, receipt } = pending;
      // Keep later actions here, where their deadlines can still cancel them.
      if (!pending.deliveries && this.downloading.has(receipt.result.sessionId)) continue;
      if (!pending.wanted()) {
        if (!pending.deliveries) pending.receipt.error = NOT_ALLOWED;
        pending.finish(pending.receipt.error);
        continue;
      }
      // Only a delivered file send can receive a late acceptance. Keep its
      // reservation as long as an abandoned upload, including across restarts.
      if (!pending.deliveries && command.type === "send" && command.attachments?.length) {
        receipt.uploads = command.attachments.map(({ id, size }) => ({ id, size }));
        receipt.expires = Date.now() + 86_400_000;
        try {
          this.save();
        } catch {
          this.receipts.delete(command.commandId);
          pending.finish("Could not save the file send. Try again.");
          continue;
        }
        this.downloading.set(receipt.result.sessionId, command.commandId);
      }
      commands.push(command);
      pending.deliveries++;
    }
    return commands;
  }

  async commands(
    params: Params,
    signal: AbortSignal,
    authenticated: () => boolean,
  ): Promise<{ commands: WindowCommand[] }> {
    if (this.closed) throw new Error("Host is stopping");
    signal.throwIfAborted();
    const nodeId = nodeIdOf(params.nodeId);
    const timeout = params.timeoutMs ?? SESSION_WATCH_MAX_MS;
    if (typeof timeout !== "number" || !Number.isFinite(timeout)) throw new Error("Invalid command timeout");
    const node = this.nodes.get(nodeId);
    // Until the first publish this boot, keep the persisted offline time.
    if (node && this.expiry.has(nodeId)) {
      const online = this.online(node);
      const lastSeenAt = node.lastSeenAt;
      node.lastSeenAt = Date.now();
      try {
        this.save();
      } catch (error) {
        node.lastSeenAt = lastSeenAt;
        throw error;
      }
      this.scheduleExpiry(node);
      if (online !== this.online(node)) this.changed();
    }
    this.polls.get(nodeId)?.deliver([]);
    // Keep the second delivery for a replacement window. This also applies
    // if a different command wakes this poll while a file is downloading.
    const inFlight = new Set(Array.isArray(params.inFlight) ? params.inFlight : []);
    for (const [id, pending] of this.pending) {
      if (pending.receipt.nodeId === nodeId && pending.deliveries) pending.inFlight = inFlight.has(id);
    }
    // The Mac can still be saving a file after a timeout or hub restart.
    // A replacement publisher no longer reports that work.
    for (const [session, id] of this.downloading) {
      if (splitId(session)?.nodeId === nodeId && !this.pending.has(id)) this.downloading.delete(session);
    }
    for (const id of inFlight) {
      const receipt = this.receipts.get(id);
      if (receipt?.nodeId === nodeId && receipt.uploads?.length) this.downloading.set(receipt.result.sessionId, id);
    }
    const commands = this.takeCommands(nodeId);
    if (commands.length || timeout <= 0 || this.images.has(nodeId)) return { commands };
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        if (this.polls.get(nodeId) === poll) this.polls.delete(nodeId);
      };
      const abort = () => {
        cleanup();
        reject(signal.reason);
      };
      const poll: Poll = {
        startedAt: performance.now(),
        authenticated,
        deliver: (commands) => {
          cleanup();
          resolve({ commands });
        },
        stop: () => {
          cleanup();
          reject(new Error("Host is stopping"));
        },
      };
      const timer = setTimeout(() => poll.deliver([]), Math.min(timeout, SESSION_WATCH_MAX_MS));
      this.polls.set(nodeId, poll);
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  async dispatch(params: Params, wanted: () => boolean = () => true): Promise<CommandReceipt> {
    if (this.closed) throw new Error("Host is stopping");
    if (!["send", "sendQueued", "moveQueued", "removeQueued", "editQueued", "cancel", "approve", "answer"].includes(String(params.type))) throw new Error(OPEN_ON_MAC);
    const sessionId = String(params.sessionId);
    const key = splitId(sessionId);
    if (!key) throw new Error("Invalid node session ID");
    const { nodeId, local } = key;
    const command = this.parseCommand({ ...params, sessionId: local });
    const { commandId } = command;
    const signature = createHash("sha256").update(JSON.stringify([nodeId, command])).digest("hex");
    const files = command.type === "send" ? command.attachments : undefined;
    // A phone may restore a draft after the mirror's short retry window.
    // Acknowledged file sends have the same durable receipts as engine chats.
    const accepted = files?.length && this.store?.receipt(commandId, signature);
    if (accepted) return accepted;
    this.pruneReceipts();
    const recorded = this.receipts.get(commandId);
    if (recorded) {
      if (recorded.signature !== signature) throw new Error("Command ID already used for another command");
      const pending = this.pending.get(commandId);
      if (pending) return pending.answer;
      if (recorded.error) throw new Error(recorded.error);
      return recorded.result;
    }
    const node = this.nodes.get(nodeId);
    const row = node?.sessions.get(local);
    if (!node || !row) throw new Error("Session not found on this machine");
    if (!this.online(node)) throw new Error(offlineMessage(node));
    const stale = staleTarget(command, row);
    if (stale) throw new Error(stale);
    if (files?.length) {
      if (!node.phoneAttachments || !this.store) {
        throw new Error(`Update Clupiler on ${node.name} to send files from the phone`);
      }
      resolveAttachments(this.store, files);
    }

    // Record the uncertain outcome before delivery. A crash after a Mac has
    // acted must not cause an automatic retry to send the command twice.
    const receipt: Receipt = {
      nodeId, signature, expires: Date.now() + RECEIPT_MS, error: NO_ANSWER,
      result: { commandId, sessionId, revision: row.revision },
    };
    this.receipts.set(commandId, receipt);
    try {
      // File reservations are written on first delivery in takeCommands.
      if (!files?.length) this.save();
    } catch (error) {
      this.receipts.delete(commandId);
      throw error;
    }
    let finish!: Pending["finish"];
    const answer = new Promise<CommandReceipt>((resolve, reject) => {
      const timer = setTimeout(() => finish(NO_ANSWER), files?.length ? 5 * 60_000 : ACK_MS);
      finish = (error) => {
        clearTimeout(timer);
        this.pending.delete(commandId);
        this.releaseDownload(receipt);
        if (error) reject(new Error(error));
        else resolve(receipt.result);
      };
    });
    this.pending.set(commandId, { receipt, command, deliveries: 0, wanted, answer, finish });
    // A credential may have been revoked while the request was waiting.
    const poll = this.polls.get(nodeId);
    if (poll) poll.deliver(poll.authenticated() ? this.takeCommands(nodeId) : []);
    return answer;
  }

  private releaseDownload({ result: { sessionId, commandId }, nodeId }: Receipt) {
    if (this.downloading.get(sessionId) === commandId) {
      this.downloading.delete(sessionId);
      this.polls.get(nodeId)?.deliver([]);
    }
  }

  ack(params: Params): { ok: true } {
    if (this.closed) throw new Error("Host is stopping");
    const nodeId = nodeIdOf(params.nodeId);
    const commandId = identifier(params.commandId, "command ID");
    const receipt = params.receipt as Params;
    if (typeof receipt?.accepted !== "boolean" ||
      (receipt.error !== undefined && typeof receipt.error !== "string")) {
      throw new Error("Invalid command receipt");
    }
    if (this.requests.ack(nodeId, commandId, receipt.accepted ? undefined : String(receipt.error || OPEN_ON_MAC))) {
      return { ok: true };
    }
    this.pruneReceipts();
    const record = this.receipts.get(commandId);
    if (!record || record.nodeId !== nodeId) throw new Error("Unknown node command");
    const pending = this.pending.get(commandId);
    // The phone may have stopped waiting (or the hub restarted) while the Mac
    // was saving the files. Its decision still settles the original send.
    if (pending || (record.uploads?.length && record.error === NO_ANSWER)) {
      if (pending && !pending.deliveries) throw new Error("Command has not been delivered");
      const previous = { ...record };
      record.error = receipt.accepted ? undefined : String(receipt.error || OPEN_ON_MAC);
      record.expires = Date.now() + RECEIPT_MS;
      record.result = { ...record.result, revision: this.revisionOf(record.result.sessionId) ?? record.result.revision };
      try {
        if (receipt.accepted && this.store && record.uploads?.length) {
          keepUploads(this.store, record.uploads);
          if (!this.store.receipt(commandId, record.signature)) this.store.recordReceipt(record.signature, record.result);
        }
        const refused = receipt.accepted ? [] : record.uploads?.filter(file => file.provisional) ?? [];
        delete record.uploads;
        this.save();
        if (this.store) releaseUploads(this.store, refused);
      } catch (error) {
        Object.assign(record, previous);
        throw error;
      }
      if (pending) pending.finish(record.error);
      else this.releaseDownload(record);
    }
    return { ok: true };
  }

  close(): void {
    this.images.close();
    this.closed = true;
    this.requests.close();
    for (const timer of this.expiry.values()) {
      if (timer) clearTimeout(timer);
    }
    this.expiry.clear();
    for (const poll of this.polls.values()) poll.stop();
    for (const pending of this.pending.values()) pending.finish(NO_ANSWER);
  }
}
