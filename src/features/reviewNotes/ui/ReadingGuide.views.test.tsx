// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UnifiedDiffFileModel } from "../../source-control/model/unifiedDiffDocument";
import { resetGuides, startGuide } from "../model/guideRun";
import { useReadingGuide } from "./ReadingGuide";
import type { ReviewChat } from "./ReviewChat";

const chat: ReviewChat = { chatId: "chat", harness: "claude", cwd: "/repo" };
const file = (path: string) => ({ id: path, path, label: path, additions: 1, deletions: 0 }) as UnifiedDiffFileModel;
// Each diff view of the chat shows its own list of files.
const lists = Array.from({ length: 12 }, (_, view) => [file("a.ts"), file(`view-${view}.ts`)]);

let root: Root;
let box: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetGuides();
  box = document.createElement("div");
  document.body.append(box);
  root = createRoot(box);
});

afterEach(() => {
  act(() => root.unmount());
  box.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function View({ shown }: { shown: UnifiedDiffFileModel[] }) {
  const guide = useReadingGuide(chat, shown);
  return (
    <p data-view="">
      {guide.state.status === "ready" ? `${guide.state.order.join(",")} +${guide.state.added}` : guide.state.status}
    </p>
  );
}

describe("one chat's guide in many diff views", () => {
  it("shows in twelve mounted views without React going round in circles", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await act(async () => root.render(<>{lists.map((shown, view) => <View key={view} shown={shown} />)}</>));
    await act(async () => {
      startGuide("chat", [{ path: "a.ts", additions: 1, deletions: 0 }], async () =>
        JSON.stringify([{ path: "a.ts", why: "start here" }]));
      await new Promise((done) => setTimeout(done, 0));
    });
    const views = [...box.querySelectorAll("[data-view]")].map((view) => view.textContent);
    expect(views).toHaveLength(12);
    expect(views[0]).toBe("a.ts,view-0.ts +1");
    expect(views[11]).toBe("a.ts,view-11.ts +1");
    expect(errors).not.toHaveBeenCalled();
  });
});
