// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { markAsleep, markAwake, resetAsleep } from "../../../integrations/harness/core/asleep";
import { useAsleep, useAsleepSet } from "./useAsleep";

it("follows one chat or the whole set without rerendering other rows", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const renders = vi.fn();
  function Row() {
    renders();
    return useAsleep("a") ? "asleep" : "awake";
  }
  function Count() {
    return useAsleepSet().size;
  }
  try {
    act(() => root.render(<><Row /><Count /></>));
    expect(host.textContent).toBe("awake0");
    act(() => markAsleep("b"));
    expect(host.textContent).toBe("awake1");
    expect(renders).toHaveBeenCalledOnce();
    act(() => markAsleep("a"));
    expect(host.textContent).toBe("asleep2");
    act(() => markAwake("a"));
    expect(host.textContent).toBe("awake1");
  } finally {
    act(() => root.unmount());
    resetAsleep();
    vi.unstubAllGlobals();
  }
});
