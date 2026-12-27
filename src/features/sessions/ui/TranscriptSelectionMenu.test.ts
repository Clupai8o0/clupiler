// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddToTerminalContext } from "../../terminal/ui/AddToTerminalButton";
import { TranscriptSelectionMenu } from "./TranscriptSelectionMenu";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("TranscriptSelectionMenu", () => {
  it("keeps selected text available when saving a note fails", async () => {
    let rejectSave!: (reason: Error) => void;
    const onDismiss = vi.fn();
    const onAddToNotes = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSave = reject;
        }),
    );
    act(() =>
      root.render(
        createElement(TranscriptSelectionMenu, {
          selection: { text: "Keep this", rect: new DOMRect(10, 20, 100, 20) },
          onAddToNotes,
          onDismiss,
        }),
      ),
    );
    const button = document.querySelector<HTMLButtonElement>(
      '[role="toolbar"] button',
    )!;
    await act(async () => button.click());
    expect(onDismiss).not.toHaveBeenCalled();
    expect(button.disabled).toBe(true);
    await act(async () => rejectSave(new Error("Disk full")));
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "Disk full",
    );
    expect(button.disabled).toBe(false);
    onAddToNotes.mockResolvedValue();
    await act(async () => button.click());
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("offers the selected text to both chat and notes", () => {
    const onAddToChat = vi.fn();
    const onAddToNotes = vi.fn();
    const onDismiss = vi.fn();
    act(() =>
      root.render(
        createElement(TranscriptSelectionMenu, {
          selection: {
            text: "A useful link",
            rect: new DOMRect(10, 20, 100, 20),
          },
          onAddToChat,
          onAddToNotes,
          onDismiss,
        }),
      ),
    );

    const toolbar = document.querySelector(
      '[role="toolbar"][aria-label="Selected text actions"]',
    );
    expect(toolbar?.textContent).toContain("Add to chat");
    expect(toolbar?.textContent).toContain("Add to notes");

    const notes = Array.from(toolbar?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent?.includes("Add to notes"),
    );
    act(() => notes?.click());

    expect(onAddToNotes).toHaveBeenCalledWith("A useful link");
    expect(onAddToChat).not.toHaveBeenCalled();
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  const renderInTerminalChat = (
    add: ((command: string) => Promise<boolean>) | null,
    text: string,
    onDismiss = vi.fn(),
  ) =>
    act(() =>
      root.render(
        createElement(
          AddToTerminalContext.Provider,
          { value: add },
          createElement(TranscriptSelectionMenu, {
            selection: { text, rect: new DOMRect(10, 20, 100, 20) },
            onAddToChat: vi.fn(),
            onDismiss,
          }),
        ),
      ),
    );
  const terminalAction = () =>
    [...document.querySelectorAll<HTMLButtonElement>('[role="toolbar"] button')]
      .find((button) => button.textContent === "Add to terminal");

  it("adds the selected words to the terminal, and says when it could not", async () => {
    const add = vi.fn(async () => false);
    const onDismiss = vi.fn();
    renderInTerminalChat(add, "$ npm test", onDismiss);
    await act(async () => terminalAction()!.click());
    expect(add).toHaveBeenCalledWith("npm test");
    expect(onDismiss).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "Couldn't add to terminal.",
    );
    add.mockResolvedValue(true);
    await act(async () => terminalAction()!.click());
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("offers no terminal where the chat has none", () => {
    renderInTerminalChat(null, "npm test");
    expect(terminalAction()).toBeUndefined();
  });

  it("leaves a newer selection alone when the terminal was slow", async () => {
    let finish!: (added: boolean) => void;
    const add = () => new Promise<boolean>((resolve) => (finish = resolve));
    const onDismiss = vi.fn();
    renderInTerminalChat(add, "first", onDismiss);
    await act(async () => terminalAction()!.click());
    renderInTerminalChat(add, "second", onDismiss);
    await act(async () => finish(true));
    expect(onDismiss).not.toHaveBeenCalled();
    expect(terminalAction()!.disabled).toBe(false);
  });
});
