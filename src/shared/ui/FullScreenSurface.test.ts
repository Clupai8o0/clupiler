// @vitest-environment happy-dom
import { act, createElement, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LAYER } from "../lib/layers";
import { FullScreenSurface } from "./FullScreenSurface";
import { Popover } from "./Popover";

describe("FullScreenSurface", () => {
  let container: HTMLDivElement;
  let trigger: HTMLButtonElement;
  let root: Root;
  const onClose = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    trigger = document.createElement("button");
    document.body.append(trigger, container);
    root = createRoot(container);
    onClose.mockClear();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    trigger.remove();
    vi.unstubAllGlobals();
  });

  function render(
    full: boolean,
    visible = true,
    child: ReactNode = createElement("video"),
  ) {
    act(() => {
      root.render(
        createElement(
          FullScreenSurface,
          { name: "demo.mp4", visible, full, onClose },
          child,
        ),
      );
    });
    return container.firstElementChild as HTMLDivElement;
  }

  function escape() {
    const event = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      document.activeElement!.dispatchEvent(event);
    });
    return event;
  }

  it("lifts the same surface and child in place and restores focus", () => {
    const surface = render(false);
    const video = surface.querySelector("video")!;
    const show = vi.fn();
    const hide = vi.fn();
    Object.defineProperties(surface, {
      showPopover: { value: show },
      hidePopover: { value: hide },
    });
    trigger.focus();
    expect(render(true)).toBe(surface);
    expect(surface.popover).toBe("manual");
    expect(show).toHaveBeenCalledOnce();
    expect(surface.querySelector("video")).toBe(video);
    expect(video.parentElement).toBe(surface);
    expect(surface.getAttribute("data-full-screen")).toBe("");
    expect(surface.getAttribute("role")).toBe("dialog");
    expect(surface.getAttribute("aria-modal")).toBe("true");
    expect(surface.getAttribute("aria-label")).toBe("Full screen: demo.mp4");
    expect(document.activeElement).toBe(surface);
    const exit = surface.querySelector<HTMLButtonElement>(
      '[aria-label="Exit full screen"]',
    )!;
    exit.focus();
    exit.click();
    expect(onClose).toHaveBeenCalledOnce();
    expect(render(false)).toBe(surface);
    expect(hide).toHaveBeenCalledOnce();
    expect(surface.querySelector("video")).toBe(video);
    expect(document.activeElement).toBe(trigger);
    for (const name of [
      "popover",
      "data-full-screen",
      "role",
      "aria-modal",
      "aria-label",
      "tabindex",
    ]) {
      expect(surface.hasAttribute(name)).toBe(false);
    }
  });

  it("swallows Escape even without the browser popover API", () => {
    const surface = render(false);
    Object.defineProperty(surface, "showPopover", { value: undefined });
    const bubble = vi.fn();
    container.addEventListener("keydown", bubble);
    trigger.focus();
    render(true);
    expect(surface.style.zIndex).toBe(String(LAYER.dialog));
    expect(surface.hasAttribute("popover")).toBe(false);
    expect(escape().defaultPrevented).toBe(true);
    expect(bubble).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
    render(false);
    expect(document.activeElement).toBe(trigger);
    expect(escape().defaultPrevented).toBe(false);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("hosts a menu inside the surface and gives it the first Escape", () => {
    function Menu() {
      const [open, setOpen] = useState(true);
      return open
        ? createElement(Popover, {
            anchor: { x: 30, y: 40 },
            autoFocus: true,
            tabIndex: -1,
            role: "menu",
            onDismiss: () => setOpen(false),
          })
        : null;
    }

    const surface = render(true);
    render(true, true, createElement(Menu));
    const menu = surface.querySelector('[role="menu"]');
    expect(menu).not.toBeNull();
    expect(document.activeElement).toBe(menu);
    expect(escape().defaultPrevented).toBe(true);
    expect(document.querySelector("[data-popover-side]")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    escape();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("closes without taking focus back from an outside control", () => {
    trigger.focus();
    const surface = render(true);
    const other = document.createElement("input");
    container.after(other);
    try {
      expect(document.activeElement).toBe(surface);
      other.focus();
      expect(onClose).toHaveBeenCalledOnce();
      render(false);
      expect(document.activeElement).toBe(other);
    } finally {
      other.remove();
    }
  });

  it("closes when its pane is hidden", () => {
    render(true);
    render(true, false);
    expect(onClose).toHaveBeenCalledOnce();
  });
});
