import { randomUUID } from "node:crypto";
import type { ArchiveProjectCommand, HostProject, UpdateSessionCommand } from "../src/features/connections/model/protocol";
import { PhoneAccess } from "./access";
import type { HostEngine } from "./engine";
import type { HostDevice } from "./store";

const RUNNING = "A chat is still running in this project";

/** The id and spelling of the folder on the publishing window, never a phone-supplied path. */
export type ArchiveTarget = { nodeId: string; projectId: string; folder: string; online: boolean };

export async function archivePhoneProject(
  engine: HostEngine,
  project: HostProject & { machine: { name: string } },
  rights: () => HostDevice["rights"],
  pending: Map<string, Promise<void>>,
) {
  const { store, mirror } = engine;
  const { id, cwd } = project;
  const remote = id.startsWith("node:");
  const target = mirror.archiveTarget(project, !remote && store.isWindowProject(id));
  const allowed = () => {
    const now = rights();
    if (!now?.includes("chat")) return false;
    const access = new PhoneAccess(store, mirror, now);
    return !access.hides(cwd) && (!target || !access.hides(target.folder));
  };
  if (!allowed()) return;
  // Two phones can confirm the same row before the first receipt arrives.
  const inFlight = pending.get(id);
  if (inFlight) return inFlight;
  const open = `Open Clupiler on ${project.machine.name} to archive this project`;
  if (target && !target.online) throw new Error(open);
  const busy = () => (remote ? mirror.summaries(id) : [...store.summaries(id), ...mirror.windowSummaries(id)])
    .some(chat => chat.status === "running");
  if (busy()) throw new Error(RUNNING);
  if (!target && (remote || store.isWindowProject(id))) throw new Error(open);
  const archive = async () => {
    if (target) await mirror.requestChange(target.nodeId, { type: "archiveProject", projectId: target.projectId }, open, () => {
      const latest = mirror.archiveTarget(project, !remote && store.isWindowProject(id));
      if (!allowed() || !latest?.online || latest.nodeId !== target.nodeId ||
        latest.projectId !== target.projectId || latest.folder !== target.folder) return open;
      return busy() ? RUNNING : undefined;
    });
    mirror.markArchived(id);
  };
  // A new engine turn must not start between the idle check and the Mac's answer.
  const answer = remote ? archive() : engine.withIdleProject(id, archive);
  pending.set(id, answer);
  try {
    await answer;
  } finally {
    pending.delete(id);
  }
}

export type WindowChange = Omit<ArchiveProjectCommand, "commandId" | "expiresAfterPollMs"> |
  Omit<UpdateSessionCommand, "commandId" | "expiresAfterPollMs">;

type Pending = {
  nodeId: string;
  change: WindowChange;
  expiresAt: number;
  check: () => string | undefined;
  delivered: boolean;
  finish: (error?: string) => void;
};

/** Only the live long poll can take a change. The RPC's durable once() receipt
 * handles retries. Never leave a request for a window to pick up after restart. */
export class WindowRequests {
  private pending = new Map<string, Pending>();

  request(nodeId: string, change: WindowChange, open: string, check: Pending["check"], timeout: number) {
    const commandId = randomUUID();
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: string) => {
        clearTimeout(timer);
        this.pending.delete(commandId);
        if (error) reject(new Error(error));
        else resolve();
      };
      const expiresAt = performance.now() + timeout;
      const timer = setTimeout(() => finish(open), timeout);
      this.pending.set(commandId, {
        nodeId, change, expiresAt, check: () => performance.now() >= expiresAt ? open : check(), delivered: false, finish,
      });
    });
  }

  take(nodeId: string, pollStartedAt = performance.now()) {
    const commands: (ArchiveProjectCommand | UpdateSessionCommand)[] = [];
    for (const [commandId, pending] of this.pending) {
      if (pending.nodeId !== nodeId || pending.delivered) continue;
      const error = pending.check();
      if (error) pending.finish(error);
      else {
        pending.delivered = true;
        commands.push({
          ...pending.change, commandId,
          expiresAfterPollMs: pending.expiresAt - pollStartedAt,
        });
      }
    }
    return commands;
  }

  ack(nodeId: string, id: string, error?: string) {
    const pending = this.pending.get(id);
    if (!pending || pending.nodeId !== nodeId || !pending.delivered) return false;
    pending.finish(error);
    return true;
  }

  close() {
    for (const pending of this.pending.values()) pending.finish("Host is stopping");
  }
}
