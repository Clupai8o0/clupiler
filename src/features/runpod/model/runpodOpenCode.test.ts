import { describe, expect, it, vi } from "vitest";
import type { OwnEndpoint } from "../../../integrations/harness/providers/opencode/opencodeEndpoints";
import { removeByHand, syncRunpodModel, type RunpodEndpointInfo, type RunpodOpenCodeDeps } from "./runpodOpenCode";

const ID = "clupiler-runpod";
const info: RunpodEndpointInfo = {
  url: "http://127.0.0.1:43117/v1",
  key: "run-key",
  model: "deepseek",
  contextTokens: 131072,
  images: true,
  mine: true,
};
const wanted: OwnEndpoint = {
  id: ID,
  name: "Runpod",
  url: info.url,
  models: ["deepseek"],
  limits: { deepseek: { context: 131072, output: 32000 } },
  images: { deepseek: true },
};

function fixture(start: string | null = null, current: OwnEndpoint[] = [], endpoint: RunpodEndpointInfo | null = info) {
  let added = start;
  const log: string[] = [];
  const step = (name: string) => vi.fn(async () => void log.push(name));
  const api = {
    endpoints: vi.fn(async () => current),
    saveEndpoint: step("save"),
    removeEndpoint: step("remove"),
    close: step("close"),
  };
  const deps: RunpodOpenCodeDeps = {
    endpoint: vi.fn(async () => endpoint),
    saved: vi.fn(async () => current[0] ?? null),
    listed: vi.fn(async () => true),
    open: vi.fn(async () => api),
    showNewModels: step("show"),
    dropModels: step("drop"),
    added: { get: () => added, set: (value) => void (added = value) },
  };
  return { api, deps, log, added: () => added };
}

