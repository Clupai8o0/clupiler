import type { BuiltInHarness, HarnessId } from "../../../features/sessions/model/session";
import { everyHarness, harnessTitle } from "../../../features/sessions/model/session";
import { isAddedHarness } from "../../../features/sessions/model/addedAgents";
import {
  resolveAddedAgent,
  resolveAntigravityBinary,
  resolveClaudeBinary,
  resolveCodexBinary,
  resolveCursorBinary,
  resolveDeepSeekBinary,
  resolveDevinBinary,
  resolveFxBinary,
  resolveGrokBinary,
  resolveHermesBinary,
  resolveOmpBinary,
  resolveOpenCodeBinary,
  resolvePiBinary,
} from "./child";
import { isLiveHarness } from "./registry";
import { IS_WIN } from "../../../platform/tauri/platform";
import {
  emitHarnessAvailability,
  harnessAvailabilityProbedAt,
  markHarnessAvailabilityProbed,
  setHarnessAvailability,
  type HarnessAvailability,
} from "./availabilityState";

export type { HarnessAvailability } from "./availabilityState";
export {
  getHarnessAvailabilitySnapshot,
  hasProbedHarnessAvailability,
  isHarnessAvailable,
  subscribeHarnessAvailability,
} from "./availabilityState";

/**
 * We only ever check whether the binary exists, never whether it is
 * authenticated, so the hint must not blame a login.
 */
export const CLI: Record<BuiltInHarness, {
  name: string;
  page: string;
  install?: string;
  windowsInstall?: string;
  signIn?: string;
}> = {
  claude: {
    name: "Claude Code CLI",
    page: "https://claude.com/product/claude-code",
    install: "curl -fsSL https://claude.ai/install.sh | bash",
  },
  codex: {
    name: "Codex CLI",
    page: "https://developers.openai.com/codex/cli",
    install: "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
  },
  cursor: {
    name: "Cursor CLI",
    page: "https://cursor.com/cli",
    install: "curl https://cursor.com/install -fsS | bash",
  },
  grok: {
    name: "Grok Build CLI",
    page: "https://docs.x.ai/build/overview",
    install: "curl -fsSL https://x.ai/cli/install.sh | bash",
  },
  opencode: { name: "OpenCode CLI", page: "https://opencode.ai", signIn: "opencode auth login" },
  pi: { name: "Pi CLI", page: "https://pi.dev/", install: "npm i -g @earendil-works/pi-coding-agent", signIn: "pi" },
  omp: { name: "omp CLI", page: "https://omp.sh", install: "curl -fsSL https://omp.sh/install | sh", signIn: "omp" },
  fx: { name: "fx CLI", page: "https://fx.sh", install: "curl -fsSL https://fx.sh/setup.sh | bash" },
  hermes: {
    name: "Hermes Agent CLI",
    page: "https://github.com/NousResearch/hermes-agent",
    install: "curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash",
    signIn: "hermes model",
  },
  antigravity: {
    name: "Antigravity (agy)",
    page: "https://antigravity.google/docs/cli-install",
    install: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    signIn: "agy",
  },
  devin: {
    name: "Devin CLI",
    page: "https://docs.devin.ai/cli",
    windowsInstall: "irm https://static.devin.ai/cli/setup.ps1 | iex",
    install: "curl -fsSL https://cli.devin.ai/install.sh | bash",
  },
  deepseek: {
    name: "DeepSeek Harness CLI (dsh)",
    page: "https://platform.deepseek.com",
    install: "npm i -g @deepseek-ai/dsh",
    signIn: "dsh",
  },
};

let inflight: Promise<void> | null = null;

/**
 * A probe stats ~100 paths across the resolvers. The model picker and the
 * providers pane both probe on open, so without a TTL every open pays for it
 * again to learn what it already knows. Installing a CLI mid-session is rare,
 * and `force` covers it.
 */
const PROBE_TTL_MS = 30_000;

export function harnessUnavailableHint(id: HarnessId): string {
  if (id === "antigravity") {
    return "Antigravity CLI (agy) not found. Install Antigravity, or set its path in Settings.";
  }
  if (isAddedHarness(id)) {
    return `${harnessTitle(id)} not found. Check its command in Settings → More agents.`;
  }
  const { name, install, windowsInstall } = CLI[id];
  const command = IS_WIN ? windowsInstall : install;
  const how = command ? ` (\`${command}\`)` : "";
  return `${name} not found${how}. Install it, or restart Clupiler if it is already installed.`;
}

export function probeHarnessAvailability(
  options?: { force?: boolean },
): Promise<void> {
  if (inflight) return inflight;
  const lastProbe = harnessAvailabilityProbedAt();
  if (!options?.force && lastProbe > 0 && Date.now() - lastProbe < PROBE_TTL_MS) {
    return Promise.resolve();
  }
  inflight = Promise.all(
    everyHarness().map(async (id) => {
      if (!isLiveHarness(id)) return [id, false] as const;
      if (isAddedHarness(id)) {
        try {
          await resolveAddedAgent(id);
          return [id, true] as const;
        } catch {
          return [id, false] as const;
        }
      }
      if (id === "cursor") {
        try {
          await resolveCursorBinary();
          return [id, true] as const;
        } catch {
          return [id, false] as const;
        }
      }
      if (id === "claude") {
        try {
          await resolveClaudeBinary();
          return [id, true] as const;
        } catch {
          return [id, false] as const;
        }
      }
      if (id === "codex") {
        try {
          await resolveCodexBinary();
          return [id, true] as const;
        } catch {
          return [id, false] as const;
        }
      }
      if (id === "opencode") {
        try {
          await resolveOpenCodeBinary();
          return [id, true] as const;
        } catch {
          return [id, false] as const;
        }
      }
      if (id === "pi") {
        try {
          await resolvePiBinary();
          return [id, true] as const;
        } catch {
          return [id, false] as const;
        }
      }
      if (id === "omp") {
        try {
          await resolveOmpBinary();
          return [id, true] as const;
        } catch {
          return [id, false] as const;
        }
      }
      if (id === "fx") {
        try {
          await resolveFxBinary();
          return [id, true] as const;
        } catch {
          return [id, false] as const;
        }
      }
      if (id === "grok") {
        try {
          await resolveGrokBinary();
          return [id, true] as const;
        } catch {
          return [id, false] as const;
        }
      }
      if (id === "hermes") {
        try {
          await resolveHermesBinary();
          return [id, true] as const;
        } catch {
          return [id, false] as const;
        }
      }
      if (id === "antigravity") {
        try {
          await resolveAntigravityBinary();
          return [id, true] as const;
        } catch {
          return [id, false] as const;
        }
      }
      if (id === "devin") {
        try {
          await resolveDevinBinary();
          return [id, true] as const;
        } catch {
          return [id, false] as const;
        }
      }
      if (id === "deepseek") {
        try {
          await resolveDeepSeekBinary();
          return [id, true] as const;
        } catch {
          return [id, false] as const;
        }
      }
      return [id, false] as const;
    }),
  )
    .then((entries) => {
      const next = {} as HarnessAvailability;
      for (const [id, ok] of entries) next[id] = ok;
      setHarnessAvailability(next);
      emitHarnessAvailability();
    })
    .finally(() => {
      markHarnessAvailabilityProbed();
      inflight = null;
    });
  return inflight;
}
