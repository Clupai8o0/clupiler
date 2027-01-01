// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "../model/session";
import type { SessionPaneProps } from "../ui/SessionPane";
import {
  claimChats,
  finishAdoption,
  resetChatOwnership,
  setChatOwnerBackend,
  type ChatOwnerBackend,
  type ChatOwnerClaim,
} from "./chatOwnership";
import { useViewsChat, ViewedChat } from "./ViewedChatPane";
import { resetRefusals, subscribeLateProblems } from "./viewedChat";

function shellSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "c1",
    cwd: "/tmp/project",
    harness: "cursor",
    model: "",
    modelSettings: {},
    runtimeMode: "supervised",
    title: "Shell title",
    blocks: [{ id: "user", role: "user", text: "hi" }],
    busy: false,
    ...overrides,
  };
}

function fakeBackend(action: ChatOwnerBackend["action"]) {
  return {
    claim: vi.fn(async (ids: string[]): Promise<ChatOwnerClaim[]> =>
      ids.map((chatId) => ({
        chatId,
        owner: "other",
        mine: false,
        state: {
          ...shellSession(),
          title: "From owner",
          busy: true,
        },
      })),
    ),
    release: vi.fn(async () => undefined),
    publish: vi.fn(async () => 1),
    action,
    take: vi.fn(async () => []),
    reply: vi.fn(async () => undefined),
    watched: vi.fn(async () => ({})),
    listen: vi.fn(async () => () => undefined),
  } satisfies ChatOwnerBackend;
}

type OwnerProbe = Partial<SessionPaneProps> & { session?: Session };

function Probe({ owner }: { owner: OwnerProbe }) {
  return (
    <div>
      <span data-testid="title">{owner.session?.title}</span>
      <span data-testid="busy">{String(owner.session?.busy)}</span>
      <button type="button" onClick={() => owner.onStop?.("c1")}>
        Stop
      </button>
      <button
        type="button"
        onClick={() => owner.onSubmit?.("c1", "hello", [])}
      >
        Send
      </button>
      <button type="button" onClick={() => owner.onSaveDraft?.("c1", "a draft", [])}>
        Save draft
      </button>
    </div>
  );
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetChatOwnership();
  resetRefusals();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  resetChatOwnership();
});

