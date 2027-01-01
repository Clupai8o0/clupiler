// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as harness from "../../../integrations/harness";
import { registerRemoteSessionActions } from "../../connections/model/remoteSessionActions";
import { newSession } from "../model/session";
import * as ownership from "../owner/chatOwnership";
import { ensureRuntime, resetRuntimes } from "../runtime/appRuntimes";
import { useChatAnswers, useQuestionInteraction } from "./useChatAnswers";

let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  resetRuntimes();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount() {
  const session = newSession("codex", "/project");
  const sessionsRef = { current: [session] };
  const decideMonoBlockRef = { current: vi.fn() };
  const approval = vi.spyOn(harness, "respondHarnessApproval").mockReturnValue(undefined);
  const question = vi.spyOn(harness, "respondHarnessQuestion").mockReturnValue(undefined);
  const keepOpen = vi.spyOn(harness, "keepHarnessQuestionOpen").mockReturnValue(undefined);
  let answers!: ReturnType<typeof useChatAnswers>;
  let interaction!: ReturnType<typeof useQuestionInteraction>;
  function Tree() {
    answers = useChatAnswers({ sessionsRef, decideMonoBlockRef });
    interaction = useQuestionInteraction({ sessionsRef });
    return null;
  }
  act(() => root.render(<Tree />));
  return { ...answers, ...interaction, session, sessionsRef, approval, question, keepOpen };
}

describe("useChatAnswers", () => {
  it("sends local answers straight to the harness when no runtime owns the chat", () => {
    const app = mount();
    const { id } = app.session;
    const reply: harness.UserQuestionReply = { kind: "answered", answers: { color: ["blue"] } };
    app.onApproval(id, 1, "allow");
    app.onQuestionReply(id, 2, reply);
    expect(app.approval).toHaveBeenCalledExactlyOnceWith("codex", id, 1, "allow");
    expect(app.question).toHaveBeenCalledExactlyOnceWith("codex", id, 2, reply);
  });

  it("returns the runtime's refusal for a stale question without answering twice", () => {
    const app = mount();
    const runtime = ensureRuntime(app.session, () => ({
      startTurn: vi.fn(),
      steerTurn: vi.fn(),
      cancelTurn: vi.fn(),
      killTurn: vi.fn(),
      respondApproval: vi.fn(),
      respondQuestion: vi.fn(),
      changed: vi.fn(),
    }));
    const dispatch = vi.spyOn(runtime, "dispatch");
    const reply = { kind: "skipped" } as const;
    app.onApproval(app.session.id, 3, "deny");
    expect(app.onQuestionReply(app.session.id, 4, reply)).toBe(false);
    expect(dispatch).toHaveBeenCalledWith({ type: "approve", requestId: 3, decision: "deny" });
    expect(dispatch).toHaveBeenCalledWith({ type: "answer", requestId: 4, reply });
    expect(app.approval).not.toHaveBeenCalled();
    expect(app.question).not.toHaveBeenCalled();
  });

  it("forwards a viewed chat's answers only to its owner", () => {
    const app = mount();
    const { id } = app.session;
    vi.spyOn(ownership, "viewsChat").mockReturnValue(true);
    const approve = vi.fn();
    const answer = vi.fn();
    const remove = registerRemoteSessionActions(id, {
      approve, answer, buildPlan: vi.fn(), submit: vi.fn(), saveDraft: vi.fn(),
      stop: vi.fn(), compact: vi.fn(),
    });
    try {
      app.onApproval(id, 3, "deny");
      app.onQuestionReply(id, 4, { kind: "skipped" });
      expect(approve).toHaveBeenCalledWith(3, "deny");
      expect(answer).toHaveBeenCalledWith(4, { kind: "skipped" });
      expect(app.approval).not.toHaveBeenCalled();
      expect(app.question).not.toHaveBeenCalled();
    } finally {
      remove();
    }
  });
});

describe("useQuestionInteraction", () => {
  it("keeps the question open on the current provider", () => {
    const app = mount();
    app.sessionsRef.current = [{ ...app.session, harness: "claude" }];
    app.onQuestionInteraction(app.session.id, 7);
    expect(app.keepOpen).toHaveBeenCalledExactlyOnceWith("claude", app.session.id, 7);
  });

  it("ignores removed worktrees and chats viewed from another window", () => {
    const app = mount();
    app.sessionsRef.current = [{ ...app.session, worktreeRemoved: true }];
    app.onQuestionInteraction(app.session.id, 7);
    app.sessionsRef.current = [app.session];
    vi.spyOn(ownership, "viewsChat").mockReturnValue(true);
    app.onQuestionInteraction(app.session.id, 8);
    expect(app.keepOpen).not.toHaveBeenCalled();
  });
});
