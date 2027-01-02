// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NoteBox } from "./NoteBox";

const onSubmit = vi.fn(() => true);
const onDismiss = vi.fn();
let root: Root;
let box: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  box = document.createElement("div");
  document.body.append(box);
  root = createRoot(box);
});

afterEach(() => {
  act(() => root.unmount());
  box.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function render(limit?: number) {
  act(() => root.render(
    <NoteBox anchor={new DOMRect(10, 10, 10, 10)} location="a.ts:3" label="Note on a.ts:3"
      limit={limit} onSubmit={onSubmit} onDismiss={onDismiss} />,
  ));
  return document.querySelector<HTMLTextAreaElement>("[data-note-box] textarea")!;
}

function fill(field: HTMLTextAreaElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const submit = () => act(() => {
  document.querySelector<HTMLFormElement>("[data-note-box] form")!
    .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
});

describe("the note box", () => {
  it("keeps a note that is too long, says by how much, and saves nothing", () => {
    const field = render();
    fill(field, "a".repeat(9_000));
    submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
    expect(document.querySelector('[data-note-box] [role="alert"]')!.textContent).toBe("This is 1,000 characters too long");
    expect(field.value).toHaveLength(9_000);

    fill(field, "short enough");
    expect(document.querySelector('[data-note-box] [role="alert"]')).toBeNull();
    submit();
    expect(onSubmit).toHaveBeenCalledWith("short enough");
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("takes any length where the text is not a note", () => {
    const field = render(Infinity);
    fill(field, "a".repeat(9_000));
    submit();
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});
