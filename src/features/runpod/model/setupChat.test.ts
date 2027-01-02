// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { requestRunpodChat, useRunpodSetupChat } from "./setupChat";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.useRealTimers();
});

it("opens one chat for a double click, and another one later", () => {
  vi.useFakeTimers();
  const open = vi.fn();
  function Host() {
    useRunpodSetupChat(open);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(Host)));
  requestRunpodChat();
  requestRunpodChat();
  expect(open).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(2_000);
  requestRunpodChat();
  expect(open).toHaveBeenCalledTimes(2);
  act(() => root.unmount());
  vi.advanceTimersByTime(5_000);
  requestRunpodChat();
  expect(open).toHaveBeenCalledTimes(2);
});