async function settle() {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

describe("ViewedChat", () => {
  it("shows what the owner publishes, otherwise the shell", async () => {
    const action = vi.fn(async () => true);
    setChatOwnerBackend(fakeBackend(action));
    await claimChats(["c1"]);
    const shell = shellSession();
    act(() => {
      root.render(
        <ViewedChat shell={shell} render={(owner) => <Probe owner={owner} />} />,
      );
    });
    await settle();
    expect(container.querySelector('[data-testid="title"]')?.textContent).toBe(
      "From owner",
    );
    expect(container.querySelector('[data-testid="busy"]')?.textContent).toBe("true");
  });

  it("shows the shell when the owner has not sent a copy yet", () => {
    const shell = shellSession({ title: "Shell title", busy: false });
    act(() => {
      root.render(
        <ViewedChat shell={shell} render={(owner) => <Probe owner={owner} />} />,
      );
    });
    expect(container.querySelector('[data-testid="title"]')?.textContent).toBe(
      "Shell title",
    );
    expect(container.querySelector('[data-testid="busy"]')?.textContent).toBe("false");
  });

  it("says the chat runs in another window", () => {
    const shell = shellSession();
    act(() => {
      root.render(
        <ViewedChat shell={shell} render={(owner) => <Probe owner={owner} />} />,
      );
    });
    expect(container.textContent).toContain("This chat runs in another window.");
  });

  it("passes Stop through to the owner backend", async () => {
    const action = vi.fn(async () => true);
    setChatOwnerBackend(fakeBackend(action));
    await claimChats(["c1"]);
    const shell = shellSession();
    act(() => {
      root.render(
        <ViewedChat shell={shell} render={(owner) => <Probe owner={owner} />} />,
      );
    });
    const stop = container.querySelector("button");
    act(() => {
      stop?.click();
    });
    await settle();
    expect(action).toHaveBeenCalledWith("c1", { name: "onStop", args: [] });
  });

  it("shows an alert when the owner refuses a send", async () => {
    const action = vi.fn(async (_chatId: string, payload: unknown) => {
      if ((payload as { name: string }).name === "onSubmit") {
        throw new Error("no");
      }
      return true;
    });
    setChatOwnerBackend(fakeBackend(action));
    await claimChats(["c1"]);
    const shell = shellSession();
    act(() => {
      root.render(
        <ViewedChat shell={shell} render={(owner) => <Probe owner={owner} />} />,
      );
    });
    const buttons = container.querySelectorAll("button");
    await act(async () => {
      buttons[1]?.click();
      await settle();
    });
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("hello");
  });

  it("shows the text of a draft the owner did not save", async () => {
    const action = vi.fn(async (_chatId: string, payload: unknown) =>
      (payload as { name: string }).name !== "onSaveDraft",
    );
    setChatOwnerBackend(fakeBackend(action));
    await claimChats(["c1"]);
    const shell = shellSession();
    act(() => {
      root.render(<ViewedChat shell={shell} render={(owner) => <Probe owner={owner} />} />);
    });
    await act(async () => {
      container.querySelectorAll("button")[2]?.click();
      await settle();
    });
    // The box was cleared when the draft was passed on: the text is not lost.
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("a draft");
  });

  it("does not take a message while the chat is moving to this window", async () => {
    const action = vi.fn(async () => true);
    const handlers = new Set<(payload: unknown) => void>();
    const backend = fakeBackend(action);
    backend.listen.mockImplementation((async (event: string, handler: (payload: unknown) => void) => {
      if (event === "chat_owner_changed") handlers.add(handler);
      return () => undefined;
    }) as never);
    setChatOwnerBackend(backend);
    await claimChats(["c1"]);
    let sent: boolean | void = true;
    act(() => {
      root.render(
        <ViewedChat
          shell={shellSession()}
          render={(owner) => (
            <button type="button" onClick={() => (sent = owner.onSubmit?.("c1", "hello", []))}>
              Send
            </button>
          )}
        />,
      );
    });
    // The owner lets go: the chat is this window's, and not read again yet.
    backend.claim.mockImplementation(async (ids: string[]) =>
      ids.map((chatId) => ({ chatId, owner: "me", mine: true }) as ChatOwnerClaim),
    );
    for (const handler of handlers) handler({ chatId: "c1", owner: null });
    await settle();
    await act(async () => {
      container.querySelector("button")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await settle();
    });
    // Not taken, so the composer keeps what was typed.
    expect(sent).toBe(false);
    expect(action).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("moving to this window");
  });

  it("does not pass on an edit of the last message, and keeps it in the box", async () => {
    const action = vi.fn(async () => true);
    setChatOwnerBackend(fakeBackend(action));
    await claimChats(["c1"]);
    let sent: boolean | void = true;
    let locked: boolean | undefined;
    act(() => {
      root.render(
        <ViewedChat
          shell={shellSession()}
          render={(owner) => {
            locked = owner.editLastTurnLocked;
            return (
              <button
                type="button"
                onClick={() => (sent = owner.onSubmit?.("c1", "again", [], { resendEdited: true }))}
              >
                Send
              </button>
            );
          }}
        />,
      );
    });
    expect(locked).toBe(true);
    await act(async () => {
      container.querySelector("button")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await settle();
    });
    expect(sent).toBe(false);
    expect(action).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("edited in the window");
  });

  it("keeps a refusal that was showing when the chat moved to this window", async () => {
    const action = vi.fn(async (_chatId: string, payload: unknown) => {
      if ((payload as { name: string }).name === "onSubmit") throw new Error("That window is closing.");
      return true;
    });
    const handlers = new Set<(payload: unknown) => void>();
    const backend = fakeBackend(action);
    backend.listen.mockImplementation((async (event: string, handler: (payload: unknown) => void) => {
      if (event === "chat_owner_changed") handlers.add(handler);
      return () => undefined;
    }) as never);
    setChatOwnerBackend(backend);
    await claimChats(["c1"]);
    const late = vi.fn();
    const stop = subscribeLateProblems(late);
    act(() => {
      root.render(<ViewedChat shell={shellSession()} render={(owner) => <Probe owner={owner} />} />);
    });
    await act(async () => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Send")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await settle();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("hello");
    expect(late).not.toHaveBeenCalled();
    // The owner lets go and the chat is read in here: the pane is drawn
    // again as this window's own, without the notice.
    backend.claim.mockImplementation(async (ids: string[]) =>
      ids.map((chatId) => ({ chatId, owner: "me", mine: true }) as ChatOwnerClaim),
    );
    for (const handler of handlers) handler({ chatId: "c1", owner: null });
    await settle();
    finishAdoption("c1");
    act(() => root.render(<div />));
    expect(late).toHaveBeenCalledWith(expect.stringContaining("hello"));
    stop();
  });

  it("keeps every refused message, not only the last", async () => {
    const action = vi.fn(async () => false);
    setChatOwnerBackend(fakeBackend(action));
    await claimChats(["c1"]);
    act(() => {
      root.render(
        <ViewedChat
          shell={shellSession()}
          render={(owner) => (
            <div>
              <button type="button" onClick={() => owner.onSubmit?.("c1", "first words", [])}>
                One
              </button>
              <button type="button" onClick={() => owner.onSubmit?.("c1", "second words", [])}>
                Two
              </button>
            </div>
          )}
        />,
      );
    });
    for (const label of ["One", "Two"]) {
      await act(async () => {
        [...container.querySelectorAll("button")]
          .find((button) => button.textContent === label)
          ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await settle();
      });
    }
    const alert = container.querySelector('[role="alert"]')?.textContent;
    expect(alert).toContain("first words");
    expect(alert).toContain("second words");
  });

  it("keeps every message the other window has not answered yet", async () => {
    const action = vi.fn(async () => {
      throw "The other window is still working on this. It may still go through.";
    });
    setChatOwnerBackend(fakeBackend(action));
    await claimChats(["c1"]);
    act(() => {
      root.render(
        <ViewedChat
          shell={shellSession()}
          render={(owner) => (
            <div>
              <button type="button" onClick={() => owner.onSubmit?.("c1", "first words", [])}>
                One
              </button>
              <button type="button" onClick={() => owner.onSubmit?.("c1", "second words", [])}>
                Two
              </button>
            </div>
          )}
        />,
      );
    });
    for (const label of ["One", "Two"]) {
      await act(async () => {
        [...container.querySelectorAll("button")]
          .find((button) => button.textContent === label)
          ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await settle();
      });
    }
    const alert = container.querySelector('[role="alert"]')?.textContent;
    expect(alert).toContain("has not answered yet");
    expect(alert).toContain("first words");
    expect(alert).toContain("second words");
  });

  it("says nothing more about a refusal when its tab is just closed", async () => {
    const action = vi.fn(async (_chatId: string, payload: unknown) => {
      if ((payload as { name: string }).name === "onSubmit") throw new Error("no");
      return true;
    });
    setChatOwnerBackend(fakeBackend(action));
    await claimChats(["c1"]);
    const late = vi.fn();
    const stop = subscribeLateProblems(late);
    act(() => {
      root.render(<ViewedChat shell={shellSession()} render={(owner) => <Probe owner={owner} />} />);
    });
    await act(async () => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Send")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await settle();
    });
    act(() => root.render(<div />));
    expect(late).not.toHaveBeenCalled();
    stop();
  });

  it("shows a refusal again when its tab was closed and is opened again", async () => {
    setChatOwnerBackend(fakeBackend(vi.fn(async () => false)));
    await claimChats(["c1"]);
    const late = vi.fn();
    const stop = subscribeLateProblems(late);
    const pane = <ViewedChat shell={shellSession()} render={(owner) => <Probe owner={owner} />} />;
    act(() => root.render(pane));
    await act(async () => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Send")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await settle();
    });
    act(() => root.render(<div />));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    act(() => root.render(pane));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("hello");
    // Dismissed, it is gone for good.
    act(() => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Dismiss")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    act(() => root.render(<div />));
    act(() => root.render(pane));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(late).not.toHaveBeenCalled();
    stop();
  });

  it("still shows a refusal that comes after the pane is gone", async () => {
    let refuse: (error: Error) => void = () => undefined;
    const action = vi.fn(() => new Promise<unknown>((_, reject) => (refuse = reject)));
    setChatOwnerBackend(fakeBackend(action));
    await claimChats(["c1"]);
    const late = vi.fn();
    const stop = subscribeLateProblems(late);
    act(() => {
      root.render(<ViewedChat shell={shellSession()} render={(owner) => <Probe owner={owner} />} />);
    });
    await act(async () => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Send")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await settle();
    });
    // The chat became this window's: its pane is the usual one now.
    act(() => root.render(<div />));
    refuse(new Error("That window no longer has this chat."));
    await settle();
    expect(late).toHaveBeenCalledWith(expect.stringContaining("hello"));
    stop();
  });

  it("keeps a typed answer the owner did not take", async () => {
    setChatOwnerBackend(fakeBackend(vi.fn(async () => false)));
    await claimChats(["c1"]);
    let owner: OwnerProbe = {};
    act(() => {
      root.render(
        <ViewedChat
          shell={shellSession()}
          render={(overrides) => {
            owner = overrides;
            return <Probe owner={overrides} />;
          }}
        />,
      );
    });
    await act(async () => {
      owner.onQuestionReply?.("c1", 7, {
        kind: "answered",
        answers: { q: ["__custom__"] },
        custom: { q: "my own words" },
      });
      await settle();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("my own words");
  });

  it("says nothing about a picked answer the owner did not take", async () => {
    setChatOwnerBackend(fakeBackend(vi.fn(async () => false)));
    await claimChats(["c1"]);
    let owner: OwnerProbe = {};
    act(() => {
      root.render(
        <ViewedChat
          shell={shellSession()}
          render={(overrides) => {
            owner = overrides;
            return <Probe owner={overrides} />;
          }}
        />,
      );
    });
    await act(async () => {
      owner.onQuestionReply?.("c1", 7, { kind: "answered", answers: { q: ["a"] } });
      await settle();
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("hands a refused edit back to the box while the pane is there", async () => {
    setChatOwnerBackend(fakeBackend(vi.fn(async () => false)));
    await claimChats(["c1"]);
    const late = vi.fn();
    const stop = subscribeLateProblems(late);
    let owner: OwnerProbe = {};
    act(() => {
      root.render(
        <ViewedChat
          shell={shellSession()}
          render={(overrides) => {
            owner = overrides;
            return <Probe owner={overrides} />;
          }}
        />,
      );
    });
    let taken: boolean | void = true;
    await act(async () => {
      taken = await owner.onEditQueuedMessage?.("c1", "m1", "edited words");
    });
    expect(taken).toBe(false);
    expect(late).not.toHaveBeenCalled();
    stop();
  });

  it("does not hand an edit back that the other window has not answered yet", async () => {
    const action = vi.fn(async () => {
      throw "The other window is still working on this. It may still go through.";
    });
    setChatOwnerBackend(fakeBackend(action));
    await claimChats(["c1"]);
    let owner: OwnerProbe = {};
    act(() => {
      root.render(
        <ViewedChat
          shell={shellSession()}
          render={(overrides) => {
            owner = overrides;
            return <Probe owner={overrides} />;
          }}
        />,
      );
    });
    let taken: boolean | void = false;
    await act(async () => {
      taken = await owner.onEditQueuedMessage?.("c1", "m1", "edited words");
    });
    // Handed back, the words would be sent a second time if the edit lands.
    expect(taken).toBe(true);
    const alert = container.querySelector('[role="alert"]')?.textContent;
    expect(alert).toContain("has not answered yet");
    expect(alert).toContain("edited words");
  });

  it("shows each kept notice in full and dismisses one at a time", async () => {
    const action = vi.fn(async () => false);
    setChatOwnerBackend(fakeBackend(action));
    await claimChats(["c1"]);
    const long = "long words ".repeat(200).trim();
    act(() => {
      root.render(
        <ViewedChat
          shell={shellSession()}
          render={(owner) => (
            <div>
              <button type="button" onClick={() => owner.onSubmit?.("c1", long, [])}>
                One
              </button>
              <button type="button" onClick={() => owner.onSaveDraft?.("c1", "second words", [])}>
                Two
              </button>
            </div>
          )}
        />,
      );
    });
    for (const label of ["One", "Two"]) {
      await act(async () => {
        [...container.querySelectorAll("button")]
          .find((button) => button.textContent === label)
          ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await settle();
      });
    }
    const notices = [...container.querySelectorAll('[role="alert"] [data-notice]')];
    expect(notices).toHaveLength(2);
    expect(notices[0]?.textContent).toContain(long);
    expect(notices[0]?.className).not.toContain("truncate");
    // Many long notices must not push the chat and its box out of reach.
    const all = container.querySelector('[role="alert"]')?.className ?? "";
    expect(all).toContain("max-h-");
    expect(all).toContain("overflow-y-auto");
    act(() => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Dismiss")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const left = container.querySelector('[role="alert"]')?.textContent;
    expect(left).not.toContain("long words");
    expect(left).toContain("second words");
  });

  it("shows a refused edit when its pane went before the answer", async () => {
    let answer: (taken: boolean) => void = () => undefined;
    const action = vi.fn(() => new Promise<unknown>((resolve) => (answer = resolve)));
    setChatOwnerBackend(fakeBackend(action));
    await claimChats(["c1"]);
    const late = vi.fn();
    const stop = subscribeLateProblems(late);
    let owner: OwnerProbe = {};
    act(() => {
      root.render(
        <ViewedChat
          shell={shellSession()}
          render={(overrides) => {
            owner = overrides;
            return <Probe owner={overrides} />;
          }}
        />,
      );
    });
    const saved = owner.onEditQueuedMessage?.("c1", "m1", "edited words");
    await settle();
    act(() => root.render(<div />));
    answer(false);
    // Taken care of here: the list must not put the words in a box that is gone.
    expect(await saved).toBe(true);
    expect(late).toHaveBeenCalledWith(expect.stringContaining("edited words"));
    stop();
  });

  it("useViewsChat is false before claim and true after", async () => {
    const action = vi.fn(async () => true);
    setChatOwnerBackend(fakeBackend(action));
    function Reads() {
      const viewed = useViewsChat("c1");
      return <span data-testid="viewed">{String(viewed)}</span>;
    }
    act(() => {
      root.render(<Reads />);
    });
    expect(container.querySelector('[data-testid="viewed"]')?.textContent).toBe("false");
    await claimChats(["c1"]);
    act(() => {
      root.render(<Reads />);
    });
    expect(container.querySelector('[data-testid="viewed"]')?.textContent).toBe("true");
  });
});