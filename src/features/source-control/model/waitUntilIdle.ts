/**
 * Resolve once a chat's turn has ended, so "Merge into <branch>" can be
 * pressed while the agent is still working. `isBusy` returns undefined when
 * the chat is gone, which rejects.
 */
export async function waitUntilIdle(
  isBusy: () => boolean | undefined,
  {
    intervalMs = 250,
    timeoutMs = 30 * 60_000,
    timeoutError = "The turn is still running. Try the merge again when it ends.",
  }: { intervalMs?: number; timeoutMs?: number; timeoutError?: string } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const busy = isBusy();
    if (busy === undefined) {
      throw new Error("This chat was closed before its turn ended.");
    }
    if (!busy) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(timeoutError);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
