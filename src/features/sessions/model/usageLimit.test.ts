import { describe, expect, it } from "vitest";
import { newSession, type Session } from "./session";
import {
  formatUsageLimitReset,
  MAX_USAGE_LIMIT_RESET_MS,
  mobileUsageLimit,
  USAGE_LIMIT_RESUME_GRACE_MS,
  usageLimitHasReset,
  usageLimitResumeDue,
  usageLimitFromError,
  usageLimitWaiting,
  leaveLimitForPickedAgent,
  resumeUsageLimitedSession,
  withUsageLimitAccount,
} from "./usageLimit";

function limited(patch: Partial<Session> = {}): Session {
  return {
    ...newSession("codex", "/tmp/project"),
    usageLimit: { resetsAt: 10_000, resumeAtReset: true },
    ...patch,
  };
}

describe("usageLimitResumeDue", () => {
  it("waits for the reset plus a grace period", () => {
    expect(usageLimitResumeDue(limited(), 10_000)).toBe(false);
    expect(
      usageLimitResumeDue(limited(), 10_000 + USAGE_LIMIT_RESUME_GRACE_MS),
    ).toBe(true);
  });

  it("only resumes idle sessions the user armed", () => {
    const later = 10_000 + USAGE_LIMIT_RESUME_GRACE_MS;
    expect(usageLimitResumeDue(limited({ busy: true }), later)).toBe(false);
    expect(
      usageLimitResumeDue(limited({ usageLimit: { resetsAt: 10_000 } }), later),
    ).toBe(false);
    expect(
      usageLimitResumeDue(
        limited({ usageLimit: { resumeAtReset: true } }),
        later,
      ),
    ).toBe(false);
  });
});

describe("provider error fallback", () => {
  it.each([
    "You've hit your usage limit.",
    "Quota exceeded for this account",
    "insufficient_quota",
    "Credit balance is too low",
    "Monthly limit exceeded",
  ])("recognizes an exhausted account: %s", (message) => {
    expect(usageLimitFromError(message)).toEqual({});
  });

  it.each([
    "429: rate limit exceeded, retry in 3 seconds",
    "Server overloaded",
    "Context window exceeded",
    "Invalid API key",
    "Network timeout",
  ])("keeps other failures out of usage recovery: %s", (message) => {
    expect(usageLimitFromError(message)).toBeUndefined();
  });
});

it("only releases the outbox of an idle usage-limited session", () => {
  const session = limited({
    queueStatus: "paused",
    queuedMessages: [
      {
        id: "head",
        text: "Check tests",
        attachments: [],
        error: "Quota exceeded",
      },
    ],
  });
  const resumed = resumeUsageLimitedSession(session);
  expect(resumed.usageLimit).toBeUndefined();
  expect(resumed.queueStatus).toBe("active");
  expect(resumed.queuedMessages).toEqual([
    { id: "head", text: "Check tests", attachments: [], error: undefined },
  ]);
  expect(resumeUsageLimitedSession({ ...session, busy: true }).usageLimit).toBe(
    session.usageLimit,
  );
  const ordinary = { ...session, usageLimit: undefined };
  expect(resumeUsageLimitedSession(ordinary)).toBe(ordinary);
});

describe("formatUsageLimitReset", () => {
  it("shows the time and what is left", () => {
    const now = new Date(2026, 8, 25, 22, 34).getTime();
    const today = new Date(2026, 8, 25, 23, 50).getTime();
    expect(formatUsageLimitReset(today, now)).toMatch(/ · in 1h 16m$/);
    const tomorrow = new Date(2026, 8, 26, 3, 16).getTime();
    expect(formatUsageLimitReset(tomorrow, now)).toMatch(/26.* · in 4h 42m$/);
  });

  it("treats far-future, epoch 0, past, and seconds-valued inputs as unknown", () => {
    const now = Date.UTC(2026, 11, 16, 4, 0, 0);
    const farFuture = Date.UTC(2100, 0, 1, 0, 0, 0);
    const overMonth = now + MAX_USAGE_LIMIT_RESET_MS + 60_000;
    const inSeconds = Math.floor((now + 3600_000) / 1000);

    expect(formatUsageLimitReset(farFuture, now)).toBeNull();
    expect(formatUsageLimitReset(overMonth, now)).toBeNull();
    expect(formatUsageLimitReset(0, now)).toBeNull();
    expect(formatUsageLimitReset(now - 60_000, now)).toBeNull();
    expect(formatUsageLimitReset(inSeconds, now)).toBeNull();

    for (const bad of [farFuture, overMonth, 0, inSeconds]) {
      const s = limited({ usageLimit: { resetsAt: bad } });
      expect(usageLimitWaiting(s.usageLimit!, now)).toBe(false);
      expect(usageLimitHasReset(s.usageLimit!, now)).toBe(false);
      expect(mobileUsageLimit(s, now)?.resetLabel).toBe("Reset time unknown");
    }
  });
});

