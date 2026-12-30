import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Orchestrator, type ControlOutcome, type OrchestrationHost, type Storage } from "../src/features/orchestration/model/orchestration";
import { everyHarness, type HarnessId } from "../src/features/sessions/model/session";
import { modelsFor } from "../src/features/sessions/model/models";
import { setHarnessAvailability } from "../src/integrations/harness/core/availabilityState";
import type { HarnessEvent } from "../src/integrations/harness/core/types";
import type { HostSession, RemoteProvider } from "../src/features/connections/model/protocol";
import type { HostEngine } from "./engine";
import { ControlGrants } from "./control-grants";
import type { ControlCall } from "./control-server";
import { HostOperatorPolicy, operatorSessionProject } from "./operator-policy";
import { operatorProject, operatorProjectClientSync, operatorReach, operatorVerifyCommand, withCanonicalPathsSync, type OperatorPolicy } from "../src/features/agent-app/model/operatorPolicy";
import { DamagedRunFile, orchestrationStorage } from "./orchestration-storage";
import { OrchestrationWorktrees } from "./orchestration-worktrees";
import { handleEngineApp } from "./agent-app";
import { accountEnv, listAccounts } from "./accounts";
import { real, worktreeProject } from "./access";
import { orchestrationProjectCwd, orchestrationCheckoutCwd } from "../src/features/orchestration/model/orchestrationState";
import { runVerifyCommand } from "./orchestration-verify";
import { buildRunModelRoles } from "../src/features/orchestration/model/runModelRoles";
import { CLIENT_HARNESSES, clientHarnessError } from "../src/features/orchestration/model/modelRoles";
import { freshReading, meterCandidate, parseRoutingSettings } from "../src/features/orchestration/model/routingPolicy";
import { pickAccount } from "../src/features/providers/model/accountPick";
import {
  CLIENT_SEAT_ERROR, headroomReset, inClientSeatFolder, meterOnlyAccount, parseClientSeatFolder,
  parseQuotaSnapshot, snapshotQuotaUntil, snapshotRouting, type MeterRouting, type RoutingAccounts,
} from "../src/features/providers/model/harnessQuotaSnapshot";

function clientSeatAllowed(policyPath: string | undefined, directory?: string, cwd?: string): boolean {
  const base = policyPath ? dirname(policyPath) : directory;
  if (!base || !cwd) return false;
  try {
    const path = join(base, "client-seat.json");
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return false; // Same limit as read_text_file.
    const bytes = readFileSync(path);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return inClientSeatFolder(cwd, parseClientSeatFolder(text));
  } catch {
    return false;
  }
}

/** Keep the lead's login. Only Auto account may move it: off a login that is out, or onto a plan to use up. */
function roleAccount(routing: MeterRouting, harness: HarnessId, inherited?: string, replaceInherited = false) {
  if (harness !== "claude" && harness !== "codex") return inherited;
  if (!routing.auto[harness]) return inherited;
  const { meters, settings, now } = routing;
  const candidates = (meters[harness] ?? []).map((m) =>
    meterCandidate(m, settings.reserve[harness]?.keep, settings, now),
  );
  const current = candidates.find((c) => c.id === (inherited ?? "default"));
  const unavailable = current?.blocked || current?.headroom === 0;
  const pick = pickAccount({ provider: harness, candidates, role: "worker", now });
  if (replaceInherited) return pick?.id ?? "default";
  if (!unavailable && !candidates.find((c) => c.id === pick?.id)?.burnUntil) return inherited;
  return pick?.id ?? inherited;
}

