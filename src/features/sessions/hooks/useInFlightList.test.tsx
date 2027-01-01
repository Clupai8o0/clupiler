// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isQuitSaving } from "../../../app/model/appLifecycle";
import { newTab, type WorkspaceTab } from "../../workspace/model/layout";
import { replaceInFlightSessions } from "../data/sessionStore";
import { newSession, type Session } from "../model/session";
import { useInFlightList } from "./useInFlightList";

vi.mock("../../../app/model/appLifecycle", () => ({ isQuitSaving: vi.fn(() => false) }));
vi.mock("../data/sessionStore", () => ({ replaceInFlightSessions: vi.fn(async () => {}) }));

let root: Root;
let list: ReturnType<typeof useInFlightList>;

function Tree(props: { sessions: Session[]; tabs: WorkspaceTab[] }) {
  list = useInFlightList(props);
  return null;
}

function render(sessions: Session[], tabs: WorkspaceTab[] = []) {
  act(() => root.render(<Tree sessions={sessions} tabs={tabs} />));
}

function running(cwd: string) {
  const session = newSession("cursor", cwd);
  session.blocks.push({ id: "user", role: "user", text: "hello" });
  session.busy = true;
  return session;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe("useInFlightList", () => {
  it("keeps the boot snapshot, writes busy chats in tab order once and clears on finish", () => {
    render([]);
    expect(replaceInFlightSessions).not.toHaveBeenCalled();
    expect(list.sawInFlight.current).toBe(false);

    const parked = running("/parked");
    const open = running("/open");
    const tabs = [newTab(open.id)];
    render([parked, open], tabs);
    expect(replaceInFlightSessions).toHaveBeenCalledWith([
      { sessionId: open.id, cwd: open.cwd },
      { sessionId: parked.id, cwd: parked.cwd },
    ]);
    expect(list.sawInFlight.current).toBe(true);
    expect(list.inFlightSyncKey.current).toBe([open.id, parked.id].join("\n"));
    render([parked, { ...open }], tabs);
    expect(replaceInFlightSessions).toHaveBeenCalledTimes(1);

    render([]);
    expect(replaceInFlightSessions).toHaveBeenCalledTimes(2);
    expect(replaceInFlightSessions).toHaveBeenLastCalledWith([]);
  });

  it("leaves the quit save alone and rewrites the same list after a cancelled quit", () => {
    const chat = running("/project");
    render([chat]);
    vi.mocked(isQuitSaving).mockReturnValueOnce(true);
    render([]);
    expect(replaceInFlightSessions).toHaveBeenCalledTimes(1);
    expect(list.inFlightSyncKey.current).toBeNull();

    render([chat]);
    expect(replaceInFlightSessions).toHaveBeenCalledTimes(2);
    expect(replaceInFlightSessions).toHaveBeenLastCalledWith([
      { sessionId: chat.id, cwd: chat.cwd },
    ]);
  });
});
