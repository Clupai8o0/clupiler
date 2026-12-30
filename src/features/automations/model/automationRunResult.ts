import { retryOnce } from "../../../shared/lib/retryOnce";
import { updateAutomationRun, type AutomationRunStatus } from "./automations";

export async function saveAutomationRunResult(
  runId: string,
  status: AutomationRunStatus,
  options: Parameters<typeof updateAutomationRun>[2],
  deps: { show: (message: string) => void; update?: typeof updateAutomationRun },
): Promise<void> {
  const update = deps.update ?? updateAutomationRun;
  try {
    await retryOnce(() => update(runId, status, options));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    try {
      await deps.show(
        `This run ended (${status}), but its result could not be saved: ${detail}. It may still show as running.`,
      );
    } catch {
      // The run's chat may already be gone.
    }
  }
}