/** Slot 11c: the window's quota snapshot, written beside the Operator policy. */
export function engineModelUsage(
  policyPath: string | undefined, cwd?: string, policy?: OperatorPolicy["routing"], directory?: string,
  accounts?: RoutingAccounts,
) {
  let snapshot = null;
  try {
    if (policyPath) snapshot = parseQuotaSnapshot(readFileSync(join(dirname(policyPath), "harness-quota.json"), "utf8"));
  } catch {
    // No window has written a snapshot yet.
  }
  const now = Date.now();
  const folderAllowed = clientSeatAllowed(policyPath, directory, cwd);
  const clientTable = folderAllowed && !!snapshot?.clientSeatUntil;
  // Window profiles are not necessarily registered on this host.
  const registered = directory && snapshot?.meters ? listAccounts(directory) : undefined;
  if (registered && snapshot?.meters) {
    for (const h of ["claude", "codex"] as const) {
      const rows = snapshot.meters[h];
      if (rows) snapshot.meters[h] = rows.filter((m) =>
        m.id === "default" || registered.some((a) => a.provider === h && a.id === m.id &&
          (!meterOnlyAccount(h, a) || meterOnlyAccount(h, m))),
      );
    }
  }
  const routing = snapshotRouting(snapshot, now, folderAllowed, parseRoutingSettings(policy), accounts);
  function isClientSeat(id: string) {
    // The host knows the current label even if the window omitted a login or it was renamed.
    const account = directory
      ? (registered ?? listAccounts(directory)).find((a) => a.provider === "codex" && a.id === id)
      : routing.meters.codex?.find((m) => m.id === id);
    return meterOnlyAccount("codex", account ?? { id });
  }
  const selected = accounts?.pinned ?? accounts?.inherited?.codex;
  // Exhaustion of the other logins cannot rule out a role on an unmeasured seat.
  const missingSeat = snapshot && folderAllowed && selected && selected !== "default" &&
    !routing.meters.codex?.some((m) => m.id === selected) && isClientSeat(selected);
  const quotaUntil = snapshot
    ? (harness: HarnessId, model?: string) => {
        if (harness === "codex" && missingSeat) return undefined;
        const until = snapshotQuotaUntil(snapshot, harness, model, now, clientTable);
        if (until !== undefined || (harness !== "claude" && harness !== "codex")) return until;
        const accounts = routing.meters[harness];
        if (accounts?.length && accounts.every((m) => m.blocked || m.headroom === 0)) {
          const usable = accounts.filter((m) => !m.blocked);
          const resets = usable.map(headroomReset)
            .filter((reset): reset is number => reset != null && reset > now);
          if (resets.length) return Math.min(...resets);
          if (usable.every((m) => freshReading(m.updatedAt, now))) return null;
        }
        return undefined;
      }
    : undefined;
  function accountFor(harness: HarnessId, inherited?: string) {
    if (!folderAllowed && harness === "codex" && inherited && inherited !== "default" && isClientSeat(inherited)) {
      if (!routing.auto.codex) throw new Error(CLIENT_SEAT_ERROR);
      return roleAccount(routing, harness, inherited, true);
    }
    return roleAccount(routing, harness, inherited);
  }
  return { quotaUntil, routing, accountFor };
}

export function engineQuotaUntil(policyPath: string | undefined, cwd?: string) {
  return engineModelUsage(policyPath, cwd).quotaUntil;
}

// A folder that is gone still belongs to the place its path points into, like in the window.
function canonicalPath(path: string): string {
  return path && !path.startsWith("remote://") ? real(path) : path;
}

function clientWorkspace(policy: OperatorPolicy, project: string, checkout: string): boolean {
  // A client's worktree can sit anywhere, and be opened as a project of its own.
  const paths = [project, checkout].flatMap((path) => [path, worktreeProject(path) ?? path]);
  return [...new Set(paths)].some((path) => operatorProjectClientSync(policy, path, canonicalPath));
}

export type EngineControlOptions = {
  cliPath?: string;
  operatorPolicyPath?: string;
  availableProviders?: RemoteProvider[];
};

/** The only adapter between a background run and its engine-owned sessions. */
export class EngineOrchestrationHost implements OrchestrationHost {
  readonly worktrees: OrchestrationWorktrees;

  constructor(private readonly engine: HostEngine, private readonly control: EngineControl) {
    this.worktrees = new OrchestrationWorktrees(engine.store.directory);
  }

