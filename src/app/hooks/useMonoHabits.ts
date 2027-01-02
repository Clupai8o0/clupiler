import { useEffect, useRef } from "react";
import { retryOnce } from "../../shared/lib/retryOnce";
import { CLIENT_HARNESSES, clientHarnessNames } from "../../features/orchestration/model/modelRoles";
import type { ControlOutcome } from "../../features/orchestration/model/orchestration";
import {
  newSession,
  type Block,
  type MonoSpawnedSession,
  type Session,
} from "../../features/sessions/model/session";
import {
  findMono,
  listMonos,
  monoLook,
} from "../../features/monos/model/mono";
import { loadMonoFiles } from "../../features/monos/model/monoFiles";
import { afterPrecheckSkip, checkHabit, precheckState } from "../../features/monos/model/habitPrecheck";
import { isRemoteProjectPath } from "../../features/projects/model/recents";
import { powerTimer } from "../../features/power/model/powerTimers";
import { habitRunMode } from "../../features/sessions/model/guardLowered";
import {
  artifactCards,
  type ArtifactCard,
} from "../../features/artifacts/artifacts";
import {
  afterRun,
  afterSkip,
  claimHabit,
  clearHabitRun,
  dueHabits,
  HABIT_APPROVAL_WAIT_MS,
  HABIT_RUN_TIMEOUT_MS,
  HABIT_SKIP_MISSED,
  habitReport,
  habitRunLaunches,
  isRelayed,
  habitRunPrompt,
  loadHabits,
  markHabitRun,
  setHabitRunning,
  subscribeCheckHabitsNow,
  updateHabits,
  type Habit,
  type HabitOutcome,
} from "../../features/monos/model/monoHabits";

const TICK_MS = 60_000;

/**
 * Only the newest scheduler runs habits. A hot reload in development can
 * leave an older copy of this hook running beside the new one, with its own
 * idea of what is running; the newest claims the window and the rest stop.
 */
const OWNER = "__monoHabitsScheduler";
type OwnedWindow = Window & { [OWNER]?: symbol };

export type MonoHabitHost = {
  sessions(): Session[];
  /** Rejects if the current policy cannot be read. */
  clientToday(paths: string[]): Promise<boolean>;
  /** Loads a session into the app if it is not open. */
  open(sessionId: string): Promise<Session | undefined>;
  /** Adds a hidden session to the app's state. */
  add(session: Session): void;
  /** Sends a turn and resolves once it settles. */
  run(sessionId: string, prompt: string): Promise<ControlOutcome>;
  /** Stops a session if it is busy, then deletes it. */
  remove(sessionId: string): Promise<void>;
  /** Adds a message to the Mono's chat and lets the user know. */
  post(
    monoSessionId: string,
    habit: Habit,
    text: string,
    title: string,
    artifacts?: ArtifactCard[],
    launches?: MonoSpawnedSession[],
  ): void;
  /** Puts an approval the run is waiting on to the user, in the Mono's chat. */
  askApproval(
    monoSessionId: string,
    habit: Habit,
    runId: string,
    block: Block,
  ): void;
  /** Withdraws the run's unanswered approvals from the chat once it ends. */
  endApprovals(runId: string): void;
};

const POLL_MS = 2_000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The last thing the run said, which is its message to the user. */
function finalReply(session: Session | undefined): string {
  if (!session) return "";
  for (let i = session.blocks.length - 1; i >= 0; i--) {
    const block = session.blocks[i];
    if (block.role === "user") break;
    if (block.role === "assistant" && !block.tool && block.text.trim())
      return block.text;
  }
  return "";
}

/**
 * Sends the run's turn and waits for it, relaying any approval it asks for to
 * the Mono's chat. Only time spent working counts toward the timeout; time
 * waiting on the user has its own, much longer limit.
 */
