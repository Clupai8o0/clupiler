import {
  execFile,
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { EventEmitter } from "node:events";
import { debuglog, promisify } from "node:util";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import type { ChildBackend } from "../src/integrations/harness/core/child";
import { devinAskEditsConfig } from "../src/integrations/harness/providers/devin/devinProtocol";
import {
  isRemoteProvider,
  type RemoteProvider,
} from "../src/features/connections/model/protocol";
import { agentEnvAllowed, isAddedHarness, type AddedAgent } from "../src/features/sessions/model/addedAgents";
import { agentLaunch, approvedAgent, providerLaunch, resolveProvider } from "./process";
import { accountEnv } from "./accounts";
import { openCodeAuthPath, openCodeSecrets, openCodeState } from "./opencode-store";
import { loginShellEnv } from "./login-shell";
import { isSecretName, logRedactor, REDACT_MIN_LENGTH, secretRedactor } from "./secrets";
import { transferClaudeSession } from "./account-transfer";
import { CONTROL_ENV } from "./control-grants";
import { HOST_DIR_NAME } from "./identity";

const exec = promisify(execFile);
const ALLOWED_EXEC_ARGS: readonly (readonly string[])[] = [
  ["--version"],
  ["--list-models"],
  ["models", "--verbose"],
  ["models", "--json"],
  ["models"],
  ["status", "--json"],
  ["agent", "list"],
];
// OpenCode 2.x runs as a background service; other providers' CLIs may give
// these subcommands unrelated meanings, so they stay OpenCode-only.
const OPENCODE_EXEC_ARGS: readonly (readonly string[])[] = [
  ["service", "status"],
  ["service", "start"],
  ["service", "get", "password"],
];
// Devin reads its login location from `auth status`.
const DEVIN_EXEC_ARGS: readonly (readonly string[])[] = [["auth", "status"]];

function execArgsAllowed(provider: RemoteProvider, args: string[]): boolean {
  const matches = (allowed: readonly string[]) =>
    allowed.length === args.length &&
    allowed.every((arg, index) => arg === args[index]);
  return (
    ALLOWED_EXEC_ARGS.some(matches) ||
    (provider === "opencode" && OPENCODE_EXEC_ARGS.some(matches)) ||
    (provider === "devin" && DEVIN_EXEC_ARGS.some(matches)) ||
    (provider === "grok" &&
      args.length === 4 &&
      args[0] === "--no-auto-update" &&
      args[1] === "sessions" &&
      args[2] === "delete" &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(args[3]))
  );
}

/** The user config file Devin itself reads. */
function devinUserConfigPath(): string {
  if (process.platform === "win32")
    return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "devin", "config.json");
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "devin", "config.json");
}

/**
 * Supervised `devin acp` runs with a copy of the user's config plus an ask
 * rule for every write (see devin_config.rs). Named by content so a running
 * child's file is never rewritten.
 */
