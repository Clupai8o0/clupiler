import type { Dispatch, RefObject, SetStateAction } from "react";
import { updateSessionState } from "../../../app/model/sessionState";
import { homeDir } from "../../../platform/tauri/fs";
import { remoteSessionActions } from "../../connections/model/remoteSessionActions";
import { findMono, isMonoSession, listMonos } from "../../monos/model/mono";
import { isHabitRun } from "../../monos/model/monoHabits";
import { ensureMonoSession } from "../../monos/model/monoWorkspace";
import { orchestrator } from "../../orchestration/model/orchestration";
import { loadPinnedProjects, loadRecents } from "../../projects/model/recents";
import { getSession, upsertSession } from "../../sessions/data/sessionStore";
import { moveComposerDraft } from "../../sessions/model/draftCache";
import { mergeModelSettings, resolveModel } from "../../sessions/model/models";
import {
  harnessLabel,
  newDefaultSession,
  type HarnessId,
  type RuntimeMode,
  type Session,
} from "../../sessions/model/session";
import { viewsChat } from "../../sessions/owner/chatOwnership";
import { runsInAnotherWindow } from "../../sessions/owner/chatOwnershipTauri";
import { chatAsRun, chatWrite, tookRequest } from "../../sessions/owner/chatWrite";
import { relayToOwner, type RelayedHandler } from "../../sessions/owner/viewedChat";
import { runtimeFor } from "../../sessions/runtime/appRuntimes";
import { runsElsewhere, type Submit } from "../../sessions/runtime/chatTurns";
import type { useChatAnswers, useQuestionInteraction } from "../../sessions/hooks/useChatAnswers";
import type { useTurnStop } from "../../sessions/runtime/useTurnStop";
import type { ArchiveMode } from "../../tidy/model/archiveRefusals";
import { hasMobileAttachments, mobileAttachments } from "../model/mobileAttachments";
import { recoverMobileUsage } from "../model/mobileUsageLimit";
import { phoneChat, phoneSnapshot, sendPhoneMessageToOwner } from "../model/phoneChat";
import { pendingPhoneSend, phoneRequestId } from "../model/phoneRequest";
import {
  applyMobileChoice,
  mobileWorkspaceChoice,
  mobileChoice,
  mobileNewSession,
  mobileProjectId,
  mobileQuestionReply,
  visibleToPhone,
} from "../model/mobileWorkspace";

type UseMobileCommandsArgs = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  submitUserMessage: Submit;
  onRenameHistorySession: (sessionId: string, displayTitle: string, check?: () => void) => Promise<boolean>;
  ensureOpenSessionRef: RefObject<(sessionId: string) => Promise<Session | null>>;
  onRemoveHistorySession: (
    sessionId: string,
    mode: "archive" | "delete",
    skipDeleteConfirm?: boolean,
    origin?: "ui" | "cli",
    tidy?: ArchiveMode,
  ) => Promise<boolean>;
  openMonoChat: (id: string) => Promise<Session | null>;
  mobileUsagePending: RefObject<Set<string>>;
  mobileUsageActions: RefObject<{
    resume: (id: string) => Promise<boolean>;
    automatic: (id: string, enabled: boolean) => void;
  } | null>;
  onModelChange: (sessionId: string, harness: HarnessId, model: string) => void;
  onModelSettingsChange: (sessionId: string, modelSettings: Record<string, string>) => void;
  onRuntimeModeChange: (sessionId: string, runtimeMode: RuntimeMode) => void;
  late: () => {
    onStop: ReturnType<typeof useTurnStop>["onStop"];
    onQuestionInteraction: ReturnType<typeof useQuestionInteraction>["onQuestionInteraction"];
    onQuestionReply: ReturnType<typeof useChatAnswers>["onQuestionReply"];
  };
};

// A setting normally returns nothing. An explicit no is a refusal, too.
async function changeSetting(id: string, name: RelayedHandler, values: unknown[], here: () => void) {
  if (await chatWrite(id, name, values, here) === false) {
    throw new Error("Desktop could not change this setting. Try again in a moment.");
  }
}

