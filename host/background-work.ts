import type { AgentJob } from "../src/features/sessions/model/session";
import { sameJobs } from "../src/features/sessions/model/usageMeters";
import type { HarnessEvent, ProviderTurnOrigin, ProviderTurnResult } from "../src/integrations/harness/core/types";
import type { HostProvider } from "./providers";

// Claude drops the job before the next init/assistant frame. There is no
// "will wake" flag, and a stopped job may never produce another frame. Hooks
// or a busy Mac can hold that frame for seconds. Ending early loses the reply.
const WAKE_GRACE_MS = 10_000;

type Sink = (event: HarnessEvent) => void;
export type ProviderTurn = { origin: ProviderTurnOrigin; done: Promise<ProviderTurnResult> };
type Turn = ProviderTurn & { end: (result: ProviderTurnResult) => void };

function pendingTurn(origin: ProviderTurnOrigin): Turn {
  let end!: Turn["end"];
  const done = new Promise<ProviderTurnResult>(resolve => { end = resolve; });
  return { origin, done, end };
}

type Process = {
  provider: HostProvider;
  runId: string;
  deliver: Sink;
  jobs: AgentJob[];
  turns: Turn[];
  /** Approvals and questions nobody has answered yet. */
  requests: Set<number>;
  input?: { ids: Set<number>; sink: Sink; end: Turn["end"] };
  stream?: { sink: Sink; end: "message.completed" | "reasoning.completed" };
  awaitingWake?: boolean;
  timer?: ReturnType<typeof setTimeout>;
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
    private begin: (id: string, turn: ProviderTurn) => Sink,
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

  pendingTurn(id: string) {
    return this.processes.get(id)?.turns.at(-1);
  }

  /** A wake, or a job's question, that holds the chat's run open. */
  holdsTurn(id: string) {
    const process = this.processes.get(id);
    return !!process && (process.turns.length > 0 || !!process.input);
  }

  /** A background job can ask just before the turn ends. Settling would drop
   * the question and leave the job waiting, so hold the run until the answer. */
  carryRequests(id: string) {
    const process = this.processes.get(id);
    if (!process?.provider.watchSession || !process.jobs.length || process.input || !process.requests.size) return;
    const turn = pendingTurn("follow-up");
    process.input = { ids: new Set(process.requests), sink: this.begin(id, turn), end: turn.end };
  }

  /** A job can finish during a send. Give Claude the same chance to wake
   * after that send settles as it gets when the job finishes while idle. */
  keepAlive(id: string): boolean {
    const process = this.processes.get(id);
    if (!process) return false;
    process.stream = undefined;
    if (process.jobs.length || process.turns.length) return true;
    if (!process.awaitingWake) return false;
    clearTimeout(process.timer);
    process.timer = setTimeout(() => {
      if (this.processes.get(id) === process && !this.inTurn(id)) this.release(id);
    }, WAKE_GRACE_MS);
    process.timer.unref();
    return true;
  }

  start(id: string, run: { runId: string; sendEnded?: boolean }, provider: HostProvider, deliver: Sink) {
    const { runId } = run;
    const previous = this.processes.get(id);
    const process: Process = previous ?? { provider, runId, deliver, jobs: [], turns: [], requests: new Set() };
    process.runId = runId;
    process.deliver = deliver;
    this.processes.set(id, process);
    const update = (jobs: AgentJob[]) => {
      if (this.processes.get(id) !== process || sameJobs(process.jobs, jobs)) return;
      clearTimeout(process.timer);
      process.awaitingWake = !!provider.watchSession && !jobs.length;
      process.jobs = jobs;
      this.changed(id);
      if (!this.inTurn(id) && !this.keepAlive(id)) this.release(id);
    };
    const route = (event: HarnessEvent, sink: Sink) => {
      if (event.type === "jobs.updated") {
        update(event.jobs);
        return;
      }
      if (event.type === "session.ended") {
        this.forget(id);
        this.changed(id);
      }
      if (event.type === "approval.requested" || event.type === "question.asked") process.requests.add(event.requestId);
      if (event.type === "approval.resolved" || event.type === "question.resolved") process.requests.delete(event.requestId);
      // A background request can resolve on a real wake's stream. It has
      // no turnEnded of its own, so keep it off the provider's turn stack.
      const input = process.input;
      if (input && (event.type === "approval.resolved" || event.type === "question.resolved") &&
          input.ids.delete(event.requestId)) {
        sink = input.sink;
        if (!input.ids.size) {
          process.input = undefined;
          input.end({ status: "completed" });
        }
      }
      // Joined turns share a run, never a streaming text block.
      if (event.type === process.stream?.end) process.stream = undefined;
      if (provider.watchSession && (event.type === "message.delta" || event.type === "reasoning.delta")) {
        if (process.stream && process.stream.sink !== sink) sink({ type: process.stream.end });
        process.stream = { sink, end: event.type === "message.delta" ? "message.completed" : "reasoning.completed" };
      }
      sink(event);
    };
    const begin = (origin: ProviderTurnOrigin, requestId?: number): Sink => {
      if (this.processes.get(id) !== process) return () => {};
      if (requestId != null && process.input) {
        process.input.ids.add(requestId);
        return process.input.sink;
      }
      clearTimeout(process.timer);
      const turn = pendingTurn(origin);
      try {
        const sink = this.begin(id, turn);
        if (requestId != null) {
          process.input = { ids: new Set([requestId]), sink, end: turn.end };
          return sink;
        }
        process.awaitingWake = false;
        process.turns.push(turn);
        return event => {
          if (process.turns.includes(turn)) route(event, sink);
        };
      } catch (error) {
        // Never leave an unrecorded turn running with the chat's rights.
        console.error("Could not start provider turn:", error);
        this.release(id);
        return () => {};
      }
    };
    if (!previous) {
      process.unwatch = provider.watchSession?.(id, {
        jobs: update,
        turnStarted: begin,
        turnEnded: result => process.turns.pop()?.end(result),
      });
    }
    return (event: HarnessEvent) => {
      if (this.processes.get(id) !== process) return;
      if (process.runId !== runId) {
        // The next send has begun, but Claude still uses this callback while it
        // prepares. Pass a background job's requests on, and nothing else.
        if (provider.watchSession && (event.type === "approval.requested" || event.type === "question.asked" ||
            event.type === "approval.resolved" || event.type === "question.resolved")) route(event, process.deliver);
        return;
      }
      // Claude sends idle control requests to the last send's callback.
      if (provider.watchSession && run.sendEnded &&
          (event.type === "approval.requested" || event.type === "question.asked")) {
        begin("follow-up", event.requestId)(event);
        return;
      }
      route(event, deliver);
    };
  }

  forget(id: string) {
    const process = this.processes.get(id);
    this.processes.delete(id);
    if (!process) return;
    clearTimeout(process.timer);
    process.input?.end({ status: "interrupted" });
    for (const turn of process.turns.splice(0)) turn.end({ status: "interrupted" });
    process.unwatch?.();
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
