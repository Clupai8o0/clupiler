import { TurnNotReadyError, type HarnessEvent } from "../../core/types";
import { asRecord, stringField, turnStatusFromResult } from "./claudeProtocol";

const delays = [2000, 10000, 30000, 60000, 120000];
const maxRestarts = 2;
export const startTimeout =
  "Claude did not start within 60 seconds, twice. This Mac is busy or low on memory. Close something, then press Retry.";
export const slowStart =
  "Claude is taking longer than usual to start. This Mac is busy or low on memory. Still waiting…";
const connectionFailed =
  "Claude lost its connection 5 times in a row. Check the internet connection, then send “continue” to carry on.";

export function claudeExitReason(code?: number | null): string {
  if (code === 137) {
    return "macOS stopped Claude, most likely to free up memory.";
  }
  return code == null
    ? "Claude stopped unexpectedly."
    : `Claude stopped unexpectedly (exit code ${code}).`;
}

export function connectionStatus(text: string): HarnessEvent {
  return { type: "status", key: "claude-connection", text };
}

function retryText(rec: Record<string, unknown>): string | undefined {
  const { attempt, max_retries, error_status } = rec;
  if (
    typeof attempt !== "number" ||
    attempt < 2 ||
    typeof max_retries !== "number"
  ) {
    return;
  }
  const reason =
    typeof error_status === "number"
      ? `Claude's servers are busy (${error_status}). Trying again`
      : "Connection to Claude dropped. Reconnecting";
  return `${reason} (try ${attempt} of ${max_retries})…`;
}

function continuation(attempt: number, slept: boolean) {
  const delay = delays[attempt - 1];
  if (!delay) return;
  const reason = slept
    ? "The Mac went to sleep and Claude lost its connection."
    : "Claude lost its connection.";
  return {
    delay,
    text: `${reason} Carrying on (try ${attempt} of ${delays.length})…`,
  };
}

function restart(attempt: number) {
  if (attempt > maxRestarts) return;
  return {
    delay: 3000,
    text: `${claudeExitReason(137)} Restarting it (try ${attempt} of ${maxRestarts})…`,
  };
}

type Pending = {
  timer: ReturnType<typeof setTimeout>;
  steers: Array<(ready?: Pending) => void>;
  plan: { delay: number; text: string };
  /** "busy": Claude woke up by itself, so the continue waits for that result. */
  state: "restart" | "continue" | "busy" | "writing";
};

/** One turn, possibly spanning several CLI results and child processes. */
export class ClaudeRecovery {
  accepted = false;
  private apiError?: Record<string, unknown>;
  private drops = 0;
  private deaths = 0;
  private reconnecting = false;
  private pending?: Pending;

  constructor(
    private emit: (event: HarnessEvent) => void,
    private sendContinue: () => Promise<void>,
    private fail: (error: Error) => void,
  ) {}

  get waiting(): boolean {
    const state = this.pending?.state;
    return state === "restart" || state === "continue";
  }

  /** A background wake is running, not the turn itself. */
  get busy(): boolean {
    return this.pending?.state === "busy";
  }

  reset(): void {
    this.cancel();
    this.accepted = false;
    this.progress();
  }

  retry(rec: Record<string, unknown>): void {
    const text = retryText(rec);
    if (text) {
      this.reconnecting = true;
      this.emit(connectionStatus(text));
    }
  }

  /** Claude started working by itself while the continue was still waiting. */
  woke(): void {
    if (this.pending?.state === "continue") {
      clearTimeout(this.pending.timer);
      this.pending.state = "busy";
    }
  }

  /** That work is over. Returns false if there was none to end. */
  wakeEnded(): boolean {
    return !!this.pending && this.busy && this.schedule(this.pending.plan);
  }

  reconnected(): void {
    this.woke();
    if (this.reconnecting) {
      this.reconnecting = false;
      this.emit(connectionStatus("Reconnected to Claude."));
    }
  }

  /** Returns true for an API diagnostic held until the result classifies it. */
  assistant(rec: Record<string, unknown>): boolean {
    const message = asRecord(rec.message);
    if (
      rec.is_api_error_message === true ||
      (message?.model === "<synthetic>" && rec.error)
    ) {
      this.apiError = rec;
      return rec.error !== "rate_limit";
    }
    if (
      message?.model !== "<synthetic>" &&
      !rec.is_aborted &&
      !rec.aborted &&
      rec.error !== "aborted" &&
      message?.stop_reason !== "aborted"
    ) {
      this.progress();
      this.reconnected();
    }
    return false;
  }

