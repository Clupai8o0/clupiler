import { formatResetDuration } from "../../providers/model/rateLimits";
import { readFlag, writeFlag } from "../../settings/model/storageFlags";
import type { Session, UsageLimit } from "./session";

export const RESUME_AT_RESET_DEFAULT_KEY = "monocode.resumeAtResetDefault.v1";

export function resumeAtResetDefault(): boolean {
  return readFlag(RESUME_AT_RESET_DEFAULT_KEY) ?? true;
}

export function setResumeAtResetDefault(on: boolean): void {
  writeFlag(RESUME_AT_RESET_DEFAULT_KEY, on);
}

export function armNewLimit(
  limit: UsageLimit,
  { remote, defaultOn }: { remote: boolean; defaultOn: boolean },
): UsageLimit {
  if (remote || !defaultOn || limit.resumeAtReset !== undefined) return limit;
  return { ...limit, resumeAtReset: true, armedByDefault: true };
}

export function limitBlocksAutoHandoff(limit: UsageLimit | undefined): boolean {
  return limit?.resumeAtReset === true && !limit.armedByDefault;
}

/** A lookup belongs to the limit, independent of queue or scheduling changes. */
export const usageResetLookups = new WeakMap<UsageLimit, { pending: boolean }>();

export function keepResetLookup(previous: UsageLimit, next: UsageLimit): UsageLimit {
  const lookup = usageResetLookups.get(previous);
  if (lookup) usageResetLookups.set(next, lookup);
  return next;
}

export function withResumeChoice(limit: UsageLimit, enabled: boolean): UsageLimit {
  const { armedByDefault: _default, ...rest } = limit;
  return keepResetLookup(limit, { ...rest, resumeAtReset: enabled });
}

/** Anything further out than a billing month is treated as an unknown reset time. */
export const MAX_USAGE_LIMIT_RESET_MS = 31 * 24 * 60 * 60 * 1000;

export function plausibleResetAt(at: number | undefined | null, now = Date.now()): at is number {
  return typeof at === "number" && at > 0 && Math.abs(at - now) <= MAX_USAGE_LIMIT_RESET_MS;
}

// "quota reached" alone is not a usage limit ("Requests per minute quota
// reached", "Disk quota limit reached"), so only the account's own quotas are
// named, and never as the tail of a longer name ("Per-minute model quota").
const USAGE_LIMIT_ERROR =
  /(?:usage|spending|monthly|weekly|daily) limit (?:reached|exceeded)|(?:quota|credits?) (?:exceeded|exhausted|depleted)|(?<![a-z][ -])(?:(?:individual|third-party|model|plan|account|weekly|daily|monthly) quota reached|quota limit reached)|insufficient[_ ](?:quota|credits)|hit your (?:(?:weekly|daily|monthly|(?:five|5)[- ]hour) )?(?:usage )?limit|credit balance is too low/i;

const RESET_UNIT_MS: Record<string, number> = {
  d: 24 * 60 * 60 * 1000,
  h: 60 * 60 * 1000,
  m: 60 * 1000,
  s: 1000,
};

/**
 * "Resets in 102h33m18s" or "refreshes in 4 days, 6 hours", as milliseconds.
 * A resume that fires early hits the limit again, so a text that is not read
 * to its end gives no time, the longest of several wins, and a time given
 * only to the hour or day is taken as up to one such unit later.
 */
function resetDelayFromError(message: string): number | undefined {
  const lead = /\b(?:resets?|refresh(?:es)?) in\s+/gi;
  let longest: number | undefined;
  for (let found = lead.exec(message); found; found = lead.exec(message)) {
    const part =
      /(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])[,\s]*(?:and\s+)?/iy;
    part.lastIndex = lead.lastIndex;
    let total = 0;
    let smallest = 0;
    let end = part.lastIndex;
    for (let match = part.exec(message); match; match = part.exec(message)) {
      smallest = RESET_UNIT_MS[match[2][0].toLowerCase()];
      total += Number(match[1]) * smallest;
      end = part.lastIndex;
    }
    // "6.5 hours", "2h30", "1 week": more of the time follows, unread.
    if (total === 0 || /^\.?\d/.test(message.slice(end))) continue;
    if (smallest >= RESET_UNIT_MS.h) total += smallest;
    if (total > MAX_USAGE_LIMIT_RESET_MS) continue;
    if (longest === undefined || total > longest) longest = total;
  }
  return longest;
}

/**
 * A fallback for adapters that report exhausted accounts as plain errors. The
 * reset time is kept when the error names one.
 */
export function usageLimitFromError(
  message: string,
  now = Date.now(),
): UsageLimit | undefined {
  if (!USAGE_LIMIT_ERROR.test(message)) return undefined;
  const delay = resetDelayFromError(message);
  return delay === undefined ? {} : { resetsAt: now + delay };
}

/** Release the stopped outbox only when the user chooses to recover. */
export function resumeUsageLimitedSession(session: Session): Session {
  if (!session.usageLimit || session.busy) return session;
  return {
    ...session,
    usageLimit: undefined,
    queueStatus: session.queuedMessages?.length ? "active" : undefined,
    queuedMessages: session.queuedMessages?.map((message) => ({
      ...message,
      error: undefined,
    })),
  };
}

/**
 * The chat goes on with the agent it had already picked when the old one hit
 * its limit. The old agent cannot answer, so it is not asked for a recap.
 */