  session(id: string) {
    const value = this.engine.session(id);
    if (!value) {
      return undefined;
    }
    // Providers use cwd for execution. The orchestrator expects the project and checkout separately.
    const session = value.session.worktreeCwd
      ? { ...value.session, cwd: this.engine.store.project(value.projectId).cwd }
      : value.session;
    // Acceptance already marks a turn busy; its provider hasn't started yet.
    return this.control.startingLeads.has(id) ? { ...session, busy: false } : session;
  }
  sessions() { return this.engine.sessions().map((value) => value.session); }
  choices() { return this.control.choices(); }
  loadChoices() { return this.control.loadCatalog(); }
  /** Slot 8b: the same table the window reads; quota skips come from the window's snapshot (11c). */
  modelRoles(run: Parameters<NonNullable<OrchestrationHost["modelRoles"]>>[0], review = false) {
    const policy = this.control.policy.read();
    const cwd = orchestrationProjectCwd(run);
    const lead = review ? undefined : this.engine.session(run.leadId);
    const inherited = lead && { [lead.session.harness]: lead.accountId };
    const { quotaUntil, routing } = this.control.modelUsage(cwd, policy, { inherited });
    return buildRunModelRoles(policy, cwd, clientWorkspace(policy, cwd, orchestrationCheckoutCwd(run)), this.control.choices(), quotaUntil, routing);
  }
  verifyCommand(run: Parameters<NonNullable<OrchestrationHost["verifyCommand"]>>[0]) {
    // Same rule order as the window and Rust; a symlinked rule applies at the real path.
    return operatorVerifyCommand(this.control.policy.read(), orchestrationProjectCwd(run), canonicalPath);
  }
  runVerify(run: Parameters<NonNullable<OrchestrationHost["runVerify"]>>[0], task: Parameters<NonNullable<OrchestrationHost["runVerify"]>>[1], command: string, signal: AbortSignal) {
    const worker = this.engine.session(task.sessionId);
    return runVerifyCommand(task.workspace?.checkoutCwd ?? orchestrationCheckoutCwd(run), command, {
      ...process.env, MONOCODE_HOST: "1", ...accountEnv(this.engine.store.directory, task.harness, worker?.accountId),
      ...this.control.childEnv(task.sessionId),
    }, signal);
  }
  taskDiff(...args: Parameters<NonNullable<OrchestrationHost["taskDiff"]>>) { return this.worktrees.diff(...args); }
  async runReview(run: Parameters<NonNullable<OrchestrationHost["runReview"]>>[0], task: Parameters<NonNullable<OrchestrationHost["runReview"]>>[1], reviewer: Parameters<NonNullable<OrchestrationHost["runReview"]>>[2], prompt: string, signal: AbortSignal) {
    // The project can become a client's while an earlier reviewer is still reading.
    const checkout = task.workspace?.checkoutCwd ?? orchestrationCheckoutCwd(run);
    this.control.checkClientHarness(reviewer.harness, orchestrationProjectCwd(run), orchestrationCheckoutCwd(run));
    this.control.checkClientHarness(reviewer.harness, orchestrationProjectCwd(run), checkout);
    const usage = this.control.modelUsage(orchestrationProjectCwd(run), this.control.policy.read());
    return this.engine.runTextPrompt(reviewer.harness, {
      providerAccountId: usage.accountFor(reviewer.harness),
      cwd: checkout, model: reviewer.model,
      prompt, intent: "plan", ephemeral: true, signal, timeoutMs: 10 * 60_000,
    });
  }
  async createWorker(run: Parameters<OrchestrationHost["createWorker"]>[0], task: Parameters<OrchestrationHost["createWorker"]>[1]) {
    if (this.control.stopping) {
      throw new Error("Host is stopping");
    }
    // Retained tasks can predate the current project policy.
    this.control.checkClientHarness(task.harness, orchestrationProjectCwd(run), orchestrationCheckoutCwd(run));
    const prepared = await this.worktrees.prepare(run, task);
    const lead = this.engine.session(run.leadId)!;
    const inherited = task.harness === lead.session.harness ? lead.accountId : undefined;
    const accountId = task.role
      ? this.control.modelUsage(orchestrationProjectCwd(run), this.control.policy.read()).accountFor(task.harness, inherited)
      : inherited;
    this.engine.command({
      type: "create", commandId: `worker-create-${task.sessionId}`, projectId: lead.projectId,
      worktreeCwd: prepared.workspace.checkoutCwd, harness: task.harness,
      model: task.model, modelSettings: task.modelSettings ?? {}, runtimeMode: lead.session.runtimeMode,
      accountId,
    }, { sessionId: task.sessionId, orchestrationLeadId: run.leadId });
    return prepared;
  }
  integrateWorker(...args: Parameters<OrchestrationHost["integrateWorker"]>) { return this.worktrees.integrate(...args); }
  cleanupWorker(...args: Parameters<OrchestrationHost["cleanupWorker"]>) { return this.worktrees.cleanup(...args); }
  submit(id: string, text: string, done: (outcome: ControlOutcome) => void): void {
    if (this.control.stopping) {
      throw new Error("Host is stopping");
    }
    this.control.completions.set(id, done);
    try {
      this.engine.command({ type: "send", commandId: randomUUID(), sessionId: id, text }, { managed: true });
    } catch (error) {
      this.control.completions.delete(id);
      throw error;
    }
  }
  async stop(id: string): Promise<void> {
    if (!this.control.startingLeads.has(id)) {
      await this.engine.stopSession(id);
    }
  }
  async steer(): Promise<void> {
    throw new Error("Steering is not available for background workers yet; use message after it stops");
  }
  respondApproval(id: string, requestId: number, decision: "allow" | "deny"): void {
    const runId = this.engine.session(id)?.runId;
    this.engine.command({ type: "approve", commandId: randomUUID(), sessionId: id, runId, requestId, decision });
  }
  answerQuestion(id: string, requestId: number, reply: Parameters<OrchestrationHost["answerQuestion"]>[2]): void {
    const runId = this.engine.session(id)?.runId;
    this.engine.command({ type: "answer", commandId: randomUUID(), sessionId: id, runId, requestId, reply });
  }
}

