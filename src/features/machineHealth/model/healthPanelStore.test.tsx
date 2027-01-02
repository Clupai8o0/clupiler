// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { closeHealthPanel, openHealthPanel, toggleHealthPanel, useHealthPanelOpen } from "./healthPanelStore";

it("starts closed and keeps independent callers in sync", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  function Reader() {
    return useHealthPanelOpen() ? "open" : "closed";
  }
  try {
    act(() => root.render(<><Reader /><Reader /></>));
    expect(host.textContent).toBe("closedclosed");
    act(openHealthPanel);
    act(openHealthPanel);
    expect(host.textContent).toBe("openopen");
    act(toggleHealthPanel);
    expect(host.textContent).toBe("closedclosed");
    act(toggleHealthPanel);
    expect(host.textContent).toBe("openopen");
    act(closeHealthPanel);
    expect(host.textContent).toBe("closedclosed");
  } finally {
    act(() => root.unmount());
    closeHealthPanel();
    vi.unstubAllGlobals();
  }
});
