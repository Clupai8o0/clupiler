import { useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import { loadProjectAccess } from "../../agent-app/data/operatorPolicyStore";
import { recordHandbackMessage } from "../../messages/model/sendCandidates";
import { dropUnsavedChatState } from "../data/chatStateStore";
import { getSession, upsertSession } from "../data/sessionStore";
import { flushSessionCheckpoint } from "../model/checkpoint";
import {
  leadAfterHandoff,
  leadSummaryLine,
  NO_REASON,
  nudgeText,
  readReason,
  selfWrittenLines,
  shouldNudge,
} from "../model/leadNudge";
import type { Block, Session } from "../model/session";
import {
  addHandback,
  captureHandback,
  type HandbackMeta,
} from "../model/sessionHandback";
import { listSessionTurns } from "../model/turnHistory";
import type { Submit } from "../runtime/chatTurns";
import { heldChatsChanged, takeMovedChat, viewsChat } from "./chatOwnership";
import { claimOpenChats, runsInAnotherWindow } from "./chatOwnershipTauri";
import { writeInOwner } from "./viewedChat";

type UseHandbacksArgs = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  persistSession: (session: Session | undefined) => void;
  loadedSessionCache: RefObject<Map<string, Session>>;
  openingSessionIds: RefObject<Set<string>>;
  invalidateLoadedSession: (sessionId: string) => void;
  submitSessionRef: RefObject<Submit>;
};

