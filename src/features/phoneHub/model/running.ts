import type { RunningJob } from "../../connections/model/protocol";
import { liveModelRuns, modelRunHarness, modelRunLabel } from "../../sessions/model/modelRuns";
import {
  isKnownHarness,
  type AgentJob,
  type Block,
  type Session,
} from "../../sessions/model/session";
import { isSubagentBlock, subagentName, toolCallState } from "../../sessions/model/transcriptActivity";

function validId(id: string) {
  return typeof id === "string" && !!id && !/[/\\\r\n]/.test(id);
}

// Only the label, never tool detail, preview, command output or the rest of a brief.
function nameOf(label: string, kind: RunningJob["kind"]): string {
  const line = label.split(/[\r\n]/, 1)[0].replace(/\S+/g, word => /[/\\]/.test(word) ? "…" : word).trim();
  return line.slice(0, 120).replace(/[\uD800-\uDBFF]$/, "") ||
    (kind === "agent" ? "Subagent" : kind === "shell" ? "Shell" : "Background job");
}

/** A publisher can be a different version. Only forward the bounded, read-only fields. */
export function publishedWork(input: RunningJob[] | undefined): RunningJob[] | undefined {
  if (!Array.isArray(input)) return;
  const rows: RunningJob[] = [];
  const ids = new Set<string>();
  for (const row of input) {
    if (!validId(row?.id) || ids.has(row.id) ||
        typeof row.name !== "string" || !Number.isSafeInteger(row.startedAt) ||
        !["shell", "agent", "other"].includes(row.kind)) continue;
    const { id, kind, startedAt, harness, task } = row;
    const job: RunningJob = { id, name: nameOf(row.name, kind), kind, startedAt };
    if (isKnownHarness(harness)) job.harness = harness;
    if (task === "review" || task === "build" || task === "ask") job.task = task;
    rows.push(job);
    ids.add(id);
    if (rows.length === 50) break;
  }
  return rows.length ? rows : undefined;
}

const firstSeen = new WeakMap<Block, number>();

/** Compute before trimming the mirror's transcript or selecting an engine delta. */
export function runningWork(
  session: Session,
  open: boolean,
  jobs: readonly AgentJob[] = session.jobs ?? [],
  providerStart?: number,
): RunningJob[] | undefined {
  const rows: RunningJob[] = [];
  const seen = new Set<string>();
  const agentCalls = new Set<string>();
  for (const job of jobs) {
    if (seen.has(job.id) || !validId(job.id) || !Number.isSafeInteger(job.startedAt)) continue;
    seen.add(job.id);
    if (job.kind === "agent" && job.callId) agentCalls.add(job.callId);
    rows.push({
      id: job.id, name: nameOf(job.description, job.kind), kind: job.kind, startedAt: job.startedAt,
      ...(job.kind === "agent" && { harness: session.harness }),
    });
    if (rows.length === 50) return rows;
  }
  for (const { id, route, task, startedAt } of liveModelRuns(session.modelRuns, Date.now())) {
    if (seen.has(id) || !validId(id) || !Number.isSafeInteger(startedAt)) continue;
    // A reporter can use the full provider:model route as part of its id.
    if (typeof route === "string" && route.includes(":") && id.includes(route)) continue;
    seen.add(id);
    const harness = modelRunHarness(route);
    rows.push({
      id, name: nameOf(modelRunLabel(route), "agent"), kind: "agent", startedAt, task,
      ...(harness && { harness }),
    });
    if (rows.length === 50) return rows;
  }
  if (open) {
    // Provider call ids identify pending tools, not external model reports.
    for (const id of agentCalls) seen.add(id);
    // Provider turns have no prompt. Steers, drafts and queue rows don't start turns.
    let prompt = providerStart == null ? session.blocks.length - 1 : -1;
    for (; prompt >= 0; prompt--) {
      const block = session.blocks[prompt];
      if (block.role === "user" && block.sentAt == null && !block.draft &&
        !session.queuedMessages?.some(message => message.blockId === block.id)) break;
    }
    if (session.blocks[prompt]?.durationMs == null) {
      for (let i = providerStart ?? prompt + 1; i < session.blocks.length && rows.length < 50; i++) {
        const block = session.blocks[i];
        if (!isSubagentBlock(block) || toolCallState(block) !== "pending") continue;
        const call = block.tool?.callId;
        if (seen.has(block.id) || (call && seen.has(call))) continue;
        // Some harnesses synthesize call ids from the whole brief.
        const id = call && !/[\s/\\]/.test(call) && !call.startsWith("agent:") ? call : block.id;
        if (!validId(id)) continue;
        seen.add(id);
        if (call) seen.add(call);
        const startedAt = block.startedAt ?? firstSeen.get(block) ?? Date.now();
        if (block.startedAt == null) firstSeen.set(block, startedAt);
        rows.push({ id, name: nameOf(subagentName(block), "agent"), kind: "agent", startedAt, harness: session.harness });
      }
    }
  }
  return rows.length ? rows : undefined;
}

export function runningWorkWaiting(
  status: string | undefined,
  rows: readonly RunningJob[] | undefined,
): boolean {
  if (!rows?.length || status === "running") return false;
  return rows.every((row) => row.kind !== "agent");
}

/** Changes when a chat's row in a list would: how much is running, and whether an agent is. */
export function runningWorkSignature(rows: readonly RunningJob[] | undefined): string {
  return `${rows?.length ?? 0}:${rows?.some((row) => row.kind === "agent") ?? false}`;
}

export function applyBackgroundSummary<T extends {
  status?: string;
  background?: number;
  waiting?: true;
}>(
  summary: T,
  work: RunningJob[] | undefined,
): T {
  if (work?.length) {
    summary.background = work.length;
    if (runningWorkWaiting(summary.status, work)) summary.waiting = true;
    else delete summary.waiting;
  } else {
    delete summary.background;
    delete summary.waiting;
  }
  return summary;
}
