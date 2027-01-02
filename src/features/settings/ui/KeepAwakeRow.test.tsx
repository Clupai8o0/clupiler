// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { keepAwakeMode } from "../../power/model/keepAwake";
import { KeepAwakeRow } from "./KeepAwakeRow";

it("shows the default, saves choices and follows other windows", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    act(() => root.render(<KeepAwakeRow />));
    const group = host.querySelector('[role="radiogroup"]')!;
    expect(group.getAttribute("aria-label")).toBe("Keep the Mac awake while agents work");
    const options = [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(options.map((option) => option.textContent)).toEqual(["Always", "Not in power saving", "Never"]);
    const selected = () => group.querySelector('[aria-checked="true"]')?.textContent;
    expect(selected()).toBe("Not in power saving");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => {
      throw new Error("Storage full");
    });
    act(() => options[2].click());
    expect(selected()).toBe("Not in power saving");
    expect(host.textContent).toContain("Could not save");
    act(() => options[0].click());
    expect(keepAwakeMode()).toBe("always");
    expect(selected()).toBe("Always");
    expect(host.textContent).not.toContain("Could not save");
    act(() => options[2].click());
    expect(keepAwakeMode()).toBe("never");
    expect(selected()).toBe("Never");
    localStorage.clear();
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: null }));
    });
    expect(selected()).toBe("Not in power saving");
  } finally {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