export function useHandbacks(args: UseHandbacksArgs) {
  const {
    sessionsRef,
    setSessions,
    persistSession,
    loadedSessionCache,
    openingSessionIds,
    invalidateLoadedSession,
    submitSessionRef,
  } = args;

  // onApproval is created once; it reaches the current helper through this.
  const postHandbackRef = useRef<
    (worker: Session, outcome?: HandbackMeta["outcome"]) => void
  >(() => undefined);
  const markLeadHandoffRef = useRef<(leadId: string) => void>(() => undefined);
  const checkLeadNudgeRef = useRef<(leadId: string) => Promise<void>>(
    async () => undefined,
  );
  const handbackWrites = useRef(new Map<string, Promise<void>>());
  // Chats that are not open here and are held for one write from outside
  // them, counted: they are this window's until the write is in.
  const writeHolds = useRef(new Map<string, number>());
  /**
   * Holds a chat that is not open here as the window that runs it, for one
   * write. The window that had it last is then told it moved, and reads what
   * was written instead of saving an older copy over it. Answers how to let
   * the chat go, or nothing when another window runs it.
   */
  const holdClosedChat = async (chatId: string): Promise<(() => void) | undefined> => {
    const holds = writeHolds.current;
    holds.set(chatId, (holds.get(chatId) ?? 0) + 1);
    const letGo = () => {
      const left = (holds.get(chatId) ?? 1) - 1;
      if (left > 0) holds.set(chatId, left);
      else holds.delete(chatId);
      heldChatsChanged();
    };
    try {
      if ((await claimOpenChats([chatId])).has(chatId)) {
        letGo();
        return undefined;
      }
    } catch (error) {
      letGo();
      throw error;
    }
    // What this window kept of the chat from when it was last open here is
    // older than what is saved now, or will be in a moment.
    loadedSessionCache.current.delete(chatId);
    if (takeMovedChat(chatId)) dropUnsavedChatState(chatId);
    return letGo;
  };
  const handedBack = useRef(new Set<string>());
  // Slot 6b: a session another session started reports back when its turn
  // ends: a handback card lands in the lead's chat, after the lead's own
  // turn if it is busy, and the lead reads it with its next message.
  const postHandback = (
    worker: Session,
    forced?: HandbackMeta["outcome"],
  ) => {
    const leadId = worker.startedBy;
    if (!leadId || leadId === worker.id) return;
    const meta = captureHandback(worker, handedBack.current, Date.now(), forced);
    if (meta) deliverHandback(leadId, worker.cwd, meta, 0);
  };
  const deliverHandback = (
    leadId: string,
    workerCwd: string,
    meta: HandbackMeta,
    attempt: number,
    fails = 0,
  ) => {
    // Serialize the policy check and append, including for a closed lead.
    const openLead = () => sessionsRef.current.find((s) => s.id === leadId);
    const retry = () => deliverHandback(leadId, workerCwd, meta, attempt + 1, fails);
    const writes = handbackWrites.current;
    const queued = (writes.get(leadId) ?? Promise.resolve())
      .then(async () => {
        // The window that runs the lead adds the card: a save from here
        // would be refused, and the lead would never read it.
        const where = await writeInOwner(
          leadId,
          "onHandback",
          [workerCwd, meta],
          runsInAnotherWindow,
        );
        if (where !== "here") {
          if (where === "later" && attempt < 600) window.setTimeout(retry, 1_000);
          return;
        }
        const open = openLead();
        if (open?.busy && attempt < 600) {
          window.setTimeout(retry, 1_000);
          return;
        }
        // A lead that is not open here is this window's for the write.
        const letGo = open ? undefined : await holdClosedChat(leadId);
        if (!open && !letGo) {
          // Another window took it meanwhile: the card goes through that one.
          if (attempt < 600) window.setTimeout(retry, 1_000);
          return;
        }
        try {
          const lead = open ?? (await getSession(leadId));
          if (!lead) return;
          if (
            lead.cwd !== workerCwd &&
            (await loadProjectAccess(workerCwd, lead.cwd)).denial
          )
            return;
          // The lead may have opened, closed, moved or started another turn
          // while checking access. Never write the stale snapshot over it.
          const current = openLead();
          if (current?.cwd !== open?.cwd || (current?.busy && attempt < 600)) {
            retry();
            return;
          }
          const latest = current ?? lead;
          const next = addHandback(latest, meta, crypto.randomUUID());
          if (next === latest) return;
          if (!current) {
            await upsertSession(next);
            recordHandbackMessage(meta, workerCwd, latest);
            // Opened here while the card was saved: the copy that was read
            // for it may be the one from before. One more pass adds the card
            // to the open chat, or finds it there.
            if (openLead() || openingSessionIds.current.has(leadId)) {
              window.setTimeout(retry, 1_000);
            } else {
              // A copy read on a hover while the card was written is the one
              // from before it, and so is a read still on its way: the next
              // open reads the chat again.
              invalidateLoadedSession(leadId);
            }
            return;
          }
          sessionsRef.current = sessionsRef.current.map((s) =>
            s.id === leadId ? next : s,
          );
          setSessions(sessionsRef.current);
          persistSession(next);
          recordHandbackMessage(meta, workerCwd, latest);
        } finally {
          letGo?.();
        }
      })
      .catch((error: unknown) => {
        console.error(error);
        // A save another window refused, or a read that failed: the card is
        // not written yet, and a later try may go through the owner.
        if (fails < 5) {
          window.setTimeout(
            () => deliverHandback(leadId, workerCwd, meta, attempt, fails + 1),
            2_000 * (fails + 1),
          );
        }
      });
    writes.set(leadId, queued);
    void queued.then(() => {
      if (writes.get(leadId) === queued) writes.delete(leadId);
    });
  };
  postHandbackRef.current = postHandback;
  // Slot 8b: lead tracking. A hand-off resets the count of lines the lead
  // wrote itself; a turn that ends past 150 lines gets one nudge, and the
  // lead's answer ("Reason: ...") goes in its summary.
  const updateLead = (leadId: string, change: (session: Session) => Session) => {
    if (viewsChat(leadId)) {
      return;
    }
    const current = sessionsRef.current.find((s) => s.id === leadId);
    if (!current) return;
    const next = change(current);
    if (next === current) return;
    sessionsRef.current = sessionsRef.current.map((s) =>
      s.id === leadId ? next : s,
    );
    setSessions(sessionsRef.current);
    persistSession(next);
  };
  markLeadHandoffRef.current = (leadId: string) =>
    updateLead(leadId, (session) => ({
      ...session,
      lead: leadAfterHandoff(session.lead, Date.now()),
    }));
  checkLeadNudgeRef.current = async (leadId: string) => {
    if (viewsChat(leadId)) {
      return;
    }
    const lead = sessionsRef.current.find((s) => s.id === leadId);
    const state = lead?.lead;
    if (!lead || !state || lead.busy) return;
    if (
      state.nudgedAt != null &&
      !state.reason &&
      state.nudgedAt >= (state.handoffAt ?? state.since)
    ) {
      // This turn answered the nudge.
      let reply = "";
      for (let i = lead.blocks.length - 1; i >= 0; i--) {
        if (lead.blocks[i].role === "user") break;
        if (lead.blocks[i].role === "assistant") {
          reply = lead.blocks[i].text;
          break;
        }
      }
      const answered = { ...state, reason: readReason(reply) ?? NO_REASON };
      const line = leadSummaryLine(answered);
      updateLead(leadId, (session) => ({
        ...session,
        lead: answered,
        blocks: line
          ? [
              ...session.blocks,
              {
                id: crypto.randomUUID(),
                role: "system",
                text: line,
              } as Block,
            ]
          : session.blocks,
      }));
      return;
    }
    await flushSessionCheckpoint(leadId).catch(() => undefined);
    const turns = await listSessionTurns(leadId).catch(() => []);
    const now = sessionsRef.current.find((s) => s.id === leadId);
    if (!now?.lead || now.busy || viewsChat(leadId)) {
      return;
    }
    const lines = selfWrittenLines(turns, now.lead);
    if (!shouldNudge(now.lead, lines)) return;
    updateLead(leadId, (session) => ({
      ...session,
      lead: {
        ...session.lead!,
        nudgedAt: Date.now(),
        nudgeLines: lines,
        reason: undefined,
      },
    }));
    submitSessionRef.current(leadId, nudgeText(lines), [], { continuation: true });
  };

  return {
    postHandbackRef,
    markLeadHandoffRef,
    checkLeadNudgeRef,
    writeHolds,
    deliverHandback,
  };
}
