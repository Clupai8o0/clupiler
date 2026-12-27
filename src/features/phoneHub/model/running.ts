import type { RunningJob } from "../../connections/model/protocol";
import type { AgentJob, Block, Session } from "../../sessions/model/session";
import { isSubagentBlock, subagentName, toolCallState } from "../../sessions/model/transcriptActivity";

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
    if (typeof row?.id !== "string" || !row.id || /[/\\\r\n]/.test(row.id) || ids.has(row.id) ||
        typeof row.name !== "string" || !Number.isSafeInteger(row.startedAt) ||
        !["shell", "agent", "other"].includes(row.kind)) continue;
    const { id, kind, startedAt } = row;
    rows.push({ id, name: nameOf(row.name, kind), kind, startedAt });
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
  for (const job of jobs) {
    if (seen.has(job.id) || !job.id || /[/\\\r\n]/.test(job.id) || !Number.isSafeInteger(job.startedAt)) continue;
    seen.add(job.id);
    if (job.kind === "agent" && job.callId) seen.add(job.callId);
    rows.push({ id: job.id, name: nameOf(job.description, job.kind), kind: job.kind, startedAt: job.startedAt });
    if (rows.length === 50) return rows;
  }
  if (open) {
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
        seen.add(id);
        if (call) seen.add(call);
        const startedAt = block.startedAt ?? firstSeen.get(block) ?? Date.now();
        if (block.startedAt == null) firstSeen.set(block, startedAt);
        rows.push({ id, name: nameOf(subagentName(block), "agent"), kind: "agent", startedAt });
      }
    }
  }
  return rows.length ? rows : undefined;
}
