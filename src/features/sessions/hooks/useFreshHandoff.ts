import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { HarnessEvent } from "../../../integrations/harness";
import { isHarnessAvailable } from "../../../integrations/harness/core/availability";
import { report } from "../../../platform/errors/report";
import { loadProjectAccess } from "../../agent-app/data/operatorPolicyStore";
import { habitHandoffPatch, type AppSessionPlacement } from "../../agent-app/model/agentApp";
import { operatorWorkspaceClient, type OperatorPolicy } from "../../agent-app/model/operatorPolicy";
import { CLIENT_HARNESSES } from "../../orchestration/model/modelRoles";
import type { ControlOutcome } from "../../orchestration/model/orchestration";
import { pickAccount, planShortName } from "../../providers/model/accountPick";
import {
  accountCandidates,
  autoAccountPick,
  cachedAccountPlan,
  harnessQuotaUntil,
} from "../../providers/model/autoAccount";
import { getCursorUsage } from "../../providers/model/cursorUsage";
import {
  providerAccountLabel,
  sameProviderAccountId,
  selectedProviderAccountId,
  supportsAccountProfiles,
  supportsProviderAccounts,
  type ProviderAccountProvider,
} from "../../providers/model/providerAccounts";
import type { QuickLaunch } from "../../quick-composer/model/quickComposer";
import { usePreferenceValue } from "../../settings/hooks/usePreferenceValue";
import type { SidebarTabId } from "../../settings/model/appearance";
import {
  continueElsewhereAuto,
  continueElsewhereTarget,
  loadAutoHandoffTried,
  roomFrom,
  saveAutoHandoffTried,
  useContinueElsewhereAuto,
} from "../model/continueElsewhere";
import {
  buildFreshHandoffBrief,
  carriedFollowUps,
  dismissHandoffOffer,
  CONTEXT_MARK_KEY,
  freshHandoffIntent,
  freshHandoffTitle,
  handoffContextMark,
  clickHandoffOffer,
  handoffOffer,
  limitHoldsTurn,
  handoffStillValid,
  markHandedOff,
  type HandoffOffer,
} from "../model/freshHandoff";
import { defaultModelId } from "../model/models";
import { isProviderHidden } from "../model/projectProviders";
import { userPaused as userPausedHolds } from "../model/queueHolds";
import { harnessTitle, type HarnessId, type Session } from "../model/session";
import { limitBlocksAutoHandoff } from "../model/usageLimit";
import { chatRuntime } from "../runtime/chatTurns";
import type { SessionRuntime } from "../runtime/runtimeTypes";
import type { FreshHandoffControls } from "../ui/freshHandoffControls";

/**
 * Slot 11b: the account a cross-harness handoff starts on. Picks by room even
 * with Auto off, and within the project's rules (meter-only seats only where
 * they belong); null keeps the project's selected account.
 */
function elsewherePick(harness: HarnessId, cwd: string | undefined)
{
  const candidates = accountCandidates(
    harness as ProviderAccountProvider,
    Date.now(),
    cwd,
  );
  if (!candidates.some((c) => !c.blocked)) {
    return null;
  }
  return pickAccount({
    provider: harness as ProviderAccountProvider,
    candidates,
    role: "lead",
    exclude: [],
  });
}

type UseFreshHandoffArgs = {
  sessions: Session[];
  sessionsRef: { current: Session[] };
  setSessions: Dispatch<SetStateAction<Session[]>>;
  operatorPolicyRef: RefObject<OperatorPolicy | null>;
  handoffStarting: RefObject<Map<string, Promise<void>>>;
  turnGen: RefObject<Map<string, number>>;
  moveHolds: RefObject<Set<string>>;
  stopLimitedTurn: (sessionId: string) => Promise<Session | null>;
  holdQueue: (sessionId: string, owner: "handoff" | "continue", key: string) => void;
  releaseQueue: (sessionId: string, owner: "handoff" | "continue", key: string) => void;
  queueRuntime: (sessionId: string) => SessionRuntime | undefined;
  onDeleteQueuedMessage: (sessionId: string, messageId: string) => void;
  launchQuickSessionRef: RefObject<(
    launch: QuickLaunch,
    deliveryId: string,
    placement?: AppSessionPlacement,
    onSettled?: (outcome: ControlOutcome) => void,
    openTab?: boolean,
  ) => Promise<void>>;
  activeSessionIdRef: RefObject<string | undefined>;
  searchViewOpenRef: RefObject<boolean>;
  inboxViewOpenRef: RefObject<boolean>;
  notesViewOpenRef: RefObject<boolean>;
  automationsViewOpenRef: RefObject<boolean>;
  learnViewOpenRef: RefObject<boolean>;
  runpodViewOpenRef: RefObject<boolean>;
  playViewOpenRef: RefObject<boolean>;
  enqueueHarnessEvent: (sessionId: string, event: HarnessEvent) => void;
  flushHarnessEvents: () => void;
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
  setSidebarTab: (tab: SidebarTabId, project?: string) => void;
  onSelectHistorySession: (sessionId: string) => Promise<void>;
};