async function devinAskEditsArgs(): Promise<string[]> {
  let user: string | null = null;
  try {
    user = await readFile(devinUserConfigPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const config = devinAskEditsConfig(user);
  const dir = join(homedir(), HOST_DIR_NAME, "devin");
  const hash = createHash("sha256").update(config).digest("hex").slice(0, 16);
  const file = join(dir, `supervised-${hash}.json`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(file, config, { mode: 0o600, flag: "wx" }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  return ["--config", file];
}

function loopbackUrl(value: unknown): URL {
  const url = new URL(String(value));
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost"].includes(url.hostname) ||
    url.username ||
    url.password
  ) {
    throw new Error("OpenCode HTTP is limited to localhost");
  }
  return url;
}

type Redactor = (text: string) => string;
type OpenCodeLaunch = {
  redact: (text: string, frame?: boolean) => string;
  env: NodeJS.ProcessEnv;
  values: string[];
  stored: Set<string>;
};

const HIDDEN_DETAILS = "OpenCode reported an error. Its details are hidden, because the stored keys could not be checked.";
const routing = /^(type|subtype|role|status|id|uuid|providerID|modelID|model|method|event|kind|sessionID|session_id|sessionId|messageID|partID|tool_use_id|parent_tool_use_id|ref|_tag)$/;

function errorType(fields: Record<string, unknown>): boolean {
  return fields.type === "error" || fields.type === "retry";
}

function carriesError(value: unknown): boolean {
  const pending = [value];
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== "object") {
      continue;
    }
    const fields = item as Record<string, unknown>;
    const error = fields.error;
    if (errorType(fields) || typeof error === "string" ||
      (error !== null && typeof error === "object" && !Array.isArray(error))) {
      return true;
    }
    for (const child of Object.values(fields)) {
      if (child && typeof child === "object") {
        pending.push(child);
      }
    }
  }
  return false;
}

function parseFrame(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function maskFrame(
  text: string,
  parsed: unknown,
  mask: Redactor,
  hide: "nothing" | "errors" | "all" | "stdio",
): string {
  if (parsed === undefined) {
    return hide === "errors" || hide === "all" ? HIDDEN_DETAILS : mask(text);
  }
  let changed = false;
  const walk = (value: unknown, hidden: boolean): unknown => {
    if (typeof value === "string") {
      const masked = hidden ? HIDDEN_DETAILS : mask(value);
      changed ||= masked !== value;
      return masked;
    }
    if (value && typeof value === "object") {
      const fields = value as Record<string, unknown>;
      const inside = hidden || (hide === "errors" && errorType(fields));
      for (const [name, item] of Object.entries(fields)) {
        if (typeof item === "string" && (routing.test(name) || (hide === "stdio" && name === "jsonrpc"))) {
          continue;
        }
        const keep = typeof item === "string" && (name === "name" || name === "code");
        fields[name] = walk(item, !keep && (inside || (hide === "errors" && name === "error")));
      }
    }
    return value;
  };
  try {
    const masked = walk(parsed, hide === "all");
    return changed ? JSON.stringify(masked) : text;
  } catch (error) {
    if (error instanceof RangeError) {
      return HIDDEN_DETAILS;
    }
    throw error;
  }
}

function openCodeMask(values: string[], stored: Set<string>): Redactor {
  // Classify by the original key length, even inside an escaped responseBody.
  const variants = new Map<string, boolean>();
  for (const value of values) {
    for (const part of [value, JSON.stringify(value).slice(1, -1), ...value.split(/\r?\n/)]) {
      if (part.length >= REDACT_MIN_LENGTH) {
        variants.set(part, false);
      }
    }
  }
  for (const key of stored) {
    const length = [...key].length;
    if (length < 3) {
      continue;
    }
    for (const value of [key, JSON.stringify(key).slice(1, -1)]) {
      variants.set(value, length < REDACT_MIN_LENGTH && variants.get(value) !== false);
    }
  }
  const needles = [...variants].sort(([a], [b]) => b.length - a.length);
  return (text) => {
    // Check boundaries before replacing anything, including in embedded JSON.
    const matches: [number, number][] = [];
    for (const [key, short] of needles) {
      let start = text.indexOf(key);
      while (start >= 0) {
        const end = start + key.length;
        if (short && (
          /[\p{L}\p{N}_]$/u.test(text.slice(Math.max(0, start - 2), start)) ||
          /^[\p{L}\p{N}_]/u.test(text.slice(end, end + 2))
        )) {
          start = text.indexOf(key, start + 1);
        } else {
          matches.push([start, end]);
          start = text.indexOf(key, end);
        }
      }
    }
    if (!matches.length) {
      return text;
    }
    let masked = "";
    let from = 0;
    for (const [start, end] of matches.sort(([a], [b]) => a - b)) {
      if (start >= from) {
        masked += text.slice(from, start) + "[redacted]";
      }
      from = Math.max(from, end);
    }
    return masked + text.slice(from);
  };
}

function launchRedactor(values: string[], stored: Set<string>): OpenCodeLaunch["redact"] {
  let count = stored.size;
  let mask = openCodeMask(values, stored);
  return (line, frame = false) => {
    if (!stored.size && !values.length) {
      return line;
    }
    // This exact startup line is how the harness discovers the listening port.
    if (/^opencode server listening on http:\/\/(127\.0\.0\.1|localhost):\d{1,5}\/?$/i.test(line.trim())) {
      return line;
    }
    if (stored.size !== count) {
      count = stored.size;
      mask = openCodeMask(values, stored);
    }
    const plain = mask(line);
    if (!/^\s*[\[{]/.test(line) || !/[\]}]\s*$/.test(line) || (plain === line && !line.includes("\\"))) {
      return plain;
    }
    if (!frame) {
      return maskFrame(line, parseFrame(line), mask, "stdio");
    }
    // Mask launch credentials without parsing ordinary frames. Only decode
    // escaped string tokens, leaving field names and routing values alone.
    let keepAt = -1;
    try {
      return line.replace(/"([^"\\]*(?:\\.[^"\\]*)*)"(\s*:\s*)?|[^"]+/g, (token, raw, colon, start) => {
        if (raw === undefined) {
          return /^(?:[\s[\]{},:0-9.+Ee-]|true|false|null)+$/.test(token) ? token : mask(token);
        }
        if (start === keepAt) {
          return token;
        }
        const value = raw.includes("\\") ? JSON.parse('"' + raw + '"') : raw;
        if (colon) {
          let before = start - 1;
          while (before >= 0 && /\s/.test(line[before])) {
            before--;
          }
          if (line[before] !== "{" && line[before] !== ",") {
            return mask(token);
          }
          if (routing.test(value) || value === "jsonrpc") {
            keepAt = start + token.length;
          }
          return token;
        }
        const masked = mask(value);
        return masked === value ? token : JSON.stringify(masked);
      });
    } catch {
      return plain;
    }
  };
}

/** Keys the app hands over at start; each reaches only its own agent. */
export type ProviderKeys = { openrouter?: string; deepseek?: string };

export function parseProviderKeys(text: string): ProviderKeys {
  const raw = JSON.parse(text) as Record<string, unknown>;
  const key = (name: string) => {
    const value = raw[name];
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  };
  return { openrouter: key("openrouter"), deepseek: key("deepseek") };
}

const SAFE_ENV = [
  "HOME", "USER", "LOGNAME", "SHELL", "PATH", "LANG", "LANGUAGE", "TZ", "TMPDIR", "TERM",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  // By name: a key can be called LC_SOMETHING too.
  "LC_ALL", "LC_COLLATE", "LC_CTYPE", "LC_MESSAGES", "LC_MONETARY", "LC_NUMERIC", "LC_TIME",
];
const WINDOWS_ENV = [
  "SystemRoot", "SystemDrive", "windir", "PATHEXT", "APPDATA", "LOCALAPPDATA", "ProgramData",
  "ProgramFiles", "ProgramFiles(x86)", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "TEMP", "TMP", "ComSpec", "USERNAME",
];

export function addedAgentEnvironment(agent: AddedAgent, source: NodeJS.ProcessEnv, platform: NodeJS.Platform): NodeJS.ProcessEnv {
  const windows = platform === "win32";
  const key = (name: string) => windows ? name.toUpperCase() : name;
  const allowed = (name: string) => agentEnvAllowed(name) && name.toUpperCase() !== "SSH_AUTH_SOCK";
  const names = new Set([...SAFE_ENV, ...(windows ? WINDOWS_ENV : []), ...agent.env.filter(allowed)].map(key));
  const env = new Map<string, [string, string]>();
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && names.has(key(name))) {
      env.set(key(name), [name, value]);
    }
  }
  for (const [name, value] of Object.entries(agent.vars ?? {})) {
    if (allowed(name)) {
      env.set(key(name), [name, value]);
    }
  }
  return Object.fromEntries(env.values());
}

function proxySecrets(value: string): string[] {
  // Network tools can report a credential separately from the proxy URL.
  try {
    const source = value.startsWith("//") ? "http:" + value : value.includes("://") ? value : "http://" + value;
    const url = new URL(source);
    if (!url.username && !url.password && !url.search && !url.hash && (!url.pathname || url.pathname === "/")) {
      return [];
    }
    const values = [value, url.username, url.password];
    // URL can normalize just part of an already escaped credential.
    const raw = /^[^:]+:\/\/([^/?#]*)@/.exec(source)?.[1];
    if (raw) {
      const colon = raw.indexOf(":");
      values.push(...(colon < 0 ? [raw] : [raw.slice(0, colon), raw.slice(colon + 1)]));
    }
    for (const field of [url.username, url.password]) {
      try {
        values.push(decodeURIComponent(field));
      } catch {
        // The encoded form is still masked for an invalid percent escape.
      }
    }
    return values;
  } catch {
    return [value];
  }
}

const SECRET_NAME = /(?:^|[_-])(?:key|pass(?:phrase|wd)?|credentials?)$|(?:apikey|token|secret|password)$/i;

function agentRedactors(agent: AddedAgent, env: NodeJS.ProcessEnv) {
  const key = (name: string) => process.platform === "win32" ? name.toUpperCase() : name;
  const plain = new Set([...SAFE_ENV, ...(process.platform === "win32" ? WINDOWS_ENV : [])].map(key));
  const fixed = new Set(Object.keys(agent.vars ?? {}).map(key));
  const proxy = /^(HTTP|HTTPS|ALL)_PROXY$/i;
  const values: string[] = [];
  const sensitive: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!value) {
      continue;
    }
    const field = key(name);
    if (proxy.test(name)) {
      sensitive.push(...proxySecrets(value));
    } else if (!plain.has(field)) {
      // Folders and languages stay readable: they are what makes an error useful.
      values.push(value);
      if (!fixed.has(field) || SECRET_NAME.test(name)) {
        sensitive.push(value);
      }
    }
  }
  // Someone may put a key in the command itself, as "--api-key x" or "--api-key=x".
  agent.args.forEach((arg, at) => {
    const [, flag, given] = /^--?([\w-]+)(?:=(.*))?$/s.exec(arg) ?? [];
    const value = given ?? agent.args[at + 1];
    if (flag && value && SECRET_NAME.test(flag) && !(given === undefined && value.startsWith("-"))) {
      sensitive.push(value);
    }
  });
  const diagnostics = secretRedactor([...values, ...sensitive]);
  const protocol = secretRedactor(sensitive);
  const stdout = (line: string) => {
    // An error inside a tool result is data. Preserve sibling paths and model ids.
    const frame = /^\s*\{/.test(line) ? parseFrame(line) : undefined;
    return frame && typeof frame === "object" && "jsonrpc" in frame && frame.jsonrpc === "2.0" && !("error" in frame)
      ? protocol(line)
      : diagnostics(line);
  };
  // A log line in JSON has no routing fields to keep.
  return { stdout, stderr: logRedactor([...values, ...sensitive]) };
}

/** Native process implementation for the headless execution proof. */
export class HostChildBackend implements ChildBackend {
  private events = new EventEmitter();
  private children = new Map<string, ChildProcessWithoutNullStreams>();
  private starting = new Map<string, symbol>();
  private openCodeRedactors = new Map<string, OpenCodeLaunch>();
  private serviceSecrets = new Map<string, Set<string>>();
  private streams = new Map<string, AbortController>();
  private closing = false;

  constructor(
    private readonly binaries: Partial<Record<RemoteProvider, string>> = {},
    private readonly directory = join(homedir(), HOST_DIR_NAME),
    private readonly sessionEnv: (id: string) => NodeJS.ProcessEnv = () => ({}),
    private readonly keys: ProviderKeys = {},
    private readonly secretEnv?: () => Promise<{
      env: Record<string, string>;
      errors: Record<string, string>;
    }>,
  ) {
    this.events.setMaxListeners(0);
  }

  private providerEnv(provider: unknown): NodeJS.ProcessEnv {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => {
      const name = key.toUpperCase();
      return name !== "OPENROUTER_API_KEY" && name !== "DEEPSEEK_API_KEY" && name !== "OP_SERVICE_ACCOUNT_TOKEN" &&
        name !== "MONOCODE_OP_TOKEN_FILE" && name !== "MONOCODE_OP_BIN" &&
        !CONTROL_ENV.some((control) => control === name);
    }));
    if (provider === "opencode" && this.keys.openrouter) {
      env.OPENROUTER_API_KEY = this.keys.openrouter;
    }
    if (provider === "deepseek" && this.keys.deepseek) {
      env.DEEPSEEK_API_KEY = this.keys.deepseek;
    }
    return env;
  }

  async resolve(provider: RemoteProvider): Promise<string> {
    if (!isAddedHarness(provider) && this.binaries[provider]) {
      return this.binaries[provider]!;
    }
    return resolveProvider(provider);
  }

  async listen<T>(
    event: string,
    handler: (event: { payload: T }) => void,
  ): Promise<() => void> {
    this.events.on(event, handler);
    return () => {
      this.events.off(event, handler);
    };
  }

  private emit(event: string, payload: unknown): void {
    this.events.emit(event, { payload });
  }

  private rememberFileSecrets(env: NodeJS.ProcessEnv, keys: string[]): void {
    const path = openCodeAuthPath(env);
    for (const launch of this.openCodeRedactors.values()) {
      if (openCodeAuthPath(launch.env) === path) {
        for (const key of keys) {
          launch.stored.add(key);
        }
      }
    }
  }

  private async redactOpenCode(
    text: string,
    status: number,
    url: URL,
    headers: Record<string, string> | undefined,
    launch: OpenCodeLaunch | undefined,
  ): Promise<string> {
    if (status < 400 && !text.includes('"error"') && !text.includes('"retry"')) {
      return launch?.redact(text, true) ?? text;
    }
    const parsed = parseFrame(text);
    if (status < 400 && parsed !== undefined && !carriesError(parsed)) {
      return launch?.redact(text, true) ?? text;
    }
    const stored = launch?.stored ?? this.serviceSecrets.get(url.origin) ?? new Set<string>();
    if (!launch) {
      if (this.keys.openrouter) {
        stored.add(this.keys.openrouter);
      }
      this.serviceSecrets.set(url.origin, stored);
    }
    const env = launch?.env ?? process.env;
    const fresh = await openCodeSecrets(env, url, headers, (keys) => {
      if (!url.pathname.startsWith("/api/")) {
        this.rememberFileSecrets(env, keys);
      }
      for (const key of keys) {
        stored.add(key);
      }
    });
    const hide = fresh ? "nothing" : status >= 400 ? "all" : "errors";
    return maskFrame(text, parsed, openCodeMask(launch?.values ?? [], stored), hide);
  }

  async invoke<T>(
    command: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    const id = String(args.sessionId ?? "");
    if (command === "harness_resolve_agent") {
      return { path: await this.resolve(approvedAgent(args.agent).id) } as T;
    }
    if (command.startsWith("harness_resolve_")) {
      const provider = command.slice("harness_resolve_".length);
      if (!isRemoteProvider(provider) || isAddedHarness(provider)) {
        throw new Error(`Unsupported provider: ${provider}`);
      }
      const path = await this.resolve(provider);
      return {
        path,
        ...(provider === "antigravity"
          ? { args: basename(path) === "agy" ? ["acp"] : process.platform === "linux" ? ["--uid="] : [] }
          : {}),
      } as T;
    }
    switch (command) {
      case "opencode_state": {
        const env = this.providerEnv("opencode");
        return (await openCodeState(env, (keys) => this.rememberFileSecrets(env, keys))) as T;
      }
      case "provider_session_transfer": {
        if (args.provider !== "claude") {
          throw new Error("Host transcript transfer is only supported for Claude");
        }
        await transferClaudeSession(this.directory, args);
        return undefined as T;
      }
      case "harness_exec": {
        const provider = args.binaryProvider;
        if (!isRemoteProvider(provider) || isAddedHarness(provider)) {
          throw new Error("Unsupported headless catalog command");
        }
        const commandPath = await this.resolve(provider);
        if (
          args.command !== commandPath ||
          !Array.isArray(args.args) ||
          !args.args.every((arg) => typeof arg === "string") ||
          !execArgsAllowed(provider, args.args as string[])
        )
          throw new Error("Unsupported headless catalog command");
        const launch = await providerLaunch(commandPath, args.args as string[]);
        const { stdout } = await exec(launch.command, launch.args, {
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
          timeout: 10_000,
          maxBuffer: 8 * 1024 * 1024,
          windowsHide: true,
          env: this.providerEnv(provider),
        });
        return stdout as T;
      }
      case "harness_free_port": {
        const server = createServer();
        try {
          return await new Promise<T>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
              const address = server.address();
              if (!address || typeof address === "string")
                reject(new Error("Could not reserve a local port"));
              else resolve(address.port as T);
            });
          });
        } finally {
          server.close();
        }
      }
      case "harness_http": {
        const url = loopbackUrl(args.url);
        const launch = this.openCodeRedactors.get(url.port);
        const headers = args.headers as Record<string, string> | undefined;
        const response = await fetch(url, {
          method: String(args.method),
          headers,
          body: args.body as string | undefined,
          redirect: "error",
          signal: AbortSignal.timeout(
            typeof args.timeoutMs === "number"
              ? Math.max(1, args.timeoutMs)
              : 30_000,
          ),
        });
        const body = await this.redactOpenCode(await response.text(), response.status, url, headers, launch);
        return { status: response.status, body } as T;
      }
      case "harness_sse_open": {
        const url = loopbackUrl(args.url);
        this.stopStream(id);
        const controller = new AbortController();
        this.streams.set(id, controller);
        void this.readStream(
          id,
          url,
          args.headers as Record<string, string> | undefined,
          controller,
        );
        return undefined as T;
      }
      case "harness_sse_close":
        this.stopStream(id);
        return undefined as T;
      case "harness_read_text_file": {
        const path = String(args.path ?? "");
        const info = await stat(path);
        if (!info.isFile() || info.size > 8 * 1024 * 1024)
          throw new Error("File is not a readable text file of at most 8 MiB");
        const bytes = await readFile(path);
        if (bytes.includes(0))
          throw new Error("Binary file is not readable as text");
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes) as T;
      }
      case "harness_spawn_agent":
        return (await this.start(id, args, approvedAgent(args.agent))) as T;
      case "harness_spawn":
        if (isAddedHarness(args.binaryProvider) || args.agent !== undefined) {
          throw new Error("Choose the agent in Settings → More agents.");
        }
        return (await this.start(id, args)) as T;
      case "harness_write": {
        const child = this.children.get(id);
        if (!child || child.stdin.destroyed)
          throw new Error("Provider process is not running");
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Provider stdin write timed out")),
            15_000,
          );
          child.stdin.write(`${String(args.line)}\n`, (error) => {
            clearTimeout(timer);
            if (error) reject(error);
            else resolve();
          });
        });
        return undefined as T;
      }
      case "harness_kill":
        await this.kill(id);
        return undefined as T;
      case "harness_kill_all":
        await this.close();
        return undefined as T;
      default:
        throw new Error(`Unsupported headless process operation: ${command}`);
    }
  }

  private stopStream(id: string): void {
    this.streams.get(id)?.abort();
    this.streams.delete(id);
  }

  private async readStream(
    id: string,
    url: URL,
    headers: Record<string, string> | undefined,
    controller: AbortController,
  ): Promise<void> {
    let error: string | undefined;
    const launch = this.openCodeRedactors.get(url.port);
    try {
      const response = await fetch(url, {
        headers: { Accept: "text/event-stream", ...headers },
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok || !response.body)
        throw new Error(
          `OpenCode event stream returned HTTP ${response.status}`,
        );
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let data: string[] = [];
      let dataLength = 0;
      while (!controller.signal.aborted) {
        const next = await reader.read();
        if (next.done) break;
        buffer += decoder.decode(next.value, { stream: true });
        if (buffer.length > 8 * 1024 * 1024)
          throw new Error("OpenCode event stream frame is too large");
        let index: number;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index).replace(/\r$/, "");
          buffer = buffer.slice(index + 1);
          if (!line) {
            if (data.length) {
              const frame = await this.redactOpenCode(data.join("\n"), 200, url, headers, launch);
              if (controller.signal.aborted) {
                return;
              }
              this.emit("harness-sse", {
                sessionId: id,
                data: frame,
              });
            }
            data = [];
            dataLength = 0;
          } else if (line.startsWith("data:")) {
            const piece = line.slice(5).replace(/^ /, "");
            dataLength += piece.length;
            if (dataLength > 8 * 1024 * 1024)
              throw new Error("OpenCode event stream frame is too large");
            data.push(piece);
          }
        }
      }
    } catch (reason) {
      if (!controller.signal.aborted)
        error = reason instanceof Error ? reason.message : String(reason);
    } finally {
      if (this.streams.get(id) === controller) {
        this.streams.delete(id);
        this.emit("harness-sse-end", { sessionId: id, error });
      }
    }
  }

  private async start(
    id: string,
    args: Record<string, unknown>,
    agent?: AddedAgent,
  ): Promise<number> {
    if (this.closing) throw new Error("Host is stopping");
    const stopped = this.kill(id);
    const generation = Symbol();
    this.starting.set(id, generation);
    const ensureCurrent = () => {
      if (this.closing) throw new Error("Host is stopping");
      if (this.starting.get(id) !== generation) throw new Error("Provider launch cancelled");
    };
    try {
      await stopped;
      ensureCurrent();
      if (agent) {
        // Node would print the whole environment, keys included, for the agent and for the shell asked below.
        if (debuglog("child_process").enabled) {
          throw new Error("This agent can't start while NODE_DEBUG is on for child_process. Turn it off and try again.");
        }
        const path = await this.resolve(agent.id);
        const launch = await agentLaunch(path, agent.args);
        const missing = agent.env.filter((name) => !process.env[name] && !Object.hasOwn(agent.vars ?? {}, name));
        const shell = await loginShellEnv(missing);
        ensureCurrent();
        // An edit or removal may have arrived during the file checks.
        if (approvedAgent(agent.id) !== agent) {
          throw new Error("This agent changed. Try again.");
        }
        const env = addedAgentEnvironment(agent, { ...process.env, ...shell }, process.platform);
        const { stdout, stderr } = agentRedactors(agent, env);
        // Node otherwise copies this from its own environment even with an explicit env.
        if (!Object.hasOwn(env, "NODE_V8_COVERAGE")) {
          env.NODE_V8_COVERAGE = undefined;
        }
        return await this.spawnChild(id, String(args.cwd), launch, env, stdout, undefined, stderr);
      }
      return await this.launch(id, args, ensureCurrent);
    } finally {
      if (this.starting.get(id) === generation) this.starting.delete(id);
    }
  }

  private async launch(
    id: string,
    args: Record<string, unknown>,
    ensureCurrent: () => void,
  ): Promise<number> {
    const account = args.account as { provider: string; id?: string } | undefined;
    if (account && args.binaryProvider && account.provider !== args.binaryProvider) {
      throw new Error("Account provider does not match the session provider");
    }
    const env = account ? accountEnv(this.directory, account.provider, account.id) : {};
    let commandArgs = args.args as string[];
    if (args.devinAskEdits) {
      if (
        args.binaryProvider !== "devin" ||
        commandArgs.length !== 1 ||
        commandArgs[0] !== "acp"
      )
        throw new Error("Edit approvals are only supported for `devin acp`");
      // `--config` is a global option, so it precedes the subcommand.
      commandArgs = [...(await devinAskEditsArgs()), ...commandArgs];
    }
    const launch = await providerLaunch(String(args.command), commandArgs);
    ensureCurrent();
    const resolved = await this.secretEnv?.();
    ensureCurrent();
    const secrets = resolved?.env ?? {};
    const childEnv: NodeJS.ProcessEnv = { ...this.providerEnv(args.binaryProvider), MONOCODE_HOST: "1" };
    // A configured name whose lookup failed must not fall back to a value the
    // engine itself inherited.
    for (const name of Object.keys(resolved?.errors ?? {})) {
      for (const key of Object.keys(childEnv)) {
        if (key.toUpperCase() === name) delete childEnv[key];
      }
    }
    for (const [name, value] of Object.entries(secrets)) {
      if (isSecretName(name)) childEnv[name] = value;
    }
    // Antigravity keys each child generation separately, but grants belong to the session.
    const sessionId = args.binaryProvider === "antigravity" ? id.replace(/#\d+$/, "") : id;
    Object.assign(childEnv, env, this.sessionEnv(sessionId));
    for (const key of Object.keys(childEnv)) {
      if (key.toUpperCase() === "MONOCODE_EFFORT_AUTO") {
        delete childEnv[key];
      }
    }
    if (args.effortAuto === true) {
      childEnv.MONOCODE_EFFORT_AUTO = "1";
    }
    const isOpenCode = args.binaryProvider === "opencode";
    const stored = new Set(isOpenCode
      ? await openCodeSecrets(childEnv, undefined, undefined, (keys) => this.rememberFileSecrets(childEnv, keys))
      : []);
    ensureCurrent();
    if (isOpenCode && childEnv.OPENROUTER_API_KEY) {
      stored.add(childEnv.OPENROUTER_API_KEY);
    }
    const values = Object.values(secrets);
    if (args.binaryProvider === "deepseek" && childEnv.DEEPSEEK_API_KEY) {
      values.push(childEnv.DEEPSEEK_API_KEY);
    }
    const redact = isOpenCode ? launchRedactor(values, stored) : secretRedactor(values);
    const port = isOpenCode && commandArgs[0] === "serve"
      ? commandArgs.find((arg) => arg.startsWith("--port="))?.slice(7)
      : undefined;
    return this.spawnChild(id, String(args.cwd), launch, childEnv, redact, port ? { port, values, stored } : undefined);
  }

  private async spawnChild(
    id: string,
    cwd: string,
    launch: { command: string; args: string[] },
    childEnv: NodeJS.ProcessEnv,
    redact: OpenCodeLaunch["redact"],
    openCode?: { port: string; values: string[]; stored: Set<string> },
    redactStderr = redact,
  ): Promise<number> {
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("./provider-guard.mjs", import.meta.url)),
        launch.command,
        ...launch.args,
      ],
      {
        cwd,
        stdio: ["pipe", "pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
        env: childEnv,
      },
    );
    this.children.set(id, child);
    child.stdin.on("error", () => {
      /* write callbacks report failures */
    });
    // OpenCode v1 sends replies over its own local server, not the stdio pipes.
    if (openCode) {
      this.openCodeRedactors.set(openCode.port, {
        redact,
        env: { HOME: childEnv.HOME, XDG_DATA_HOME: childEnv.XDG_DATA_HOME },
        values: openCode.values,
        stored: openCode.stored,
      });
    }
    this.lines(child, id, "stdout", redact);
    this.lines(child, id, "stderr", redactStderr);
    child.on("close", (code) => {
      if (openCode && this.openCodeRedactors.get(openCode.port)?.redact === redact) {
        this.openCodeRedactors.delete(openCode.port);
      }
      if (this.children.get(id) === child) this.children.delete(id);
      this.emit("harness-exit", { sessionId: id, code, pid: child.pid });
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    return child.pid!;
  }

  private lines(
    child: ChildProcessWithoutNullStreams,
    id: string,
    stream: "stdout" | "stderr",
    redact: (line: string) => string,
  ): void {
    let buffer = "";
    child[stream].setEncoding("utf8");
    child[stream].on("data", (data: string) => {
      buffer += data;
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        if (line.length > 8 * 1024 * 1024) {
          void this.kill(id);
          return;
        }
        this.emit(`harness-${stream}`, { sessionId: id, line: redact(line) });
      }
      if (buffer.length > 8 * 1024 * 1024) {
        buffer = "";
        void this.kill(id);
      }
    });
    child[stream].on("end", () => {
      if (buffer)
        this.emit(`harness-${stream}`, { sessionId: id, line: redact(buffer) });
    });
  }

  private signal(
    child: ChildProcessWithoutNullStreams,
    signal: NodeJS.Signals,
  ): void {
    try {
      if (process.platform === "win32") child.kill(signal);
      else if (child.pid) process.kill(-child.pid, signal);
    } catch {
      /* already exited */
    }
  }

  async kill(id: string): Promise<void> {
    this.starting.delete(id);
    const child = this.children.get(id);
    if (!child) return;
    this.children.delete(id);
    if (process.platform === "win32") {
      // Kill descendants while the leader still exists. Closing stdin first
      // can let the leader exit, making its remaining children untraceable.
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          await exec(
            join(
              process.env.SystemRoot ?? "C:\\Windows",
              "System32",
              "taskkill.exe",
            ),
            ["/PID", String(child.pid), "/T", "/F"],
            { windowsHide: true, timeout: 10_000 },
          );
        } catch {
          child.kill();
        }
      }
      child.stdin.destroy();
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1_000);
        child.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      return;
    }
    child.stdin.destroy();
    this.signal(child, "SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.signal(child, "SIGKILL");
        resolve();
        // The guard needs a full second to escalate against the provider's
        // separate process group before we may kill the guard itself.
      }, 3_000);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const id of this.streams.keys()) this.stopStream(id);
    await Promise.all([...this.children.keys()].map((id) => this.kill(id)));
  }
}
