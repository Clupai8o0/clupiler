import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OwnEndpoint } from "../../../integrations/harness/providers/opencode/opencodeEndpoints";
import {
  syncRunpodModel,
  type RunpodEndpointInfo,
  type RunpodOpenCodeApi,
  type RunpodOpenCodeDeps,
} from "./runpodOpenCode";

const info: RunpodEndpointInfo = {
  url: "http://127.0.0.1:9000/v1",
  key: "runpod-key",
  model: "deepseek",
  contextTokens: 131072,
  mine: true,
};

function wanted(overrides: Partial<RunpodEndpointInfo> = {}): OwnEndpoint {
  const given = { ...info, ...overrides };
  return {
    id: "runpod",
    name: "Runpod",
    url: given.url,
    models: [given.model],
    limits: {
      [given.model]: {
        context: given.contextTokens,
        output: Math.min(32000, Math.floor(given.contextTokens / 4)),
      },
    },
  };
}

const saved: OwnEndpoint = {
  id: "runpod",
  name: "Runpod",
  url: info.url,
  models: ["deepseek"],
  limits: { deepseek: { context: 131072, output: 32000 } },
};

function fixture(current: OwnEndpoint[] = []) {
  const log: string[] = [];
  const api = {
    endpoints: vi.fn(async () => {
      log.push("endpoints");
      return current;
    }),
    saveEndpoint: vi.fn(async () => {
      log.push("saveEndpoint");
    }),
    removeEndpoint: vi.fn(async () => {
      log.push("removeEndpoint");
    }),
    close: vi.fn(async () => {
      log.push("close");
    }),
  } satisfies RunpodOpenCodeApi;
  const deps: RunpodOpenCodeDeps = {
    endpoint: vi.fn(async () => info),
    open: vi.fn(async () => api),
    showNewModels: vi.fn(async () => {
      log.push("showNewModels");
    }),
    dropModels: vi.fn(async () => {
      log.push("dropModels");
    }),
  };
  return { api, deps, log };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("syncRunpodModel", () => {
  it("saves the local model with its limits and key, then refreshes models and closes", async () => {
    const { api, deps, log } = fixture();
    expect(await syncRunpodModel(deps)).toBeUndefined();
    expect(api.saveEndpoint).toHaveBeenCalledWith(saved, "runpod-key", undefined);
    expect(deps.showNewModels).toHaveBeenCalledTimes(1);
    expect(api.removeEndpoint).not.toHaveBeenCalled();
    expect(deps.dropModels).not.toHaveBeenCalled();
    expect(api.close).toHaveBeenCalledTimes(1);
    expect(log).toEqual(["endpoints", "saveEndpoint", "showNewModels", "close"]);
  });

  it("caps output at 32000 and otherwise uses a quarter of the context", async () => {
    const { api, deps } = fixture();
    await syncRunpodModel({
      ...deps,
      endpoint: vi.fn(async () => ({ ...info, contextTokens: 10000 })),
    });
    expect(api.saveEndpoint).toHaveBeenCalledWith(
      {
        ...saved,
        limits: { deepseek: { context: 10000, output: 2500 } },
      },
      "runpod-key",
      undefined,
    );
  });

  it("updates a changed endpoint with the existing one as before", async () => {
    const before: OwnEndpoint = {
      ...saved,
      url: "http://127.0.0.1:8000/v1",
    };
    const { api, deps, log } = fixture([before]);
    expect(await syncRunpodModel(deps)).toBeUndefined();
    expect(api.saveEndpoint).toHaveBeenCalledWith(saved, "runpod-key", before);
    expect(deps.showNewModels).toHaveBeenCalledTimes(1);
    expect(log).toEqual(["endpoints", "saveEndpoint", "showNewModels", "close"]);
  });

  it("skips the write and refresh when nothing changed", async () => {
    const { api, deps, log } = fixture([saved]);
    expect(await syncRunpodModel(deps)).toBeUndefined();
    expect(api.saveEndpoint).not.toHaveBeenCalled();
    expect(deps.showNewModels).not.toHaveBeenCalled();
    expect(api.close).toHaveBeenCalledTimes(1);
    expect(log).toEqual(["endpoints", "close"]);
  });

  it("does nothing when another window owns the update", async () => {
    const { api, deps } = fixture([saved]);
    expect(
      await syncRunpodModel({
        ...deps,
        endpoint: vi.fn(async () => ({ ...info, mine: false })),
      }),
    ).toBeUndefined();
    expect(deps.open).toHaveBeenCalledTimes(1);
    expect(api.endpoints).not.toHaveBeenCalled();
    expect(api.saveEndpoint).not.toHaveBeenCalled();
    expect(deps.showNewModels).not.toHaveBeenCalled();
    expect(api.close).toHaveBeenCalledTimes(1);
  });

  it("removes the runpod endpoint when the pod is off and it is local", async () => {
    const local: OwnEndpoint = { ...saved, url: "http://127.0.0.1:8000/v1" };
    const { api, deps, log } = fixture([local]);
    expect(
      await syncRunpodModel({ ...deps, endpoint: vi.fn(async () => null) }),
    ).toBeUndefined();
    expect(api.removeEndpoint).toHaveBeenCalledWith("runpod");
    expect(deps.dropModels).toHaveBeenCalledWith("runpod");
    expect(api.saveEndpoint).not.toHaveBeenCalled();
    expect(deps.showNewModels).not.toHaveBeenCalled();
    expect(api.close).toHaveBeenCalledTimes(1);
    expect(log).toEqual(["endpoints", "removeEndpoint", "dropModels", "close"]);
  });

  it.each([
    ["absent", []],
    ["not local", [{ ...saved, url: "http://gpu.example/v1" }]],
    ["localhost by name", [{ ...saved, url: "http://localhost:8000/v1" }]],
  ])("leaves the endpoint alone when the pod is off and it is %s", async (_, current) => {
    const { api, deps } = fixture(current);
    expect(
      await syncRunpodModel({ ...deps, endpoint: vi.fn(async () => null) }),
    ).toBeUndefined();
    expect(api.removeEndpoint).not.toHaveBeenCalled();
    expect(deps.dropModels).not.toHaveBeenCalled();
    expect(api.close).toHaveBeenCalledTimes(1);
  });

  it("returns a problem instead of throwing and still closes the api", async () => {
    const { api, deps } = fixture();
    api.saveEndpoint.mockRejectedValueOnce(new Error("settings locked"));
    expect(await syncRunpodModel(deps)).toEqual({ problem: "settings locked" });
    expect(api.close).toHaveBeenCalledTimes(1);

    api.endpoints.mockRejectedValueOnce("read failed");
    expect(await syncRunpodModel(deps)).toEqual({ problem: "read failed" });
    expect(api.close).toHaveBeenCalledTimes(2);

    const openFailed = fixture();
    openFailed.deps.open.mockRejectedValueOnce(new Error("OpenCode missing"));
    expect(await syncRunpodModel(openFailed.deps)).toEqual({
      problem: "OpenCode missing",
    });
    expect(openFailed.api.close).not.toHaveBeenCalled();
  });

  it("closes the api when showing models fails", async () => {
    const { api, deps } = fixture();
    vi.mocked(deps.showNewModels).mockRejectedValueOnce(new Error("reload failed"));
    expect(await syncRunpodModel(deps)).toEqual({ problem: "reload failed" });
    expect(api.close).toHaveBeenCalledTimes(1);
  });

  it("runs overlapping calls one after another and lets the newest state win", async () => {
    const first = { ...info, url: "http://127.0.0.1:9001/v1" };
    const second = { ...info, url: "http://127.0.0.1:9002/v1", contextTokens: 20000 };
    const calls: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const endpoint = vi
      .fn<() => Promise<RunpodEndpointInfo | null>>()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);
    const open = vi.fn(async (): Promise<RunpodOpenCodeApi> => {
      calls.push("open");
      return {
        endpoints: vi.fn(async () => []),
        saveEndpoint: vi.fn(async (endpoint: OwnEndpoint) => {
          calls.push(`save:${endpoint.url}`);
          if (endpoint.url === first.url) {
            await gate;
          }
        }),
        removeEndpoint: vi.fn(async () => {}),
        close: vi.fn(async () => {
          calls.push("close");
        }),
      };
    });
    const deps: RunpodOpenCodeDeps = {
      endpoint,
      open,
      showNewModels: vi.fn(async () => {
        calls.push("show");
      }),
      dropModels: vi.fn(async () => {}),
    };

    const one = syncRunpodModel(deps);
    await vi.waitFor(() => expect(calls).toContain(`save:${first.url}`));
    const two = syncRunpodModel(deps);
    await Promise.resolve();
    expect(open).toHaveBeenCalledTimes(1);
    release();
    expect(await Promise.all([one, two])).toEqual([undefined, undefined]);
    expect(calls).toEqual([
      "open",
      `save:${first.url}`,
      "show",
      "close",
      "open",
      `save:${second.url}`,
      "show",
      "close",
    ]);
    expect(endpoint).toHaveBeenCalledTimes(2);
  });
});