async function watchRun(
  host: MonoHabitHost,
  monoId: string,
  habit: Habit,
  runId: string,
  prompt: string,
  onWaiting: () => void,
): Promise<ControlOutcome> {
  let settled: ControlOutcome | undefined;
  const turn = host.run(runId, prompt).then(
    (outcome) => (settled = outcome),
    (error: unknown) =>
      (settled = {
        status: "failed",
        text: "",
        error: errorText(error),
      }),
  );
  let working = 0;
  let waiting = 0;
  // Answering consumes the relay before the agent updates its approval block.
  const asked = new Set<string>();
  while (!settled) {
    await Promise.race([turn, new Promise((r) => setTimeout(r, POLL_MS))]);
    if (settled) break;
    const pending =
      host
        .sessions()
        .find((session) => session.id === runId)
        ?.blocks.filter((block) => block.approval && !block.approval.decided) ??
      [];
    for (const block of pending) {
      if (asked.has(block.id) || isRelayed(runId, block.approval!.requestId)) continue;
      host.askApproval(monoId, habit, runId, block);
      asked.add(block.id);
    }
    if (pending.length) {
      if (!waiting) onWaiting();
      waiting += POLL_MS;
    } else {
      working += POLL_MS;
    }
    if (working >= HABIT_RUN_TIMEOUT_MS || waiting >= HABIT_APPROVAL_WAIT_MS)
      return {
        status: "failed",
        text: "",
        error:
          waiting >= HABIT_APPROVAL_WAIT_MS
            ? "Nobody answered its approval request."
            : "It took too long and was stopped.",
      };
  }
  return settled;
}

/** Report both failures, but only a failed removal can keep a run alive. */
async function removeRun(
  host: MonoHabitHost,
  runId: string,
  fail: (error: unknown) => void,
): Promise<boolean> {
  try {
    host.endApprovals(runId);
  } catch (error) {
    fail(error);
  }
  try {
    await retryOnce(() => host.remove(runId));
    return true;
  } catch (error) {
    fail(`The run ended, but its hidden chat could not be removed: ${errorText(error)}`);
    return false;
  }
}

/**
 * Runs each Mono's habits on schedule while the app is open: in a hidden
 * session of its own, posting to the Mono's chat only when the run has
 * something to say. Start one at a time across all Monos until a run
 * finishes or needs the user to answer an approval.
 */