export function leaveLimitForPickedAgent(session: Session): Session {
  if (!session.usageLimit || !session.pendingSwitch) return session;
  return resumeUsageLimitedSession({
    ...session,
    pendingSwitch: { ...session.pendingSwitch, skipOutgoingRecap: true },
  });
}

/**
 * Point a usage-limited session at another account of its provider. When its
 * native transcript was carried to that account, the same provider session
 * resumes there. Otherwise the next turn starts a new provider thread from a
 * handoff brief; the limited account cannot be asked for a recap.
 */
export function withUsageLimitAccount(
  session: Session,
  accountId: string,
  carried: boolean,
): Session {
  if (carried) return { ...session, providerAccountId: accountId };
  return {
    ...session,
    providerAccountId: accountId,
    providerSessionId: undefined,
    pendingSwitch: {
      ...(session.pendingSwitch ?? {
        from: session.harness,
        fromModel: session.model,
        fromSettings: session.modelSettings,
        fromProviderSessionId: session.providerSessionId,
        fromProviderAccountId: session.providerAccountId,
      }),
      skipOutgoingRecap: true,
    },
  };
}

/** Providers can still refuse right at the reset; give them a moment. */
export const USAGE_LIMIT_RESUME_GRACE_MS = 30_000;

/** "3:16 AM · in 4h 42m" today, "Sep 26, 3:16 AM · in 1d 4h" later; null when implausible. */
export function formatUsageLimitReset(
  resetsAt: number,
  now: number,
): string | null {
  if (!plausibleResetAt(resetsAt, now) || resetsAt <= now) return null;
  const remaining = resetsAt - now;
  const reset = new Date(resetsAt);
  const sameDay = reset.toDateString() === new Date(now).toDateString();
  const when = reset.toLocaleString(undefined, {
    ...(sameDay ? {} : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
  return `${when} · in ${formatResetDuration(remaining)}`;
}

/** Idle, armed, and past its reset: time to send the continue turn. */
export function usageLimitResumeDue(session: Session, now: number): boolean {
  const limit = session.usageLimit;
  if (!limit?.resumeAtReset || limit.resetsAt == null || session.busy) {
    return false;
  }
  return now >= limit.resetsAt + USAGE_LIMIT_RESUME_GRACE_MS;
}

/** Desktop-owned contract for the paired phone. Never infer reset windows on the phone. */
export type MobileUsageLimit = {
  token: string;
  resetsAt?: number;
  resumeAtReset: boolean;
  canResume: boolean;
  canAutoResume: boolean;
  resetLabel: string;
  limitation: string;
};

export function usageLimitWaiting(limit: UsageLimit, now: number): boolean {
  return plausibleResetAt(limit.resetsAt, now) && limit.resetsAt > now;
}

export function usageLimitHasReset(limit: UsageLimit, now: number): boolean {
  return plausibleResetAt(limit.resetsAt, now) && limit.resetsAt <= now;
}

export function mobileUsageLimit(
  session: Session,
  now = Date.now(),
): MobileUsageLimit | null {
  const limit = session.usageLimit;
  if (!limit) return null;
  const supported =
    !session.cwd.startsWith("remote://") && !session.worktreeRemoved;
  const waiting = usageLimitWaiting(limit, now);
  const formattedReset =
    waiting && limit.resetsAt != null
      ? formatUsageLimitReset(limit.resetsAt, now)
      : null;
  return {
    token: JSON.stringify([
      session.id,
      session.harness,
      session.model,
      session.providerAccountId,
      session.providerSessionId,
      session.blocks.length,
      session.blocks[session.blocks.length - 1]?.id,
      {
        resetsAt: limit.resetsAt,
        resumeAtReset: limit.resumeAtReset,
        queueWasPaused: limit.queueWasPaused,
      },
      // A manual choice supersedes a phone command for the original schedule.
      limitBlocksAutoHandoff(limit),
    ]),
    resetsAt: limit.resetsAt,
    resumeAtReset: !!limit.resumeAtReset,
    canResume: supported && !session.busy && !waiting,
    canAutoResume: supported && !session.busy && waiting,
    resetLabel: formattedReset
      ? `Resets ${formattedReset}`
      : usageLimitHasReset(limit, now)
        ? "Limit has reset"
        : "Reset time unknown",
    limitation: supported
      ? "Clupiler must be running to resume automatically. Your choice is saved across restarts."
      : session.worktreeRemoved
        ? "This session’s working copy was removed. Open it on desktop to recover."
        : "Continue this session on its remote desktop. Mobile usage-limit recovery is unavailable for this session.",
  };
}

export function validateMobileUsageLimit(
  session: Session,
  token: unknown,
  automatic: boolean,
): MobileUsageLimit {
  const state = mobileUsageLimit(session);
  if (!state)
    throw new Error("This session is no longer paused by a usage limit");
  if (state.token !== token)
    throw new Error(
      "This session changed. Wait for it to refresh and try again.",
    );
  if (!(automatic ? state.canAutoResume : state.canResume))
    throw new Error(
      session.usageLimit &&
        usageLimitWaiting(session.usageLimit, Date.now()) &&
        !automatic
        ? `${state.resetLabel}. Enable Resume at reset or try again after the allowance resets.`
        : "This session cannot continue right now. Check it on desktop and try again.",
    );
  return state;
}