class BusyRunWorker extends Error {}

export class EngineControl {
  /** A client project's work goes to the agents in CLIENT_HARNESSES only, whoever started the chat. */
  checkClientHarness(harness: HarnessId, project: string, checkout: string) {
    if (!CLIENT_HARNESSES.includes(harness) && clientWorkspace(this.policy.read(), project, checkout)) {
      throw new Error(clientHarnessError(harness));
    }
  }

  /** Explicit and resumed logins can bypass Auto and its quota snapshot. */
  checkClientSeat(harness: string, id: string | undefined, projectId: string) {
    if (harness !== "codex" || !id || id === "default") return;
    const account = listAccounts(this.engine.store.directory).find((a) => a.id === id);
    if (account && meterOnlyAccount(harness, account) &&
        !clientSeatAllowed(this.options.operatorPolicyPath, this.engine.store.directory, this.engine.store.project(projectId).cwd)) {
      throw new Error(CLIENT_SEAT_ERROR);
    }
  }

  modelUsage(cwd: string, policy: OperatorPolicy, accounts?: RoutingAccounts) {
    return engineModelUsage(this.options.operatorPolicyPath, cwd, policy.routing, this.engine.store.directory, accounts);
  }

  readonly orchestrator: Orchestrator;
  readonly grants: ControlGrants;
  readonly ready: Promise<void>;
  readonly completions = new Map<string, (outcome: ControlOutcome) => void>();
  readonly policy: HostOperatorPolicy;
  endpoint = "";
  readonly startingLeads = new Set<string>();
  stopping = false;
  private available: RemoteProvider[];
  private transitions = new Set<Promise<void>>();
  private readonly unloaded = new Set<string>();
  private readonly storage: Storage;
  private readonly hydrating = new Set<string>();

  constructor(private readonly engine: HostEngine, readonly options: EngineControlOptions, providers: RemoteProvider[]) {
    this.available = options.availableProviders ?? providers;
    this.refreshAvailability();
    this.policy = new HostOperatorPolicy(options.operatorPolicyPath);
    this.storage = orchestrationStorage(engine.store.directory, options.cliPath);
    this.orchestrator = new Orchestrator({
      ...this.storage,
      load: async (id) => {
        const run = await this.storage.load(id);
        // A worker may have started a new turn since boot. Recovery would stop it.
        if (this.unloaded.has(id) && run?.tasks.some(task =>
          (task.status === "running" || task.status === "cancelling") && engine.session(task.sessionId)?.status === "running")) {
          throw new BusyRunWorker(`Clupiler could not open this chat's saved run "${id}.json" because a worker is busy. Nothing was changed. Wait for the worker to finish before retrying.`);
        }
        return run;
      },
      // loadRun awaits the recovery write itself. A normal failed commit would
      // pause even a finished run and leave the failed write queued for shutdown.
      save: (run) => this.hydrating.has(run.leadId) ? Promise.resolve() : this.storage.save(run),
    });
    this.orchestrator.bind(new EngineOrchestrationHost(engine, this));
    this.grants = new ControlGrants((id, namespace, action) => {
      const session = engine.session(id);
      if (!session || session.movedTo || session.archived || this.stopping) {
        return false;
      }
      if (namespace === "control") {
        return !session.session.orchestrationLeadId && !!this.orchestrator.run(id);
      }
      // A child can outlive its turn. Only its own display reports remain available.
      if (action === "runs.report") return true;
      if (session.status !== "running") {
        return false;
      }
      try {
        const policy = this.policy.read();
        return [engine.store.project(session.projectId).cwd, operatorSessionProject(engine.store, session, policy).cwd, session.session.cwd]
          .every((cwd) => operatorProject(policy, cwd).operator);
      } catch (error) {
        // A malformed policy cannot grant cross-project access; the dispatcher
        // reports the parse error there, while own-project calls still work.
        if (!(error instanceof Error)) {
          throw error;
        }
        return true;
      }
    });
    this.ready = Promise.resolve().then(async () => {
      for (const value of engine.store.sessions()) {
        const { id, orchestrationLeadId } = value.session;
        if (!orchestrationLeadId && !(await this.loadRun(id))) {
          this.unloaded.add(id);
          await this.runLoadNotice(id,
            `Clupiler could not open this chat's saved run "${id}.json". It left the file in place and will try again with your next message.`);
        }
      }
    });
    // Startup callers await ready; retain a rejection handler until they do.
    void this.ready.catch((error) => console.error("Could not load background orchestration:", error));
  }

