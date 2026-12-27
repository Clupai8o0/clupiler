import type { AgentJob } from "../src/features/sessions/model/session";
import { sameJobs } from "../src/features/sessions/model/usageMeters";
import type { HarnessEvent } from "../src/integrations/harness/core/types";
import type { HostProvider } from "./providers";

type Process = {
  provider: HostProvider;
  runId: string;
  jobs: AgentJob[];
  unwatch?: () => void;
};

/** Owned by the provider process. Neither the job list nor its callbacks survive a restart. */
export class BackgroundWork {
  private processes = new Map<string, Process>();
  private stopping = new Map<string, Promise<void>>();

  constructor(
    private changed: (id: string) => void,
    private inTurn: (id: string) => boolean,
    private rebind: (id: string) => void,
  ) {}

  get(id: string) {
    return this.processes.get(id)?.jobs;
  }

  get ids() {
    return this.processes.keys();
  }

  ready(id: string) {
    return this.stopping.get(id);
  }

  start(id: string, runId: string, provider: HostProvider, deliver: (event: HarnessEvent) => void) {
    const previous = this.processes.get(id);
    const process: Process = previous ?? { provider, runId, jobs: [] };
    process.runId = runId;
    this.processes.set(id, process);
    const update = (jobs: AgentJob[]) => {
      if (this.processes.get(id) !== process || sameJobs(process.jobs, jobs)) return;
      process.jobs = jobs;
      this.changed(id);
      if (!jobs.length && !this.inTurn(id)) this.release(id);
    };
    if (!previous) {
      process.unwatch = provider.watchSession?.(id, {
        jobs: update,
        // The engine only owns turns it starts. Never replay unsolicited prose into another turn.
        turnStarted: () => () => {},
        turnEnded: () => {},
      });
    }
    return (event: HarnessEvent) => {
      if (this.processes.get(id) !== process || process.runId !== runId) return;
      if (event.type === "jobs.updated") {
        update(event.jobs);
        return;
      }
      if (event.type === "session.ended") {
        this.forget(id);
        this.changed(id);
      }
      deliver(event);
    };
  }

  forget(id: string) {
    const process = this.processes.get(id);
    this.processes.delete(id);
    process?.unwatch?.();
  }

  /** The last job can finish just as another send comes in. Wait for cleanup before reusing the id. */
  release(id: string) {
    const process = this.processes.get(id);
    if (!process) return;
    this.forget(id);
    const stopped = process.provider.stop(id)
      .then(() => this.rebind(id))
      .catch(error => console.error("Could not release background provider:", error))
      .finally(() => this.stopping.delete(id));
    this.stopping.set(id, stopped);
  }

  async close() {
    for (const id of this.ids) this.release(id);
    await Promise.all(this.stopping.values());
  }
}
