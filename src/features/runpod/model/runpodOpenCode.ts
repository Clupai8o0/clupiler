import {
  sameEndpoint,
  type OwnEndpoint,
} from "../../../integrations/harness/providers/opencode/opencodeEndpoints";
import { OpenCodeProviders } from "../../../integrations/harness/providers/opencode/opencodeProviders";
import {
  dropModels,
  showNewModels,
} from "../../providers/model/modelProviders";
import { runpodEndpoint } from "./runpodApi";

const ENDPOINT_ID = "runpod";
const LOCAL_PREFIX = "http://127.0.0.1:";

export type RunpodEndpointInfo = {
  url: string;
  key: string;
  model: string;
  contextTokens: number;
  mine: boolean;
};

export type RunpodOpenCodeApi = Pick<
  OpenCodeProviders,
  "endpoints" | "saveEndpoint" | "removeEndpoint" | "close"
>;

export type RunpodOpenCodeDeps = {
  endpoint: () => Promise<RunpodEndpointInfo | null>;
  open: () => Promise<RunpodOpenCodeApi>;
  showNewModels: () => Promise<void>;
  dropModels: (id: string) => Promise<void>;
};

export const appRunpodOpenCodeDeps: RunpodOpenCodeDeps = {
  endpoint: runpodEndpoint,
  open: () => OpenCodeProviders.open(),
  showNewModels,
  dropModels,
};

function wantedEndpoint(info: RunpodEndpointInfo): OwnEndpoint {
  return {
    id: ENDPOINT_ID,
    name: "Runpod",
    url: info.url,
    models: [info.model],
    limits: {
      [info.model]: {
        context: info.contextTokens,
        output: Math.min(32000, Math.floor(info.contextTokens / 4)),
      },
    },
  };
}

function problemText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

async function sync(
  deps: RunpodOpenCodeDeps,
): Promise<{ problem: string } | undefined> {
  try {
    const info = await deps.endpoint();
    const api = await deps.open();
    try {
      if (info && !info.mine) {
        return;
      }
      const current = await api.endpoints();
      const existing = current.find((endpoint) => endpoint.id === ENDPOINT_ID);
      if (info) {
        const wanted = wantedEndpoint(info);
        if (!existing || !sameEndpoint(wanted, existing)) {
          await api.saveEndpoint(wanted, info.key, existing);
          await deps.showNewModels();
        }
      } else if (existing?.url.startsWith(LOCAL_PREFIX)) {
        await api.removeEndpoint(ENDPOINT_ID);
        await deps.dropModels(ENDPOINT_ID);
      }
    } finally {
      await api.close();
    }
  } catch (cause) {
    return { problem: problemText(cause) };
  }
  return;
}

let queue: Promise<unknown> = Promise.resolve();

export function syncRunpodModel(
  deps: RunpodOpenCodeDeps,
): Promise<{ problem: string } | undefined> {
  const result = queue.then(() => sync(deps));
  queue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}
