import { afterEach, describe, expect, it, vi } from "vitest";
import { resetChatOwnership } from "../../sessions/owner/chatOwnership";
import { watchChats } from "../../sessions/owner/testing/watchChats";
import { newSession } from "../../sessions/model/session";
import {
  deliverFloatingMonoRequest,
  floatingMonoSession,
  type FloatingMonoHost,
  type FloatingMonoRequest,
} from "./floatingMono";

const session = newSession("codex", "/tmp", "default", "auto");
function host(): FloatingMonoHost {
  return {
    open: vi.fn().mockResolvedValue(session),
    submit: vi.fn().mockReturnValue(true),
    stop: vi.fn(),
    approval: vi.fn(),
    question: vi.fn(),
    questionInteraction: vi.fn(),
    reveal: vi.fn().mockResolvedValue(undefined),
    openFile: vi.fn(),
    resume: vi.fn(),
  };
}

describe("floating Mono delivery", () => {
  afterEach(resetChatOwnership);

  it("awaits Resume in the owning window and reports its refusal", async () => {
    const runtime = host();
    const request = { id: 1, monoId: "mono", action: { kind: "resume" } } as const;
    const action = await watchChats(session);
    action.mockRejectedValueOnce(new Error("That window is closing."));
    await expect(deliverFloatingMonoRequest(request, runtime, async () => true))
      .rejects.toThrow("That window is closing.");
    action.mockResolvedValueOnce(false);
    await expect(deliverFloatingMonoRequest(request, runtime, async () => true))
      .rejects.toThrow("could not resume");
    expect(action).toHaveBeenCalledWith(session.id, { name: "onUsageLimitResume", args: [] });
    expect(runtime.resume).not.toHaveBeenCalled();
  });

  it("waits for the owning window's answer to a message and reports its refusal", async () => {
    const runtime = host();
    const request: FloatingMonoRequest = {
      id: 1, monoId: "mono", action: { kind: "submit", text: "hi", attachments: [] },
    };
    const action = await watchChats(session);
    action.mockResolvedValueOnce(false);
    await expect(deliverFloatingMonoRequest(request, runtime, async () => true))
      .rejects.toThrow("could not be sent");
    // Taken but not answered yet: the owner's words, not "try again".
    action.mockRejectedValueOnce(new Error("The other window is still working on this. It may still go through."));
    await expect(deliverFloatingMonoRequest(request, runtime, async () => true))
      .rejects.toThrow("still working");
    action.mockResolvedValueOnce(true);
    await expect(deliverFloatingMonoRequest(request, runtime, async () => true))
      .resolves.toBe(session);
    expect(action).toHaveBeenLastCalledWith(session.id, { name: "onSend", args: ["hi", []] });
    expect(runtime.submit).not.toHaveBeenCalled();
  });

  it("keeps a question open in the window that runs the chat", async () => {
    const runtime = host();
    const request = { id: 1, monoId: "mono", action: { kind: "questionInteraction", requestId: 4 } } as const;
    await deliverFloatingMonoRequest(request, runtime, async () => true);
    expect(runtime.questionInteraction).toHaveBeenCalledExactlyOnceWith(session.id, 4);
    const action = await watchChats(session);
    action.mockRejectedValueOnce(new Error("closing"));
    await deliverFloatingMonoRequest(request, runtime, async () => true);
    expect(action).toHaveBeenCalledWith(session.id, { name: "onQuestionInteraction", args: [4] });
    expect(runtime.questionInteraction).toHaveBeenCalledOnce();
  });

  it("tells a Stop the owning window could not take", async () => {
    const runtime = host();
    runtime.stop = vi.fn(async () => Promise.reject(new Error("That window is closing.")));
    const request: FloatingMonoRequest = { id: 1, monoId: "mono", action: { kind: "stop" } };
    await expect(deliverFloatingMonoRequest(request, runtime, async () => true))
      .rejects.toThrow("That window is closing.");
  });

  it("asks the workspace to add a Mono for the chat that requested it", async () => {
    const runtime = host();
    runtime.create = vi.fn().mockResolvedValue(undefined);
    await deliverFloatingMonoRequest(
      { id: 1, monoId: "mono", action: { kind: "create" } },
      runtime,
      async () => true,
    );
    expect(runtime.create).toHaveBeenCalledWith("mono");
  });
  it("opens the selected document in the main Mono conversation", async () => {
    const runtime = host();
    runtime.openArtifact = vi.fn();
    await deliverFloatingMonoRequest(
      {
        id: 1,
        monoId: "mono",
        action: { kind: "openArtifact", id: "doc-report" },
      },
      runtime,
      async () => true,
    );
    expect(runtime.openArtifact).toHaveBeenCalledWith("mono", "doc-report");
  });
  it("uses the existing session for chat and approvals", async () => {
    const runtime = host();
    const accept = vi.fn().mockResolvedValue(true);
    await deliverFloatingMonoRequest(
      {
        id: 1,
        monoId: "mono",
        action: { kind: "submit", text: "hello", attachments: [] },
      },
      runtime,
      accept,
    );
    expect(runtime.open).toHaveBeenCalledWith("mono");
    expect(runtime.submit).toHaveBeenCalledExactlyOnceWith(
      session.id,
      "hello",
      [],
    );
    await deliverFloatingMonoRequest(
      {
        id: 2,
        monoId: "mono",
        action: { kind: "approval", requestId: 7, decision: "deny" },
      },
      runtime,
      accept,
    );
    expect(runtime.approval).toHaveBeenCalledWith(session.id, 7, "deny");
  });

  it("does not deliver a request that expired while its Mono was loading", async () => {
    const runtime = host();
    await deliverFloatingMonoRequest(
      {
        id: 1,
        monoId: "mono",
        action: { kind: "submit", text: "hello", attachments: [] },
      },
      runtime,
      async () => false,
    );
    expect(runtime.submit).not.toHaveBeenCalled();
  });

  it("reports rejection so the floating composer can retain the draft", async () => {
    const runtime = host();
    vi.mocked(runtime.submit).mockReturnValue(false);
    await expect(
      deliverFloatingMonoRequest(
        {
          id: 1,
          monoId: "mono",
          action: { kind: "submit", text: "hello", attachments: [] },
        },
        runtime,
        async () => true,
      ),
    ).rejects.toThrow("could not be sent");
  });

  it("transfers attachment bytes instead of another webview's blob URL", () => {
    const file = {
      id: "image",
      name: "pasted.png",
      kind: "image" as const,
      mimeType: "image/png",
      size: 3,
      data: "YWJj",
      previewUrl: "blob:main-only",
    };
    const original = {
      ...session,
      blocks: [
        {
          id: "message",
          role: "user" as const,
          text: "look",
          attachments: [file],
        },
      ],
    };
    const transferred = floatingMonoSession(original);
    expect(transferred.blocks[0].attachments?.[0]).toMatchObject({
      data: "YWJj",
      name: "pasted.png",
    });
    expect(transferred.blocks[0].attachments?.[0].previewUrl).toBeUndefined();
    expect(original.blocks[0].attachments[0].previewUrl).toBe("blob:main-only");
  });
});