describe("withUsageLimitAccount", () => {
  it("keeps the provider session when the transcript was carried over", () => {
    const original = limited({
      providerSessionId: "thread-1",
      providerAccountId: "personal",
    });
    const next = withUsageLimitAccount(original, "work", true);
    expect(next.providerAccountId).toBe("work");
    expect(next.providerSessionId).toBe("thread-1");
    expect(next.pendingSwitch).toBeUndefined();
  });

  it("hands off to a new provider session without asking the limited account", () => {
    const original = limited({
      providerSessionId: "thread-1",
      providerAccountId: "personal",
    });
    const next = withUsageLimitAccount(original, "work", false);
    expect(next.providerAccountId).toBe("work");
    expect(next.providerSessionId).toBeUndefined();
    expect(next.pendingSwitch).toMatchObject({
      from: "codex",
      fromProviderSessionId: "thread-1",
      fromProviderAccountId: "personal",
      skipOutgoingRecap: true,
    });
  });
});

describe("usageLimitFromError, Antigravity's wording", () => {
  const hour = 60 * 60 * 1000;

  // Read from the CLI at a real limit, 31 Dec 2026.
  it("reads the CLI's quota error as a usage limit, with its reset time", () => {
    expect(
      usageLimitFromError(
        "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 102h33m18s.",
        1_000,
      ),
    ).toEqual({ resetsAt: 1_000 + 102 * hour + 33 * 60_000 + 18_000 });
  });

  it("reads the quota description as a usage limit, with its reset time", () => {
    expect(
      usageLimitFromError(
        "You have hit your weekly limit, it refreshes in 4 days, 6 hours.",
        1_000,
      ),
      // Given to the hour: the reset may be up to an hour later, so one is added.
    ).toEqual({ resetsAt: 1_000 + (4 * 24 + 7) * hour });
  });

  // The other limit strings in the installed CLI.
  it.each([
    "Third-party quota reached.",
    "Model quota reached",
    "Quota limit reached",
    "You've hit your 5-hour limit.",
    "You have hit your five-hour limit",
    "You've hit your 5-hour usage limit",
    "You have hit your weekly usage limit",
    "Error: Individual quota reached.",
  ])("reads %s as a usage limit with no reset time", (message) => {
    expect(usageLimitFromError(message)).toEqual({});
  });

  it.each([
    "Rate limit: too many requests, retry in 2s",
    "Requests per minute quota reached, retry in 12s",
    "Disk quota reached",
    "Disk quota limit reached",
    "Requests per minute quota limit reached, retry in 12s",
    "Per-minute model quota reached",
    "Antigravity exited",
    "The request reached the server but the model refused",
  ])("does not read %s as a usage limit", (message) => {
    expect(usageLimitFromError(message)).toBeUndefined();
  });

  it.each([
    ["Usage limit reached. Resets in 3 months.", "a unit it does not know"],
    ["Usage limit reached. Resets in 900h.", "further out than a billing month"],
    ["Usage limit reached. Resets in 0s.", "no time at all"],
    ["Usage limit reached. Try again later.", "no reset in the text"],
    ["Usage limit reached. Resets in 4 days, 6.5 hours", "a fraction it would cut short"],
    ["Usage limit reached. Resets in 2 days 1 week", "a unit it does not know after one it does"],
    ["Usage limit reached. Resets in 2h30", "a bare number after the last unit"],
  ])("keeps the limit but no reset time for %s (%s)", (message) => {
    expect(usageLimitFromError(message, 1_000)).toEqual({});
  });

  it("reads minutes and seconds written out", () => {
    expect(
      usageLimitFromError("Weekly limit reached, resets in 2 hrs and 5 mins", 0),
    ).toEqual({ resetsAt: 2 * hour + 5 * 60_000 });
  });

  it("takes the longest wait when the text names more than one", () => {
    expect(
      usageLimitFromError("Requests reset in 30s. Weekly limit reached, resets in 90m.", 0),
    ).toEqual({ resetsAt: 90 * 60_000 });
  });
});

describe("leaveLimitForPickedAgent", () => {
  const pendingSwitch = { from: "claude" as const, fromModel: "old", fromSettings: {} };

  it("lifts the old agent's limit and never asks that agent for a recap", () => {
    const session = limited({
      harness: "codex",
      pendingSwitch,
      queuedMessages: [{ id: "q1", text: "q1", attachments: [] }],
      queueStatus: "paused",
    });
    const next = leaveLimitForPickedAgent(session);
    expect(next.usageLimit).toBeUndefined();
    expect(next.queueStatus).toBe("active");
    expect(next.pendingSwitch).toMatchObject({ from: "claude", skipOutgoingRecap: true });
  });

  it("changes nothing without a limit, and keeps a switch that never met one as it was", () => {
    const session = { ...newSession("codex", "/tmp/project"), pendingSwitch };
    expect(leaveLimitForPickedAgent(session)).toBe(session);
  });
});
