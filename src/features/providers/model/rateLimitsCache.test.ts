import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fetchClaudeRateLimits } from "./rateLimitsFetch";
import { errorRateLimits, idleRateLimits, RATE_LIMIT_RETRY_MS } from "./rateLimits";
import {
  clearCachedRateLimits,
  getCachedRateLimits,
  loadRateLimits,
} from "./rateLimitsCache";

vi.mock("./rateLimitsFetch", () => ({
  fetchClaudeRateLimits: vi.fn(),
  fetchCodexRateLimits: vi.fn(),
  fetchDevinRateLimits: vi.fn(),
  fetchOpencodeGoRateLimits: vi.fn(),
}));
const fetch = vi.mocked(fetchClaudeRateLimits);
const ok = { ...idleRateLimits("claude"), status: "ok" as const, updatedAt: 1 };

beforeEach(() => {
  vi.useFakeTimers();
  clearCachedRateLimits();
  fetch.mockReset();
});
afterEach(() => vi.useRealTimers());

it("reads an account again after a failed read, once its wait is over", async () => {
  fetch.mockResolvedValueOnce(errorRateLimits("claude", "offline"));
  await loadRateLimits("claude");
  await loadRateLimits("claude");
  expect(fetch).toHaveBeenCalledTimes(1);

  fetch.mockResolvedValueOnce(ok);
  vi.advanceTimersByTime(RATE_LIMIT_RETRY_MS);
  await loadRateLimits("claude");
  expect(getCachedRateLimits("claude").status).toBe("ok");

  // A good read is kept for the window's life, as before.
  vi.advanceTimersByTime(60 * RATE_LIMIT_RETRY_MS);
  await loadRateLimits("claude");
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("waits longer after each failure in a row, up to 15 minutes", async () => {
  fetch.mockRejectedValue(new Error("offline"));
  await loadRateLimits("claude");
  const waits = [1, 2, 4, 8, 15, 15];
  for (const [index, minutes] of waits.entries()) {
    vi.advanceTimersByTime(minutes * 60_000 - 1);
    await loadRateLimits("claude");
    expect(fetch).toHaveBeenCalledTimes(index + 1);
    vi.advanceTimersByTime(1);
    await loadRateLimits("claude");
    expect(fetch).toHaveBeenCalledTimes(index + 2);
  }
});
