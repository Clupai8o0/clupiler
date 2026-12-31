// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "../model/session";
import type { SessionPaneProps } from "../ui/SessionPane";
import {
  claimChats,
  resetChatOwnership,
  setChatOwnerBackend,
  type ChatOwnerBackend,
  type ChatOwnerClaim,
} from "./chatOwnership";
import { useViewsChat, ViewedChat } from "./ViewedChatPane";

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
    </div>
  );
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetChatOwnership();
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