  private async runLoadNotice(id: string, text: string): Promise<void> {
    // After a rename there is no original file to prompt a notice on restart.
    for (let attempt = 1; ; attempt++) {
      try {
        return this.engine.addRunLoadNotice(id, text);
      } catch (error) {
        if (attempt === 3) {
          console.error(`Could not save an error notice for ${id}:`, error);
          return;
        }
        await delay(100);
      }
    }
  }

  /** Only a run we could neither load nor set aside must block a new turn. */
  private async loadRun(id: string): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
      try {
        this.hydrating.add(id);
        try {
          await this.orchestrator.hydrate(id);
        } finally {
          this.hydrating.delete(id);
        }
        // hydrate already has the normalized run if only this write failed.
        const recovered = this.orchestrator.run(id);
        if (recovered) await this.storage.save(recovered);
        return true;
      } catch (error) {
        if (error instanceof DamagedRunFile) {
          console.error(error.message);
          const next = this.unloaded.has(id) ? "" : " Send a message to start a new run.";
          await this.runLoadNotice(id,
            `Clupiler could not read this chat's saved run, so it kept the file as "${error.keptAs}" and left the run out. The chat and any worker checkouts are untouched.${next}`);
          return true;
        }
        if (attempt === 3) {
          if (error instanceof BusyRunWorker && this.unloaded.has(id)) throw error;
          return false;
        }
        await delay(100);
      }
    }
  }

  /** Set by the server: runs model discovery, which fills modelsFor. */
  catalog?: () => Promise<unknown>;

  refreshAvailability(providers = this.available) {
    this.available = providers;
    setHarnessAvailability(Object.fromEntries(everyHarness().map(id => [id, providers.includes(id)])) as Record<HarnessId, boolean>);
  }

  choices() {
    return this.available.map((harness) => ({ harness, models: modelsFor(harness) }));
  }

  async loadCatalog() {
    try {
      await this.catalog?.();
    } catch (error) {
      // A provider that fails discovery just offers no models.
      console.debug("[monocode] model catalog unavailable:", error instanceof Error ? error.message : String(error));
    }
  }

  /** A worker can finish long after the Operator policy that permitted its launch changed. */
  canHandBack(lead: HostSession, worker: HostSession): boolean {
    const policy = withCanonicalPathsSync(this.policy.read(), canonicalPath);
    const from = operatorSessionProject(this.engine.store, lead, policy).cwd;
    const to = operatorSessionProject(this.engine.store, worker, policy).cwd;
    return operatorProject(policy, from).operator && operatorProject(policy, canonicalPath(from)).operator &&
      !operatorReach(policy, from, to) && !operatorReach(policy, canonicalPath(from), canonicalPath(to));
  }

  async beforeTurn(id: string, text: string | null, ownerSend = false, turn?: { cancelled: boolean }): Promise<string> {
    await this.ready;
    if (!this.stopping && this.unloaded.has(id)) {
      if (this.startingLeads.has(id)) throw new Error("This chat's saved run is still loading. Nothing was changed.");
      // Keep hydrate's stop of the old lead from cancelling this turn.
      this.startingLeads.add(id);
      try {
        if (!(await this.loadRun(id))) {
          throw new Error(`Clupiler could not open this chat's saved run "${id}.json". Nothing was changed.`);
        }
        this.unloaded.delete(id);
        if (turn?.cancelled || this.engine.session(id)?.archived) {
          throw new Error("Turn stopped before provider startup");
        }
      } finally {
        this.startingLeads.delete(id);
      }
    }
    if (this.stopping) {
      throw new Error("Host is stopping");
    }
    const value = this.engine.session(id)!;
    this.checkClientSeat(value.session.harness, value.session.providerAccountId ?? value.accountId, value.projectId);
    const run = this.orchestrator.run(id);
    const project = this.engine.store.project(value.projectId).cwd;
    this.checkClientHarness(value.session.harness, project, value.session.cwd);
    // A new owner-authenticated send is an explicit resume; boot alone never replays work.
    if (value.orchestrate && (!run || (run.status === "paused" && ownerSend))) {
      this.startingLeads.add(id);
      try {
        const requested = value.orchestrate.allowedHarnesses ?? this.available;
        const client = clientWorkspace(this.policy.read(), project, value.session.cwd);
        const allowed = client ? requested.filter((harness) => CLIENT_HARNESSES.includes(harness)) : requested;
        await this.orchestrator.start(id, allowed, value.orchestrate.maxWorkers ?? 3);
      } finally {
        this.startingLeads.delete(id);
      }
    }
    if (value.orchestrate && this.orchestrator.run(id)?.status === "paused") {
      throw new Error("Resume or stop orchestration before sending the lead another turn.");
    }
    if (text === null) return ""; // Compaction does not send a prompt.
    // Only full prompts carry cards. A steer (sentAt) may follow a card
    // without having delivered it. A draft may also follow the new prompt.
    const blocks = value.session.blocks;
    const startsPrompt = (block: typeof blocks[number]) =>
      block.role === "user" && block.sentAt == null && !block.draft && !block.internal && !block.compaction;
    const handbacks = [];
    for (let index = blocks.findLastIndex(startsPrompt) - 1; index >= 0; index--) {
      const block = blocks[index];
      if (startsPrompt(block)) break;
      if (block.handback) {
        const worker = this.engine.session(block.handback.workerId);
        if (worker && !worker.movedTo && worker.session.startedBy === id && this.canHandBack(value, worker)) {
          handbacks.unshift(block.handback);
        }
      }
    }
    if (handbacks.length) {
      text += `\n\n<handbacks>\n${JSON.stringify(handbacks).replace(/[<>]/g, " ")}\n</handbacks>`;
    }
    return this.orchestrator.prompt(id, text);
  }

  childEnv(id: string): NodeJS.ProcessEnv {
    const value = this.engine.session(id);
    if (!value) {
      return {}; // Catalog and title helpers receive no session credential.
    }
    const task = value.session.orchestrationLeadId && this.orchestrator.run(value.session.orchestrationLeadId)?.tasks.find((task) => task.sessionId === id);
    return {
      ...this.grants.env(id, this.endpoint, !value.session.orchestrationLeadId && !!this.orchestrator.run(id)),
      ...(task && task.scratchDir ? { TMPDIR: task.scratchDir, TMP: task.scratchDir, TEMP: task.scratchDir } : {}),
    };
  }

  async handle(call: ControlCall, signal?: AbortSignal): Promise<unknown> {
    await this.ready;
    signal?.throwIfAborted();
    if (this.stopping) {
      throw new Error("Host is stopping");
    }
    return call.namespace === "control"
      ? this.orchestrator.handle(call.sessionId, call.requestId, call.action, call.input, signal)
      : handleEngineApp(this.engine, this.policy, call.sessionId, call.action, call.input, call.requestId);
  }

  observe(id: string, event: HarnessEvent): void {
    if (!this.stopping) {
      this.orchestrator.observe(id, event);
      this.orchestrator.sync();
    }
  }

  settled(id: string, outcome: ControlOutcome): void {
    const done = this.completions.get(id);
    this.completions.delete(id);
    if (!this.stopping) {
      if (!done && outcome.status !== "completed" && this.orchestrator.run(id)?.status === "active") {
        this.pauseLead(id, outcome.error ?? "The lead turn was stopped. Send a new turn to resume its retained workers.");
      }
      done?.(outcome);
      this.orchestrator.sync();
    }
  }

  pauseLead(id: string, reason: string): void {
    if (this.stopping || this.orchestrator.run(id)?.status !== "active") {
      return;
    }
    const transition = this.orchestrator.pauseRun(id, reason);
    this.transitions.add(transition);
    void transition.catch((error) => console.error("Could not pause background orchestration:", error))
      .finally(() => this.transitions.delete(transition));
  }

  async close(): Promise<void> {
    await this.ready;
    await Promise.allSettled(this.transitions);
    await this.orchestrator.drain();
    this.completions.clear();
    this.grants.clear();
  }
}