export function useMobileCommands(args: UseMobileCommandsArgs) {
  const {
    sessionsRef,
    setSessions,
    submitUserMessage,
    onRenameHistorySession,
    ensureOpenSessionRef,
    onRemoveHistorySession,
    openMonoChat,
    mobileUsagePending,
    mobileUsageActions,
    onModelChange,
    onModelSettingsChange,
    onRuntimeModeChange,
    late,
  } = args;

  return async (method: string, params: Record<string, unknown>, commandId: string) => {
    const { onStop, onQuestionInteraction, onQuestionReply } = late();
    const text = typeof params.text === "string" ? params.text.trim() : "";
    if (
      (method === "session.start" || method === "conversation.send") &&
      ((!text && !hasMobileAttachments(params.attachments)) || text.length > 100_000)
    )
      throw new Error("Enter a message under 100,000 characters");
    if (method === "session.start") {
      const paths = [...loadRecents().map((project) => project.path), ...loadPinnedProjects(), ...listMonos().flatMap((mono) => mono.projects)];
      const cwd = paths.find((path) => mobileProjectId(path) === params.projectId);
      if (!cwd) throw new Error("Project is no longer available");
      const id = String(params.sessionId ?? "");
      if (!id) throw new Error("Missing mobile session ID");
      const open = sessionsRef.current.find(current => current.id === id);
      // A retry can reach a window that hasn't opened the first send.
      // Opening an existing chat establishes who runs it before we read it.
      const elsewhere = !open && await runsInAnotherWindow(id);
      const existing = open ?? (elsewhere ? await ensureOpenSessionRef.current(id) : await getSession(id));
      // A retry can arrive before the first copy. The owner also checks
      // the request id, so it is safe to send when no copy has arrived.
      const watched = viewsChat(id) || (elsewhere && !existing);
      const current = watched ? await chatAsRun(id, existing ?? undefined) : existing;
      const remote = current && !watched && runsElsewhere(current);
      const appRequestId = remote ? commandId : phoneRequestId(commandId);
      const pending = !watched && !remote && pendingPhoneSend(id, appRequestId);
      if (pending) {
        if (!await pending) {
          throw new Error("Desktop could not start this session");
        }
        return { sessionId: id };
      }
      if (current && (watched
        ? tookRequest(current, appRequestId) || (appRequestId !== commandId && tookRequest(current, commandId))
        : current.blocks.some(block => block.appRequestId === appRequestId || block.appRequestId === commandId))) {
        return { sessionId: id };
      }
      // Staged before the session exists, so a bad file leaves nothing behind.
      const attachments = await mobileAttachments(params.attachments);
      if (watched || viewsChat(id)) {
        if (!(await sendPhoneMessageToOwner(id, text, attachments, { appRequestId }))) {
          throw new Error("Desktop could not start this session");
        }
        return { sessionId: id };
      }
      // Staging files takes a moment. The same request may have come in
      // meanwhile, passed on by a window that watches this chat. One that
      // is still starting is waited for: it can yet be refused.
      const started = !remote && pendingPhoneSend(id, appRequestId);
      if (started) {
        if (!await started) {
          throw new Error("Desktop could not start this session");
        }
        return { sessionId: id };
      }
      if (sessionsRef.current.find((chat) => chat.id === id)?.blocks.some((block) =>
        block.appRequestId === appRequestId || block.appRequestId === commandId)) {
        return { sessionId: id };
      }
      const session = existing ?? {
        ...applyMobileChoice(mobileNewSession(cwd), params),
        ...(await mobileWorkspaceChoice(cwd, params)),
      };
      // A placeholder title, so the first send seeds and generates one as the composer does.
      if (!existing) {
        session.id = id;
        session.title = harnessLabel(session.harness);
      }
      if (!sessionsRef.current.some(current => current.id === id))
        updateSessionState(sessionsRef, setSessions, (current) => [...current, session]);
      if (!(await submitUserMessage(session.id, text, attachments, { appRequestId }))) {
        throw new Error("Desktop could not start this session");
      }
      if (!viewsChat(session.id)) {
        await upsertSession(sessionsRef.current.find((current) => current.id === session.id) ?? session);
      }
      return { sessionId: session.id };
    }
    const conversationId = String(params.conversationId ?? "");
    const mono = conversationId.startsWith("mono:") ? findMono(conversationId.slice(5)) : undefined;
    if (conversationId.startsWith("mono:") && !mono) throw new Error("Mono is no longer available");
    if (method === "session.rename") {
      // As the sidebar's rename, which also renames a session that isn't open.
      const title = typeof params.title === "string" ? params.title.trim() : "";
      if (!title || title.length > 200) throw new Error("Enter a title under 200 characters");
      if (mono) throw new Error("A Mono's conversation can't be renamed");
      // The phone is told the truth: a refused rename is not a success.
      if ((await onRenameHistorySession(conversationId, title)) === false)
        throw new Error("Session could not be renamed; try again in a moment");
      return { sessionId: conversationId };
    }
    if (method === "session.delete" || method === "session.archive") {
      // As the CLI's delete and archive: no desktop dialogs, and the worktree stays.
      const mode = method === "session.archive" ? "archive" : "delete";
      const verb = mode === "archive" ? "archived" : "deleted";
      const target = mono ? undefined : await ensureOpenSessionRef.current(conversationId);
      if (!target || target.orchestrationLeadId || isMonoSession(target.id) || isHabitRun(target.id))
        throw new Error(`This session can't be ${verb} from the phone`);
      if (!(await onRemoveHistorySession(target.id, mode, true, "cli")))
        throw new Error(`Session could not be ${verb}; another session operation is in progress`);
      return { sessionId: target.id };
    }
    // Opening a blank Mono normally replaces a missing chat. If another
    // window has it, that chat can take a send before its first save.
    const ownerMonoId = method === "conversation.send" && mono?.sessionId && await runsInAnotherWindow(mono.sessionId)
      ? mono.sessionId : undefined;
    const monoSession = mono && !ownerMonoId ? await ensureMonoSession(mono.id, {
      home: homeDir,
      load: openMonoChat,
      create: (path) => newDefaultSession(path),
      replaced: moveComposerDraft,
      add: (created) => updateSessionState(sessionsRef, setSessions, (current) => [...current, created]),
    }) : undefined;
    const sessionId = ownerMonoId ?? monoSession?.id ?? conversationId;
    const session = monoSession ?? await ensureOpenSessionRef.current(sessionId);
    if (method === "conversation.send" && (session || await runsInAnotherWindow(sessionId))) {
      // An unsaved chat can be known to run elsewhere even before its
      // first copy arrives. The owner can still check and take this send.
      const id = session?.id ?? sessionId;
      const watched = !session || viewsChat(id);
      const live = await chatAsRun(id, session ?? undefined);
      const remote = live && !watched && runsElsewhere(live);
      const appRequestId = remote ? commandId : phoneRequestId(commandId);
      const runtime = !watched && !remote ? runtimeFor(id)?.snapshot() : undefined;
      const pending = !watched && !remote && pendingPhoneSend(id, appRequestId);
      if (pending) {
        if (!await pending) {
          throw new Error("Desktop could not accept the message. Wait for the current turn to finish and try again.");
        }
        return { sessionId: id };
      }
      if (live && (tookRequest(live, appRequestId, runtime) ||
        (appRequestId !== commandId && tookRequest(live, commandId, runtime)))) {
        return { sessionId: id };
      }
      const attachments = await mobileAttachments(params.attachments);
      if (ownerMonoId && mono && findMono(mono.id)?.sessionId !== ownerMonoId) {
        throw new Error("This Mono's conversation changed. Try again in a moment.");
      }
      // Mid-turn it steers or queues, as a message typed in the composer would.
      const elsewhere = watched || viewsChat(id);
      // Staging files takes a moment. The same request may have come in
      // meanwhile, passed on by a window that watches this chat. One that
      // is still starting is waited for: it can yet be refused.
      const started = !elsewhere && !remote && pendingPhoneSend(id, appRequestId);
      if (started) {
        if (!await started) {
          throw new Error("Desktop could not accept the message. Wait for the current turn to finish and try again.");
        }
        return { sessionId: id };
      }
      const now = elsewhere ? undefined : sessionsRef.current.find((current) => current.id === id);
      if (now && tookRequest(now, appRequestId, remote ? undefined : runtimeFor(id)?.snapshot())) {
        return { sessionId: id };
      }
      const send = elsewhere ? sendPhoneMessageToOwner : submitUserMessage;
      if (!(await send(id, text, attachments, { appRequestId, followsUp: true }))) {
        throw new Error("Desktop could not accept the message. Wait for the current turn to finish and try again.");
      }
      if (session && !elsewhere && !viewsChat(id)) {
        await upsertSession(sessionsRef.current.find(current => current.id === id) ?? session);
      }
      return { sessionId: id };
    }
    if (!session) throw new Error("Session is no longer available");
    if (method === "session.resumeUsage" || method === "session.resumeUsageAtReset") {
      const mine = sessionsRef.current.find((current) => current.id === session.id);
      const live = await phoneChat(session.id, mine);
      const actions = mobileUsageActions.current!;
      const watched = viewsChat(live.id);
      if (watched && !visibleToPhone(live, mono?.id)) {
        throw new Error("Session is no longer available");
      }
      await recoverMobileUsage({
        session: live,
        token: params.token,
        automatic: method === "session.resumeUsageAtReset",
        enabled: params.enabled,
        pending: mobileUsagePending.current,
        resume: watched
          ? async (id) => (await chatWrite(id, "onUsageLimitResume", [params.token], () => actions.resume(id))) === true
          : actions.resume,
        setAutomatic: watched
          ? (id, enabled) => changeSetting(id, "onUsageLimitResumeAtReset", [enabled, params.token], () => actions.automatic(id, enabled))
          : actions.automatic,
      });
      return { sessionId: session.id };
    }
    if (method === "session.cancel") {
      await onStop(session.id);
      return { sessionId: session.id };
    }
    if (method === "session.configure") {
      // The phone's model sheet, through the same paths as the composer's
      // pickers, so a provider switch hands off on the next send as here.
      const { harness, model, modelSettings, runtimeMode } = mobileChoice(params);
      const watched = viewsChat(session.id);
      const live = await phoneChat(session.id, session);
      if (watched && !visibleToPhone(live, mono?.id)) {
        throw new Error("Session is no longer available");
      }
      // One request can make three writes. Closing a tab while the first
      // is on its way must not send the next two into this window.
      const apply = (name: RelayedHandler, values: unknown[], here: () => void) => {
        if (watched !== viewsChat(live.id)) {
          throw new Error("This session moved. Try again in a moment.");
        }
        const latest = phoneSnapshot(live);
        if (watched && (!latest || !visibleToPhone(latest, mono?.id))) {
          throw new Error("Session is no longer available");
        }
        return changeSetting(live.id, name, values, here);
      };
      const refused = harness && !watched && orchestrator.switchError(live.id, harness);
      if (refused) {
        throw new Error(refused);
      }
      if (harness && model && (harness !== live.harness || model !== live.model)) {
        await apply("onModelChange", [harness, model], () => onModelChange(live.id, harness, model));
      }
      if (modelSettings) {
        const resolved = resolveModel(harness ?? live.harness, model ?? live.model);
        const settings = mergeModelSettings(resolved, modelSettings);
        await apply("onModelSettingsChange", [settings], () => onModelSettingsChange(live.id, settings));
      }
      if (runtimeMode) {
        await apply("onRuntimeModeChange", [runtimeMode], () => onRuntimeModeChange(live.id, runtimeMode));
      }
      return { sessionId: session.id };
    }
    if (method === "session.answerQuestion" || method === "session.keepQuestionOpen") {
      // As the composer's question card; only the question still waiting,
      // read as it is now since opening the session may have taken a while.
      const mine = sessionsRef.current.find((current) => current.id === session.id);
      const live = await phoneChat(session.id, mine);
      if (live.worktreeRemoved) {
        throw new Error("Session is no longer available");
      }
      const question = live.pendingQuestion;
      if (!question || question.requestId !== params.requestId)
        throw new Error("This question was already answered");
      if (viewsChat(live.id)) {
        if (method === "session.keepQuestionOpen") {
          await relayToOwner(live.id, "onQuestionInteraction", [question.requestId]);
          return { sessionId: live.id };
        }
        const reply = mobileQuestionReply(params.reply, question);
        if (!reply) throw new Error("Choose an answer or skip the question");
        const taken = await relayToOwner(live.id, "onQuestionReply", [question.requestId, reply]);
        // Answered in that window first: the phone keeps what was typed.
        if (taken === false) throw new Error("This question was already answered");
        return { sessionId: live.id };
      }
      if (method === "session.keepQuestionOpen") {
        onQuestionInteraction(live.id, question.requestId);
        return { sessionId: live.id };
      }
      // A remote session answers through its open tab; without one it would be dropped.
      if (runsElsewhere(live) && !remoteSessionActions(live.id))
        throw new Error("Open this session on the desktop to answer it");
      const reply = mobileQuestionReply(params.reply, question);
      if (!reply) throw new Error("Choose an answer or skip the question");
      onQuestionReply(live.id, question.requestId, reply);
      return { sessionId: live.id };
    }
    throw new Error("Unsupported mobile command");
  };
}