describe("the rented model in OpenCode", () => {
  it("is added once per run, with its key and limits", async () => {
    const current: OwnEndpoint[] = [];
    const f = fixture(null, current);
    expect(await syncRunpodModel("run1", f.deps)).toBeUndefined();
    current.push(wanted);
    expect(f.api.saveEndpoint).toHaveBeenCalledWith(wanted, "run-key", undefined);
    expect(f.log).toEqual(["save", "close", "show"]);
    expect(f.deps.showNewModels).toHaveBeenCalledWith("deepseek");
    await syncRunpodModel("run1", f.deps);
    expect(f.deps.open).toHaveBeenCalledTimes(1);
  });

  it("comes back when something took it out while the model is on", async () => {
    const f = fixture("run1", []);
    expect(await syncRunpodModel("run1", f.deps)).toBeUndefined();
    expect(f.api.saveEndpoint).toHaveBeenCalledWith(wanted, "run-key", undefined);
    expect(f.log).toEqual(["save", "close", "show"]);
    expect(f.added()).toBe("run1");
    // Left to the window that added it.
    const other = fixture("run1", [], { ...info, key: "", mine: false });
    expect(await syncRunpodModel("run1", other.deps)).toBeUndefined();
    expect(other.deps.open).not.toHaveBeenCalled();
  });

  it("stays out for the rest of the run when the user removes it", async () => {
    const f = fixture("run1", []);
    const remove = vi.fn(async () => {});
    await removeByHand("my-server", remove, f.deps.added);
    expect(f.added()).toBe("run1");
    await expect(removeByHand(ID, async () => Promise.reject(new Error("no")), f.deps.added)).rejects.toThrow("no");
    expect(f.added()).toBe("run1");
    await removeByHand(ID, remove, f.deps.added);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(await syncRunpodModel("run1", f.deps)).toBeUndefined();
    expect(f.deps.open).not.toHaveBeenCalled();
    await syncRunpodModel("run2", f.deps);
    expect(f.log).toEqual(["save", "close", "show"]);
    expect(f.added()).toBe("run2");
  });

  it("is changed by one window at a time", async () => {
    const request = vi.fn((_name: string, work: () => Promise<unknown>) => work());
    vi.stubGlobal("navigator", { locks: { request } });
    try {
      const f = fixture("run1", [wanted]);
      await syncRunpodModel("run1", f.deps);
      await removeByHand(ID, async () => {}, f.deps.added);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(request.mock.calls.map(([name]) => name)).toEqual(Array(2).fill("monocode:runpod:opencode"));
  });

  it("is not put over an entry of another kind, or one put back meanwhile", async () => {
    const other = fixture("run1", []);
    vi.mocked(other.deps.saved).mockResolvedValue("other");
    expect(await syncRunpodModel("run1", other.deps)).toBeUndefined();
    expect(other.deps.open).not.toHaveBeenCalled();
    const back = fixture("run1", [wanted]);
    vi.mocked(back.deps.saved).mockResolvedValueOnce(null);
    expect(await syncRunpodModel("run1", back.deps)).toBeUndefined();
    expect(back.log).toEqual(["close"]);
    expect(back.added()).toBe("run1");
    // Removed by hand in another window meanwhile.
    const removed = fixture("run1", []);
    removed.api.endpoints.mockImplementationOnce(async () => {
      removed.deps.added.set("off:run1");
      return [];
    });
    expect(await syncRunpodModel("run1", removed.deps)).toBeUndefined();
    expect(removed.log).toEqual(["close"]);
    expect(removed.added()).toBe("off:run1");
  });

  it("gets a menu that missed it up to date, without touching the settings", async () => {
    for (const mine of [true, false]) {
      // The address was changed by hand: still ours, and left as it is.
      const f = fixture("run1", [{ ...wanted, url: "http://127.0.0.1:43118/v1" }], { ...info, mine });
      vi.mocked(f.deps.listed).mockResolvedValueOnce(false);
      expect(await syncRunpodModel("run1", f.deps)).toBeUndefined();
      expect(f.deps.showNewModels).toHaveBeenCalledWith("deepseek");
      await syncRunpodModel("run1", f.deps);
      expect(f.log).toEqual(["show"]);
      expect(f.deps.open).not.toHaveBeenCalled();
    }
  });

  it("is tried again when the menu did not get it", async () => {
    const f = fixture();
    vi.mocked(f.deps.showNewModels).mockRejectedValueOnce(new Error("not listed"));
    expect(await syncRunpodModel("run1", f.deps)).toEqual({ problem: "not listed" });
    expect(f.added()).toBe("adding:run1");
    expect(await syncRunpodModel("run1", f.deps)).toBeUndefined();
    expect(f.added()).toBe("run1");
  });

  it("gets the new key on a new run, though the address is the same", async () => {
    const f = fixture("run1", [wanted]);
    await syncRunpodModel("run2", f.deps);
    expect(f.api.saveEndpoint).toHaveBeenCalledWith(wanted, "run-key", wanted);
    expect(f.added()).toBe("run2");
  });

  it("is removed when the pod is off, also after a crash in the middle of adding", async () => {
    for (const before of ["run1", "adding:run1"]) {
      const f = fixture(before);
      await syncRunpodModel(null, f.deps);
      expect(f.api.removeEndpoint).toHaveBeenCalledWith(ID);
      expect(f.log).toEqual(["remove", "close", "drop"]);
      expect(f.added()).toBeNull();
    }
  });

  it("never starts OpenCode when there is nothing to do", async () => {
    const off = fixture();
    await syncRunpodModel(null, off.deps);
    const other = fixture(null, [], { ...info, mine: false });
    expect(await syncRunpodModel("run1", other.deps)).toEqual({ later: true });
    expect(off.deps.open).not.toHaveBeenCalled();
    expect(other.deps.open).not.toHaveBeenCalled();
    expect(other.added()).toBeNull();
  });

  it("leaves a provider with the same name alone unless this app added it", async () => {
    const theirs = { ...wanted, url: "https://my-server.example/v1" };
    const f = fixture(null, [theirs]);
    expect(await syncRunpodModel("run1", f.deps)).toEqual({ problem: expect.stringContaining("didn't add") });
    expect(f.log).toEqual(["close"]);
    expect(f.added()).toBeNull();
    // Also when they put it in the place of ours.
    const swapped = fixture("run1", [theirs]);
    expect(await syncRunpodModel("run2", swapped.deps)).toEqual({ problem: expect.stringContaining("didn't add") });
    const off = fixture("run1", [theirs]);
    await syncRunpodModel(null, off.deps);
    expect(off.log).toEqual(["close"]);
    expect(off.added()).toBeNull();
    // Our own one, left behind when the saved mark was lost.
    const left = fixture(null, [wanted]);
    await syncRunpodModel("run1", left.deps);
    expect(left.added()).toBe("run1");
  });

  it("says what went wrong, closes OpenCode, and tries again next time", async () => {
    const f = fixture();
    f.api.saveEndpoint.mockRejectedValueOnce(new Error("OpenCode is not installed"));
    expect(await syncRunpodModel("run1", f.deps)).toEqual({ problem: "OpenCode is not installed" });
    expect(f.log).toEqual(["close"]);
    await syncRunpodModel("run1", f.deps);
    expect(f.added()).toBe("run1");
  });
});