export function useFreshHandoff(args: UseFreshHandoffArgs) {
  const {
    sessions,
    sessionsRef,
    setSessions,
    operatorPolicyRef,
    handoffStarting,
    turnGen,
    moveHolds,
    stopLimitedTurn,
    holdQueue,
    releaseQueue,
    queueRuntime,
    onDeleteQueuedMessage,
    launchQuickSessionRef,
    activeSessionIdRef,
    searchViewOpenRef,
    inboxViewOpenRef,
    notesViewOpenRef,
    automationsViewOpenRef,
    learnViewOpenRef,
    runpodViewOpenRef,
    playViewOpenRef,
    enqueueHarnessEvent,
    flushHarnessEvents,
    ensureOpenSession,
    setSidebarTab,
    onSelectHistorySession,
  } = args;
  // Slot 6: hand a chat's work to a fresh session (no compaction). The old
  // chat keeps its thread and says where the work went.
  const [handoffPreparingId, setHandoffPreparingId] = useState<string | null>(
    null,
  );
  // Slot 11b: sessions an automatic continue has started from or created.
  // Kept across restarts, so a reopened limited session cannot move on again.
  const autoHandoffTried = useRef(loadAutoHandoffTried());
  const freshHandoffAccount = useCallback(
    (session: Session, offer: HandoffOffer) => {
      if (!supportsAccountProfiles(session.harness)) return null;
      const current =
        session.providerAccountId ??
        selectedProviderAccountId(session.harness, session.cwd);
      const pick = autoAccountPick(
        session.harness,
        "lead",
        offer.reason === "limit" ? [current] : [],
        session.cwd,
      );
      if (!pick || sameProviderAccountId(pick.id, current)) return null;
      // Slot 11b: at a limit, an account that is out too is no way out.
      if (offer.reason === "limit") {
        const headroom = accountCandidates(
          session.harness as ProviderAccountProvider,
          Date.now(),
          session.cwd,
        ).find((candidate) => candidate.id === pick.id)?.headroom;
        if (headroom != null && headroom <= 0) return null;
      }
      return pick;
    },
    [],
  );
  // Slot 11b: at a limit with no account of the same harness left, the
  // harness the work continues in (Claude <-> Codex; client projects only those two).
  const freshHandoffElsewhere = useCallback(
    (session: Session, offer: HandoffOffer, client?: boolean): HarnessId | null => {
      if (offer.reason !== "limit") return null;
      if (freshHandoffAccount(session, offer)) return null;
      const now = Date.now();
      const policy = operatorPolicyRef.current;
      return continueElsewhereTarget({
        from: session.harness,
        // No policy loaded yet: assume a client project (Claude and Codex
        // only) rather than risk sending client work elsewhere.
        client: client ?? (!policy || operatorWorkspaceClient(policy, session.cwd, session.worktreeCwd)),
        installed: isHarnessAvailable,
        hidden: (harness) =>
          isProviderHidden(session.cwd, harness) ||
          isProviderHidden(session.worktreeCwd, harness),
        hasRoom: (harness) => {
          const cursor = harness === "cursor" ? getCursorUsage() : null;
          return roomFrom({
            now,
            headrooms: supportsProviderAccounts(harness)
              ? accountCandidates(harness as ProviderAccountProvider, now, session.cwd)
                  .filter((c) => !c.blocked)
                  .map((c) => c.headroom)
              : [],
            quotaUntil: harnessQuotaUntil(harness, now, session.cwd),
            cursorBars: cursor?.status === "ok" ? cursor.bars : null,
          });
        },
      });
    },
    [freshHandoffAccount],
  );
  const freshHandoffTarget = useCallback(
    (session: Session, offer: HandoffOffer) => {
      const pick = freshHandoffAccount(session, offer);
      if (!pick || !supportsAccountProfiles(session.harness)) return undefined;
      const plan = planShortName(cachedAccountPlan(session.harness, pick.id));
      const label = providerAccountLabel(session.harness, pick.id);
      return plan ? `${plan} · ${label}` : label;
    },
    [freshHandoffAccount],
  );
  // The model picker's "Continue in <Harness>" waiting on a running turn
  // (spec continue-in-harness); it wins over an automatic move at a limit.
  const pendingContinue = useRef(
    new Map<
      string,
      {
        harness: HarnessId;
        model: string;
        stopping?: boolean;
        // Without a runtime: whether the queue was paused before the
        // continuation's own Stop paused it.
        queuePaused?: boolean;
      }
    >(),
  );
  // The hold key of each waiting continuation, kept across re-picks and
  // released only by the continuation that took it.
  const continueKeys = useRef(new Map<string, string>());
  const onFreshHandoff = useCallback(
    async (
      sessionId: string,
      auto = false,
      // The model picker's "Continue in <Harness>": an explicit harness and model.
      target?: { harness: HarnessId; model: string; queuePaused?: boolean },
    ) => {
      let initial = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      const offer: HandoffOffer | null = !initial
        ? null
        : target
          ? { reason: "switch", to: harnessTitle(target.harness) }
          : (auto ? handoffOffer : clickHandoffOffer)(initial, handoffContextMark());
      if (!initial || !offer || handoffStarting.current.has(sessionId)) return;
      let originalTurn = turnGen.current.get(sessionId);
      let finishHandoff!: () => void;
      handoffStarting.current.set(sessionId, new Promise<void>((resolve) => {
        finishHandoff = resolve;
      }));
      setHandoffPreparingId(sessionId);
      // Set once the hold is taken; every way out releases it.
      let releaseHold = () => {};
      try {
        if (!auto && !target && limitHoldsTurn(initial)) {
          const stopped = await stopLimitedTurn(sessionId);
          if (!stopped) return;
          initial = stopped;
          originalTurn = turnGen.current.get(sessionId);
        }
        let elsewhere =
          target?.harness ?? freshHandoffElsewhere(initial, offer);
        if (auto && !elsewhere) return;
        // Reserve the queue before awaiting policy, including when the
        // model picker's own hold is about to be released.
        const id = crypto.randomUUID();
        holdQueue(sessionId, "handoff", id);
        releaseHold = () => releaseQueue(sessionId, "handoff", id);
        const destination = elsewhere ?? initial.harness;
        if (!CLIENT_HARNESSES.includes(destination)) {
          const access = await loadProjectAccess(initial.cwd, undefined, initial.worktreeCwd);
          if (target || !elsewhere) {
            if (access.client || isProviderHidden(initial.worktreeCwd || initial.cwd, destination))
              return;
          } else {
            elsewhere = freshHandoffElsewhere(initial, offer, access.client);
            if (!elsewhere) return;
          }
        }
        const current = sessionsRef.current.find((s) => s.id === sessionId);
        if (
          !current ||
          (auto && limitBlocksAutoHandoff(current.usageLimit)) ||
          turnGen.current.get(sessionId) !== originalTurn ||
          !handoffStillValid(initial, current, offer)
        ) return;
        const harness = elsewhere ?? current.harness;
        const habitPatch = habitHandoffPatch(current, harness);
        const pick = elsewhere
          ? supportsAccountProfiles(elsewhere)
            ? elsewherePick(elsewhere, current.cwd)
            : null
          : freshHandoffAccount(current, offer);
        const providerAccountId = supportsProviderAccounts(harness)
          ? (pick?.id ??
            (elsewhere ? undefined : current.providerAccountId) ??
            selectedProviderAccountId(harness, current.cwd))
          : undefined;
        console.info(
          `[handoff] ${sessionId}: ${auto ? "auto" : "click"}, ${current.harness} -> ${harness}${pick ? ` (${pick.id})` : ""}`,
        );
        const at = Date.now();
        const fromTitle = freshHandoffTitle(current);
        const title = `${fromTitle.replace(/ \(continued\)$/, "")} (continued)`;
        // An automatic move happens once per chain: the new session never
        // moves on by itself, so two limited harnesses cannot ping-pong.
        if (auto) {
          autoHandoffTried.current.add(id);
          saveAutoHandoffTried(autoHandoffTried.current);
        }
        // The app's own brief: asking the old agent would cost a turn on a
        // full context (or fail at a limit) and miss the 3 s budget.
        // Only the runtime knows which restored rows still have a quit hold.
        const known = chatRuntime(sessionId, current)?.snapshot();
        const carried = carriedFollowUps(
          current,
          // What was remembered before the continuation's own Stop wins:
          // a runtime made since then took that Stop's pause as the user's.
          target?.queuePaused ?? (known ? userPausedHolds(known.holds) : undefined),
          known?.holds,
        );
        // One list for the brief and for clearing the old queue.
        const brief = buildFreshHandoffBrief({
          session: current,
          offer,
          followUps: carried,
        });
        try {
        await launchQuickSessionRef.current(
          {
            prompt: brief,
            intent: freshHandoffIntent(current),
            cwd: current.cwd,
            harness,
            // Another harness starts on its own default model and settings.
            model:
              target?.model ??
              (elsewhere ? defaultModelId(elsewhere) : current.model),
            ...(elsewhere ? {} : { modelSettings: current.modelSettings }),
            runtimeMode: current.runtimeMode,
            // Same working copy: a chat in the project folder stays there, so
            // the fresh session sees its uncommitted edits.
            ...(current.worktreeCwd ? { worktreeCwd: current.worktreeCwd } : {}),
            // An automatic move opens in the background unless the user is
            // looking at the limited chat; a click always follows it.
            // An automatic move only follows the chat on screen: not one in
            // the background, nor one hidden under Search, Inbox, Notes or
            // Automations.
            reveal:
              !auto ||
              (sessionId === activeSessionIdRef.current &&
                !searchViewOpenRef.current &&
                !inboxViewOpenRef.current &&
                !notesViewOpenRef.current &&
                !automationsViewOpenRef.current &&
                !learnViewOpenRef.current &&
                !runpodViewOpenRef.current &&
                !playViewOpenRef.current),
            sessionPatch: {
              title,
              ...habitPatch,
              ...(current.worktreeCwd ? {} : { workspaceMode: "current" }),
              ...(providerAccountId ? { providerAccountId } : {}),
              ...(pick
                ? { accountPick: { chip: pick.chip, reason: pick.reason } }
                : {}),
              handedOffFrom: {
                sessionId: current.id,
                title: fromTitle,
                reason: offer.reason,
                at,
              },
              ...(current.mergeTarget
                ? { mergeTarget: current.mergeTarget }
                : {}),
              ...(current.branch ? { branch: current.branch } : {}),
            },
          },
          id,
          undefined,
          undefined,
          true,
        );
        } catch (error) {
          // The launch failed: the rows stay here and send again.
          releaseHold();
          throw error;
        }
        // Functional: the fresh session's first turn is still queued in state.
        const link = { sessionId: id, title, reason: offer.reason, at };
        const mark = (list: Session[]) =>
          list.map((session) =>
            session.id === sessionId
              ? markHandedOff(session, link, carried)
              : session,
          );
        const live =
          sessionsRef.current.find((session) => session.id === sessionId)
            ?.queuedMessages ?? [];
        const unchanged = carried.filter((row) =>
          live.some((m) => m.id === row.id && m.text === row.text),
        );
        sessionsRef.current = mark(sessionsRef.current);
        setSessions(mark);
        // A running harness owns the real queue; the session only mirrors it.
        // Drop the carried rows there too, or a later drain sends them twice.
        const runtime = queueRuntime(sessionId);
        if (runtime) {
          for (const row of unchanged) {
            onDeleteQueuedMessage(sessionId, row.id);
          }
        }
        // Rows left behind (edited or added meanwhile) send as before, except
        // after a move to another harness: they wait for the user there, so
        // the old agent does not start on the working copy the new one has.
        const left = live.filter(
          (m) => !unchanged.some((row) => row.id === m.id),
        );
        if (elsewhere && left.length) {
          moveHolds.current.delete(sessionId);
          if (runtime) {
            runtime.dispatch({ type: "queue.pause" });
          } else {
            const pause = (list: Session[]) =>
              list.map((session) =>
                session.id === sessionId && session.queuedMessages?.length
                  ? { ...session, queueStatus: "paused" as const, queueStopped: true as const }
                  : session,
              );
            sessionsRef.current = pause(sessionsRef.current);
            setSessions(pause);
          }
        }
        releaseHold();
      } catch (error) {
        report(error, "slot6.handoff");
        enqueueHarnessEvent(sessionId, {
          type: "status",
          text: `Could not hand off: ${error instanceof Error ? error.message : String(error)}`,
        });
        flushHarnessEvents();
      } finally {
        releaseHold();
        handoffStarting.current.delete(sessionId);
        finishHandoff();
        setHandoffPreparingId((id) => (id === sessionId ? null : id));
      }
    },
    [
      freshHandoffAccount,
      freshHandoffElsewhere,
      queueRuntime,
      onDeleteQueuedMessage,
      holdQueue,
      releaseQueue,
      stopLimitedTurn,
    ],
  );
  // Slot 11b: with the setting on, a limited chat with nowhere else on its
  // own harness moves to another harness once, without the click.
  const continueAuto = useContinueElsewhereAuto();
  useEffect(() => {
    if (!continueAuto) return;
    for (const session of sessions) {
      if (
        !session.usageLimit ||
        limitBlocksAutoHandoff(session.usageLimit) ||
        autoHandoffTried.current.has(session.id) ||
        pendingContinue.current.has(session.id)
      ) {
        continue;
      }
      const offer = handoffOffer(session, handoffContextMark());
      if (offer?.reason !== "limit" || !freshHandoffElsewhere(session, offer)) {
        continue;
      }
      autoHandoffTried.current.add(session.id);
      saveAutoHandoffTried(autoHandoffTried.current);
      void onFreshHandoff(session.id, continueElsewhereAuto());
    }
  }, [sessions, continueAuto, freshHandoffElsewhere, onFreshHandoff]);
  const onDismissFreshHandoff = useCallback((sessionId: string) => {
    const dismiss = (list: Session[]) =>
      list.map((session) =>
        session.id === sessionId ? dismissHandoffOffer(session) : session,
      );
    sessionsRef.current = dismiss(sessionsRef.current);
    setSessions(dismiss);
  }, []);
  const onOpenHandoffSession = useCallback(
    async (sessionId: string) => {
      const session = await ensureOpenSession(sessionId).catch(() => null);
      if (!session) return;
      setSidebarTab("sessions", session.cwd);
      await onSelectHistorySession(sessionId);
    },
    [ensureOpenSession, setSidebarTab, onSelectHistorySession],
  );
  const contextMark = usePreferenceValue(CONTEXT_MARK_KEY, handoffContextMark);
  const freshHandoffControls = useMemo<FreshHandoffControls>(
    () => ({
      contextMark,
      preparingId: handoffPreparingId,
      targetFor: freshHandoffTarget,
      elsewhereFor: (session, offer) => {
        const harness = freshHandoffElsewhere(session, offer);
        return harness ? harnessTitle(harness) : undefined;
      },
      onHandOff: (id) => void onFreshHandoff(id),
      onDismiss: onDismissFreshHandoff,
      onOpen: (id) => void onOpenHandoffSession(id),
    }),
    [
      contextMark,
      handoffPreparingId,
      freshHandoffTarget,
      freshHandoffElsewhere,
      onFreshHandoff,
      onDismissFreshHandoff,
      onOpenHandoffSession,
    ],
  );

  return { autoHandoffTried, pendingContinue, continueKeys, onFreshHandoff, freshHandoffControls };
}
