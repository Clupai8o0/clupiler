import { IS_MAC } from "../../../../platform/tauri/platform";
import { TurnNotReadyError, type HarnessEvent } from "../../core/types";
import { asRecord, buildClaudeUserMessage, stringField, turnStatusFromResult } from "./claudeProtocol";

const delays = [2000, 10000, 30000, 60000, 120000];
const maxRestarts = 2;
// For the whole turn. Progress clears the counts above, so without these a
// step that fails the same way each time would go on, and cost, forever.
const maxTurnRestarts = 5;
const maxTurnDrops = 20;
// This runs in the engine, which has a process, and in the window, which has not.
const onMac = typeof process !== "undefined" && process.platform ? process.platform === "darwin" : IS_MAC;
const machine = onMac ? "Mac" : "computer";
const busyMachine = `This ${machine} is busy or low on memory.`;
export const startTimeout =
  `Claude did not start within 60 seconds, twice. ${busyMachine} Close something, then press Retry.`;
export const slowStart =
  `Claude is taking longer than usual to start. ${busyMachine} Still waiting…`;
export const restartTimeout =
  `Claude was stopped and did not start again within 60 seconds. ${busyMachine} Close something, then send “continue” to carry on.`;
const keepsDropping =
  "Claude keeps losing its connection. Check the internet connection, then send “continue” to carry on.";
const nextMessage = "Claude lost its connection. Going on with your next message…";
const carryOn = "Continue from where you left off.";
const unseen =
  "The messages below may not have reached you. If you have not handled them yet, do that too:";
const connectionFailed =
  "Claude lost its connection 5 times in a row. Check the internet connection, then send “continue” to carry on.";

export function claudeExitReason(code?: number | null): string {
  if (code === 137) {
    return `${onMac ? "macOS" : "The computer"} stopped Claude, most likely to free up memory.`;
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
    ? `The ${machine} went to sleep and Claude lost its connection.`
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

type Message = Record<string, unknown>;

function contentOf(message: Message): unknown[] {
  const content = asRecord(message.message)?.content;
  return Array.isArray(content) ? content : [];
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
  private turnDrops = 0;
  private turnDeaths = 0;
  /** What the user sent that no reply has followed yet. A killed Claude may
   * have taken these with it. `during`: the reply that was made without it.
   * `early`: that reply had been asked for but had not started. */
  private unanswered: Array<{ content: unknown[]; during?: string; early: boolean }> = [];
  private replyId?: string;
  private asked = false;
  private replaced = false;
  private reconnecting = false;
  private pending?: Pending;

  constructor(
    private emit: (event: HarnessEvent) => void,
    private write: (message: Message) => Promise<void>,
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
    this.turnDrops = 0;
    this.turnDeaths = 0;
    this.unanswered = [];
    this.replaced = false;
    this.asked = false;
    this.progress();
  }

  /** Writes the user's message, and keeps it until Claude replies to it. */
  async send(message: Message): Promise<void> {
    const sent = { content: contentOf(message), during: this.replyId, early: this.asked };
    const write = this.deliver(message);
    this.unanswered.push(sent);
    try {
      await write;
    } catch (error) {
      this.unanswered = this.unanswered.filter((other) => other !== sent);
      throw error;
    }
  }

  /** The first message to a replacement brings what the last one may have lost. */
  private deliver(message: Message): Promise<void> {
    const lost = this.replaced ? this.unanswered.flatMap(({ content }) => content) : [];
    if (this.replaced) {
      this.unanswered = this.unanswered.map(({ content }) => ({ content, during: this.replyId, early: false }));
    }
    this.replaced = false;
    this.asked = true;
    if (!lost.length) return this.write(message);
    const content = [...contentOf(message), { type: "text", text: unseen }, ...lost];
    return this.write({ ...message, message: { ...asRecord(message.message), content } });
  }

  replyStarted(id: string | undefined): void {
    this.asked = false;
    if (!id) return;
    this.replyId = id;
    for (const sent of this.unanswered) {
      if (sent.early) {
        sent.early = false;
        sent.during = id;
      }
    }
  }

  /** Claude asks for its next reply with this. */
  toolResult(): void {
    this.progress();
    this.asked = true;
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
      const id = stringField(message, "id");
      this.replyStarted(id);
      // A reply that was already asked for has not seen what came after that.
      this.unanswered = this.unanswered.filter(({ during }) => id && during === id);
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
    options: { limited: boolean; cancelled: boolean; canContinue: boolean; queued: boolean },
    showDiagnostic: (frame: Record<string, unknown>) => void,
  ): ReturnType<typeof turnStatusFromResult> | undefined {
    const diagnostic = this.apiError;
    this.apiError = undefined;
    // With a message queued, Claude asks for its next reply at once.
    this.asked = options.queued;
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
      const dropped = diagnostic?.error === "server_error" || diagnostic?.error === "overloaded";
      if (dropped && options.queued) {
        this.reconnecting = true;
        this.emit(connectionStatus(nextMessage));
        return { status: "failed" };
      }
      if (dropped && options.canContinue) {
        if (++this.turnDrops > maxTurnDrops) {
          return { status: "failed", error: keepsDropping };
        }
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
    if (!this.accepted || ++this.turnDeaths > maxTurnRestarts) return false;
    this.replaced = true;
    this.asked = false;
    return this.schedule(restart(++this.deaths), resume);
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
  async steer(message: Message): Promise<void> {
    let pending = this.pending;
    if (!pending || pending.state === "writing") return this.send(message);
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
      await this.send(message);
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
            await this.deliver(buildClaudeUserMessage({ text: carryOn }));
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
