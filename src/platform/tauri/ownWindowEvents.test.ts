import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  listen: vi.fn(async () => () => undefined),
  current: vi.fn((): { label: string } => ({ label: "second" })),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: api.listen }));
vi.mock("@tauri-apps/api/webviewWindow", () => ({ getCurrentWebviewWindow: api.current }));

import { listenInThisWindow } from "./ownWindowEvents";

beforeEach(() => vi.clearAllMocks());

describe("listenInThisWindow", () => {
  it("hears only what is sent to this window, not to the others", async () => {
    const handler = vi.fn();
    await listenInThisWindow("monocode-mobile-request", handler);
    expect(api.listen).toHaveBeenCalledWith("monocode-mobile-request", handler, {
      target: { kind: "WebviewWindow", label: "second" },
    });
  });

  it("listens plainly where there is no app window", async () => {
    api.current.mockImplementationOnce(() => {
      throw new Error("no window");
    });
    const handler = vi.fn();
    await listenInThisWindow("monocode-control-request", handler);
    expect(api.listen).toHaveBeenCalledWith("monocode-control-request", handler);
  });
});