export function useMonoHabits(host: MonoHabitHost, enabled = true) {
  const hostRef = useRef(host);
  hostRef.current = host;

  useEffect(() => {
    if (!enabled) return;
    const owner = Symbol("mono-habits");
    (window as OwnedWindow)[OWNER] = owner;
    let stopped = false;
    let running = false;
    // A check asked for mid-run happens as soon as that run ends.
    let checkAgain = false;
    const ownsSchedule = () => !stopped && (window as OwnedWindow)[OWNER] === owner;
    const held = new Map<string, { monoId: string; habitId: string }>();
    const stillOpen = (runId: string) => hostRef.current.sessions().some((s) => s.id === runId);
    const releaseHeld = (runId: string) => {
      const entry = held.get(runId);
      if (!entry) return;
      held.delete(runId);
      clearHabitRun(runId);
      setHabitRunning(entry.habitId, undefined, entry.monoId);
    };
    const stop = () => {
      stopped = true;
      for (const runId of held.keys()) releaseHeld(runId);
    };

    const runHabit = async (
      monoId: string,
      monoSessionId: string,
      habitId: string,
      onWaiting: () => void,
    ) => {
      const host = hostRef.current;
      const opened = await host.open(monoSessionId);
      if (!opened || stopped || !findMono(monoId)) return;
      const files = await loadMonoFiles(monoId);
      const record = findMono(monoId);
      if (stopped || !record) {
        return;
      }
      // The chat's own checkout counts too: a client can own just the worktree.
      const liveChat = () => hostRef.current.sessions().find((s) => s.id === monoSessionId) ?? opened;
      const folders = (session: Session, projects: string[]) => [
        session.cwd, ...(session.worktreeCwd ? [session.worktreeCwd] : []), ...projects, files.dir,
      ];
      const paths = folders(liveChat(), record.projects);
      let client = false;
      let policyError: string | undefined;
      const readPolicy = async () => {
        try {
          client = await hostRef.current.clientToday(paths);
        } catch (error) {
          client = true;
          policyError = errorText(error);
        }
      };
      await readPolicy();
      if (stopped || !findMono(monoId)) {
        return;
      }
      const now = Date.now();
      // Claim after preparation, from the latest definition. A queued habit
      // may have been removed, paused, rescheduled or claimed in another window.
      const habit = await claimHabit(monoId, habitId, now, ownsSchedule);
      if (!habit) return;
      // The file has advanced, but claimHabit returns the definition it claimed.
      const dueAt = habit.nextRunAt;
      let skipReason: string | undefined;
      let runId: string | undefined;
      let result: { kind: HabitOutcome; report?: string; error?: string } = { kind: "quiet" };
      const fail = (error: unknown) => {
        const message = errorText(error);
        result = { kind: "failed", error: result.error ? `${result.error}\n${message}` : message };
      };
      const needsCheck = habit.precheck && !habit.runRequested;
      const prepare = () => {
        const current = findMono(monoId);
        if (!current || current.sessionId !== monoSessionId || !ownsSchedule()) {
          skipReason = "The habit stopped before it could run";
          return;
        }
        const mono = liveChat();
        // Operator uses the live roster. A folder added during the read was never checked.
        const currentPaths = folders(mono, current.projects);
        const unchecked = currentPaths.some((path) => !paths.includes(path));
        const clientOnly = client || unchecked || habit.clientOnly;
        if (needsCheck && currentPaths.some(isRemoteProjectPath)) {
          skipReason = "Checks can't run on a remote host";
          return;
        }
        if (clientOnly && !CLIENT_HARNESSES.includes(mono.harness)) {
          const message = `This client habit requires ${clientHarnessNames("or")}.`;
          throw new Error(policyError ? `${message} ${policyError}` : message);
        }
        return { current, clientOnly, mono };
      };
      const start = async () => {
        setHabitRunning(habit.id, now, monoId);
        // Another window may have held the claim lock during a policy change.
        if (needsCheck && !client && !CLIENT_HARNESSES.includes(liveChat().harness)) {
          await readPolicy();
        }
        let prepared = prepare();
        if (!prepared) return;
        if (needsCheck) {
          skipReason = await checkHabit(monoId, habit, files.dir);
          if (skipReason) return;
          // A check can take 30 seconds. Keep any earlier restriction and
          // pick up new ones before reloading the habit and its approval.
          if (!client) await readPolicy();
          const saved = await loadHabits(monoId).catch(() => undefined);
          if (!saved) {
            skipReason = "Could not reload the habit after the check";
            return;
          }
          const latest = saved.find((entry) => entry.id === habit.id);
          if (
            !latest?.enabled ||
            latest.precheck !== habit.precheck ||
            latest.clientOnly !== habit.clientOnly ||
            latest.runtimeMode !== habit.runtimeMode ||
            precheckState(monoId, latest) !== "approved"
          ) {
            skipReason = "The habit or its check changed before it could run";
            return;
          }
          prepared = prepare();
          if (!prepared) return;
        }
        const { current, clientOnly, mono } = prepared;
        const look = monoLook(current);
        // Legacy habits keep their existing mode; approvals go to the user below.
        // A Mono moved to a provider without the full-access check has its
        // chat on Auto; its habit runs follow until it moves back.
        const runtimeMode = habitRunMode(habit.runtimeMode, mono.harness, `mono:${monoId}`);
        const run: Session = {
          ...newSession(mono.harness, mono.cwd, mono.model, runtimeMode, mono.modelSettings),
          habitDelegation: { runtimeMode, clientOnly },
          title: `${look.name} · ${habit.name}`,
          ephemeral: true,
        };
        runId = run.id;
        markHabitRun(runId, monoId);
        host.add(run);
        // /operator gives the run the same app access the Mono has.
        const prompt = `/operator ${habitRunPrompt(look, files, habit, now)}`;
        const outcome = await watchRun(host, mono.id, habit, runId, prompt, onWaiting)
          .catch((error): ControlOutcome => ({
            status: "failed", text: "", error: errorText(error),
          }));
        if (outcome.status !== "completed") fail(outcome.error ?? "The run did not finish.");
        const session = host.sessions().find((s) => s.id === runId);
        const reply = finalReply(session) || outcome.text;
        const launches = habitRunLaunches(runId);
        const report =
          outcome.status === "completed" ? habitReport(reply) : undefined;
        // Sessions it started are listed only through the Mono's chat, so a
        // run that started one posts even when it has nothing else to say.
        if (report || launches.length)
          host.post(
            monoSessionId,
            habit,
            report ??
              (launches.length === 1
                ? "Started a session."
                : `Started ${launches.length} sessions.`),
            look.name,
            artifactCards(session?.blocks ?? []),
            launches,
          );
        if (report) result = { kind: "posted", report };
      };
      await start().catch(fail);
      // Deliver the reply and session links first. A cleanup failure still
      // belongs in history, but mustn't hide an earlier failure.
      const removed = !runId || await removeRun(host, runId, fail);
      const saveResult = (retry = false) =>
        updateHabits(monoId, (habits) => ({
          habits: habits.map((entry) => {
            if (entry.id !== habit.id) return entry;
            if (retry && entry.runs?.some((run) => skipReason
              ? run.outcome === "skipped" && run.at === dueAt
              : run.at === now)) return entry;
            return skipReason
              ? afterPrecheckSkip(entry, dueAt, skipReason)
              : afterRun(entry, Date.now(), { ...result, startedAt: now });
          }),
          result: undefined,
        }));
      try {
        // A transient write failure must not replay a Run now request that
        // arrived while we waited. Retry the result while still marked active.
        await saveResult().catch(() => saveResult(true));
      } finally {
        // A later tick may release the hold, so only hand it over after saving.
        if (runId && !removed && ownsSchedule() && stillOpen(runId)) {
          held.set(runId, { monoId, habitId: habit.id });
        } else {
          if (runId) clearHabitRun(runId);
          setHabitRunning(habit.id, undefined, monoId);
        }
      }
    };

    const tick = async () => {
      if (!ownsSchedule()) return stop();
      if (running) {
        checkAgain = true;
        return;
      }
      running = true;
      checkAgain = false;
      try {
        // Try each held chat once before deciding which habits are free to run.
        for (const runId of [...held.keys()]) {
          if (!ownsSchedule()) return stop();
          try {
            await hostRef.current.remove(runId);
          } catch {
            if (stillOpen(runId)) continue;
          }
          releaseHeld(runId);
        }
        for (const { id, sessionId } of listMonos()) {
          if (stopped) return;
          // Operator setup also saves a chat, even before the first turn.
          if (!sessionId) continue;
          const now = Date.now();
          const stored = await loadHabits(id).catch((error) => {
            console.warn(`Could not load habits for ${id}`, error);
            return [];
          });
          const { run, skipped } = dueHabits(stored, now, id);
          if (!run.length && !skipped.length) continue;
          if (skipped.length) {
            await updateHabits(id, (habits) => {
              const now = Date.now();
              const stale = new Set(
                dueHabits(habits, now, id).skipped.map((habit) => habit.id),
              );
              return {
                habits: habits.map((habit) =>
                  stale.has(habit.id) ? afterSkip(habit, now, HABIT_SKIP_MISSED) : habit,
                ),
                result: undefined,
              };
            }).catch((error) => {
              console.warn(`Could not record skipped habits for ${id}`, error);
            });
          }
          for (const habit of run) {
            if (stopped) return;
            // An approval releases this tick. The same run keeps polling and
            // stays active until its result is saved, then asks for a fresh tick.
            await new Promise<void>((next) => {
              let waiting = false;
              void runHabit(id, sessionId, habit.id, () => {
                waiting = true;
                next();
              }).catch((error) => {
                console.warn(`Habit "${habit.name}" could not run`, error);
              }).then(() => {
                if (waiting) void tick();
                else next();
              });
            });
          }
        }
      } catch (error) {
        console.warn("Could not check Mono habits", error);
      } finally {
        running = false;
        if (checkAgain && !stopped) void tick();
      }
    };

    void tick();
    const stopTimer = powerTimer(() => void tick(), TICK_MS, "poll");
    const stopChecks = subscribeCheckHabitsNow(() => void tick());
    return () => {
      stop();
      stopTimer();
      stopChecks();
      if ((window as OwnedWindow)[OWNER] === owner)
        delete (window as OwnedWindow)[OWNER];
    };
  }, [enabled]);
}