  progress(): void {
    this.apiError = undefined;
    this.drops = 0;
    this.deaths = 0;
  }

  /** Undefined means the same turn is waiting for another attempt. */
  result(
    rec: Record<string, unknown>,
    options: { limited: boolean; cancelled: boolean; canContinue: boolean },
    showDiagnostic: (frame: Record<string, unknown>) => void,
  ): ReturnType<typeof turnStatusFromResult> | undefined {
    const diagnostic = this.apiError;
    this.apiError = undefined;
    const result = turnStatusFromResult(rec);
    if (options.cancelled) {
      // A wake that ends well does not finish the turn that was stopped.
      return this.busy ? { ...result, status: "cancelled" } : result;
    }
    // A queued prompt is next in line, so it takes over from the continue.
    if (!options.canContinue) this.drop();
    // A CLI API failure can carry subtype "success". Leave rate limits on
    // their existing path, including the original assistant transcript.
    const limited = options.limited || diagnostic?.error === "rate_limit";
    if (
      rec.is_error === true &&
      rec.terminal_reason === "api_error" &&
      !limited
    ) {
      if (
        options.canContinue &&
        (diagnostic?.error === "server_error" ||
          diagnostic?.error === "overloaded")
      ) {
        const plan = continuation(
          ++this.drops,
          diagnostic.api_error === "computer_slept",
        );
        if (this.schedule(plan)) return;
        return { status: "failed", error: connectionFailed };
      }
      return {
        status: "failed",
        error:
          stringField(rec, "result") ?? result.error ?? "Claude turn failed.",
      };
    }
    // The background wake is done; the interrupted work still is not.
    if (options.canContinue && !limited && !rec.is_error && this.wakeEnded()) {
      return;
    }
    this.drop();
    if (diagnostic && diagnostic.error !== "rate_limit") {
      showDiagnostic(diagnostic);
    }
    if (result.status === "completed" && !rec.is_error) this.reconnected();
    return result;
  }

  restart(resume: () => Promise<void>): boolean {
    this.apiError = undefined;
    return this.accepted && this.schedule(restart(++this.deaths), resume);
  }

  /** Ends recovery, and takes back a line that still promises to carry on. */
  cancel(): void {
    this.drop();
    if (this.reconnecting) {
      this.reconnecting = false;
      this.emit(connectionStatus(""));
    }
  }

  private drop(): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = undefined;
    clearTimeout(pending.timer);
    for (const ready of pending.steers) ready();
  }

  /** A steer is itself the next prompt. Only a dead child needs to wait. */
  async steer(write: () => Promise<void>): Promise<void> {
    let pending = this.pending;
    if (!pending || pending.state === "writing") return write();
    if (pending.state === "restart") {
      const { steers } = pending;
      pending = await new Promise<Pending | undefined>((resolve) =>
        steers.push(resolve),
      );
      if (!pending || this.pending !== pending) {
        throw new TurnNotReadyError("Claude did not restart");
      }
    }
    clearTimeout(pending.timer);
    pending.state = "writing";
    try {
      await write();
    } catch (error) {
      if (this.pending === pending) this.writeFailed(error);
      throw error;
    } finally {
      if (this.pending === pending) this.pending = undefined;
    }
  }

  private writeFailed(error: unknown): void {
    this.cancel();
    this.fail(error instanceof Error ? error : new Error(String(error)));
  }

  private schedule(
    plan: { delay: number; text: string } | undefined,
    resume?: () => Promise<void>,
  ): boolean {
    if (!plan) return false;
    // A replacement killed before initialize can still have steers waiting.
    const steers = this.pending?.steers.splice(0) ?? [];
    this.drop();
    const pending: Pending = {
      state: resume ? "restart" : "continue",
      steers,
      plan,
      timer: setTimeout(async () => {
        try {
          if (resume) await resume();
          if (this.pending !== pending) return;
          if (pending.steers.length) {
            for (const ready of pending.steers.splice(0)) ready(pending);
          } else {
            pending.state = "writing";
            await this.sendContinue();
            if (this.pending === pending) this.pending = undefined;
          }
        } catch (error) {
          if (this.pending === pending) this.writeFailed(error);
        }
      }, plan.delay),
    };
    this.pending = pending;
    this.reconnecting = true;
    this.emit(connectionStatus(plan.text));
    return true;
  }
}
