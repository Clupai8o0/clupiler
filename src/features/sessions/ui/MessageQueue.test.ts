// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { monoSessionCompletionMessage } from "../../monos/model/monoSessionCompletion";
import {
  claimChats,
  resetChatOwnership,
  setChatOwnerBackend,
  type ChatOwnerBackend,
} from "../owner/chatOwnership";
import { subscribeLateProblems } from "../owner/viewedChat";
import { MessageQueue } from "./MessageQueue";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("expands and collapses queued message text on click", () => {
  const long = "line one\nline two\nline three";
  act(() => {
    root.render(
      createElement(MessageQueue, {
        messages: [{ id: "m1", text: long, attachments: [] }],
        onEdit: vi.fn(),
        onDelete: vi.fn(),
      }),
    );
  });
  const btn =
    container.querySelector<HTMLButtonElement>(
      "[data-message-queue-card] button.text-left",
    )!;
  expect(btn.className).toContain("truncate");
  act(() => btn.click());
  expect(btn.className).toContain("whitespace-pre-wrap");
  act(() => btn.click());
  expect(btn.className).toContain("truncate");
});

it("sends the selected message during the current turn", () => {
  const onSteer = vi.fn();
  act(() =>
    root.render(
      createElement(MessageQueue, {
        messages: [{ id: "m1", text: "Also check this", attachments: [] }],
        onSteer,
      }),
    ),
  );
  const label = "Send during the current turn instead of waiting";
  const button = container.querySelector<HTMLButtonElement>(
    `button[aria-label="${label}"]`,
  )!;
  expect(button?.textContent?.trim()).toBe("Send now");
  expect(button.title).toBe(label);
  act(() => button.click());
  expect(onSteer).toHaveBeenCalledWith("m1");
});

it("says Send now stops the turn for an agent that takes nothing mid-turn", () => {
  act(() =>
    root.render(
      createElement(MessageQueue, {
        messages: [{ id: "m1", text: "Also check this", attachments: [] }],
        onSteer: vi.fn(),
        sendNowStops: true,
      }),
    ),
  );
  expect(container.querySelector('button[aria-label="Stop the current turn and send this now"]')?.textContent?.trim()).toBe("Send now");
});

it("labels a pending completion and offers removal without editing or steering it", () => {
  const message = monoSessionCompletionMessage({
    sessionId: "worker",
    requestId: "app-mono-monitor",
    project: "/code/project",
    prompt: "Review",
    session: undefined,
    outcome: { status: "completed", text: "Done" },
  });
  const container = document.createElement("div");
  container.innerHTML = renderToStaticMarkup(
    createElement(MessageQueue, {
      messages: [message],
      onSteer: vi.fn(),
      onEdit: vi.fn(),
      onDelete: vi.fn(),
      variant: "messages",
    }),
  );
  expect(container.textContent).toContain("Session completed: Agent session");
  expect(container.textContent).not.toContain(
    "Clupiler completion notification",
  );
  expect(container.textContent).not.toContain("Send now");
  expect(
    container.querySelector<HTMLButtonElement>(
      '[aria-label="Edit queued message"]',
    )?.disabled,
  ).toBe(true);
  expect(
    container.querySelector('[aria-label="Remove queued message"]'),
  ).not.toBeNull();
});

it("labels a combined report without exposing the app prompt", () => {
  const message = monoSessionCompletionMessage({
    sessionId: "worker",
    requestId: "request",
    project: "/code/project",
    prompt: "Review",
    outcome: { status: "completed", text: "Done" },
  });
  message.monoSessionCompletion!.sessionCount = 3;
  const markup = renderToStaticMarkup(
    createElement(MessageQueue, { messages: [message] }),
  );
  expect(markup).toContain("3 sessions finished");
  expect(markup).not.toContain("Clupiler completion notification");
});

function watchedBy(owner: string | null): ChatOwnerBackend {
  return {
    claim: async (ids) =>
      ids.map((chatId) => ({ chatId, owner: owner ?? "me", mine: !owner })),
    release: async () => undefined,
    publish: async () => 1,
    action: async () => undefined,
    take: async () => [],
    reply: async () => undefined,
    watched: async () => ({}),
    listen: async () => () => undefined,
  };
}

function editFirstMessage(text: string) {
  act(() =>
    container
      .querySelector<HTMLButtonElement>('button[aria-label="Edit queued message"]')!
      .click(),
  );
  const box = container.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Edit queued message"]',
  )!;
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => {
    set.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("keeps the words of an edit that was open when the chat moved to this window", async () => {
  resetChatOwnership();
  setChatOwnerBackend(watchedBy("other"));
  await claimChats(["c1"]);
  const late = vi.fn();
  const stop = subscribeLateProblems(late);
  const queue = () =>
    createElement(MessageQueue, {
      messages: [{ id: "m1", text: "first words", attachments: [] }],
      status: "paused",
      sessionId: "c1",
      onEdit: vi.fn(),
      onDelete: vi.fn(),
    });
  act(() => root.render(queue()));
  editFirstMessage("better words");
  // The chat became this window's: the pane is drawn again as its own.
  resetChatOwnership();
  act(() => root.render(createElement("div")));
  expect(late).toHaveBeenCalledWith(expect.stringContaining("better words"));
  stop();
});

it("says nothing about an open edit when the list just goes away", async () => {
  resetChatOwnership();
  const late = vi.fn();
  const stop = subscribeLateProblems(late);
  act(() =>
    root.render(
      createElement(MessageQueue, {
        messages: [{ id: "m1", text: "first words", attachments: [] }],
        status: "paused",
        sessionId: "c1",
        onEdit: vi.fn(),
        onDelete: vi.fn(),
      }),
    ),
  );
  editFirstMessage("better words");
  act(() => root.render(createElement("div")));
  expect(late).not.toHaveBeenCalled();
  stop();
});
