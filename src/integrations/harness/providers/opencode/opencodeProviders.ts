import { homeDir } from "../../../../platform/tauri/fs";
import {
  execChild,
  freeHarnessPort,
  harnessHttp,
  harnessHttpPick,
  killChild,
  readOpenCodeConfig,
  resolveOpenCodeBinary,
  spawnChild,
  unwatchChild,
  watchChild,
  writeOpenCodeConfig,
  type OpenCodeConfigFiles,
} from "../../core/child";
import {
  holdsEntry,
  readEndpoints,
  removeEndpointEdit,
  sameEndpoint,
  saveEndpointEdit,
  type ConfigEdit,
  type OwnEndpoint,
} from "./opencodeEndpoints";
import {
  OPENCODE_REQUEST_TIMEOUT_MS,
  asRecord,
  assertSupportedOpenCodeVersion,
  parseOpenCodeVersion,
  parseServerUrlFromOutput,
  stringField,
  type OpenCodeApiGeneration,
} from "./opencodeProtocol";
import { resolveOpenCodeV2Service } from "./opencodeService";

/** Every model provider OpenCode knows, and connecting to one, through
 * OpenCode's own local API. Keys go straight to OpenCode's store: nothing here
 * keeps, logs or returns one. */

const CHILD_ID = "monocode-opencode-providers";
const PAGE_CLOSED = "The Providers page was closed.";
const SERVER_START_TIMEOUT_MS = 30_000;
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
const SETTLE_TIMEOUT_MS = 6_000;

export type SignInField = {
  key: string;
  label: string;
  hint?: string;
  placeholder?: string;
  required: boolean;
  initial?: string;
  options?: { value: string; label: string; hint?: string }[];
  /** Ask only while every one of these holds. */
  when: { key: string; is: boolean; value: string }[];
};

export type SignInMethod = {
  id: string;
  /** `tool`: signed in through another program on this computer (AWS, gcloud). */
  kind: "key" | "browser" | "tool";
  label: string;
  fields: SignInField[];
};

export type ModelProvider = {
  id: string;
  name: string;
  connected: boolean;
  how?: "key" | "account" | "tool" | "environment" | "settings" | "built-in";
  /** The environment variable, when that is how it is connected. */
  variable?: string;
  needsSignIn: boolean;
  canDisconnect: boolean;
  methods: SignInMethod[];
};

export type SignInAttempt = {
  url: string;
  instructions: string;
  needsCode: boolean;
  /** Resolves once the provider is connected. */
  finish: (code?: string) => Promise<void>;
  cancel: () => Promise<void>;
};

export type Answers = Record<string, string>;

const KEY_METHOD: SignInMethod = { id: "key", kind: "key", label: "API key", fields: [] };

/** OpenCode 1 can't take a key for these: they use Google Cloud's own sign-in. */
const V1_NO_KEY = new Set(["google-vertex", "google-vertex-anthropic"]);

function parseField(value: unknown): SignInField[] {
  const field = asRecord(value);
  const key = stringField(field, "key");
  if (!field || !key || field.hidden === true) {
    return [];
  }
  const rules = Array.isArray(field.when) ? field.when : field.when ? [field.when] : [];
  const options = Array.isArray(field.options)
    ? field.options.flatMap((option) => {
        const rec = asRecord(option);
        const optionValue = stringField(rec, "value");
        return optionValue
          ? [{
              value: optionValue,
              label: stringField(rec, "label") ?? optionValue,
              hint: stringField(rec, "hint") ?? stringField(rec, "description"),
            }]
          : [];
      })
    : [];
  const label = stringField(field, "message") ?? stringField(field, "title") ?? key;
  return [{
    key,
    label,
    hint: stringField(field, "description"),
    placeholder: stringField(field, "placeholder"),
    // Version 1 has no required flag, but says "(optional)" in the question.
    required:
      typeof field.required === "boolean" ? field.required : !/\(optional\)/i.test(label),
    initial: stringField(field, "default"),
    options: options.length > 0 ? options : undefined,
    when: rules.flatMap((rule) => {
      const rec = asRecord(rule);
      const other = stringField(rec, "key");
      return other
        ? [{ key: other, is: rec?.op !== "neq", value: String(rec?.value ?? "") }]
        : [];
    }),
  }];
}

function parseFields(value: unknown): SignInField[] {
  return Array.isArray(value) ? value.flatMap(parseField) : [];
}

/** The questions to ask, given what is answered so far. */
export function fieldsToAsk(method: SignInMethod, answers: Answers): SignInField[] {
  return method.fields.filter((field) =>
    field.when.every((rule) => ((answers[rule.key] ?? "") === rule.value) === rule.is),
  );
}

/** Only the answers to questions that were asked. */
function askedAnswers(method: SignInMethod, answers: Answers): Answers {
  return Object.fromEntries(
    fieldsToAsk(method, answers).flatMap((field) => {
      const answer = answers[field.key]?.trim();
      return answer ? [[field.key, answer]] : [];
    }),
  );
}

/** `/provider` and `/provider/auth` on OpenCode 1. */
export function parseV1Providers(rawProviders: unknown, rawMethods: unknown): ModelProvider[] {
  const reply = asRecord(rawProviders);
  const connected = new Set(Array.isArray(reply?.connected) ? reply.connected : []);
  const methods = asRecord(rawMethods) ?? {};
  return (Array.isArray(reply?.all) ? reply.all : []).flatMap((value) => {
    const provider = asRecord(value);
    const id = stringField(provider, "id");
    if (!provider || !id) {
      return [];
    }
    const listed = Array.isArray(methods[id]) ? (methods[id] as unknown[]) : [];
    const parsed: SignInMethod[] = listed.flatMap((item, index) => {
      const method = asRecord(item);
      const kind = method?.type === "oauth" ? "browser" : method?.type === "api" ? "key" : null;
      return kind
        ? [{
            // Version 1 names a method by its place in the list.
            id: String(index),
            kind: kind as "browser" | "key",
            label: stringField(method, "label") ?? (kind === "key" ? "API key" : "Sign in"),
            fields: parseFields(method?.prompts),
          }]
        : [];
    });
    const isConnected = connected.has(id);
    const source = stringField(provider, "source");
    const how: ModelProvider["how"] = !isConnected
      ? undefined
      : source === "api"
        ? "key"
        : source === "env"
          ? "environment"
          : source === "config"
            ? "settings"
            : id === "opencode"
              ? "built-in"
              : "account";
    return [{
      id,
      name: stringField(provider, "name") ?? id,
      connected: isConnected,
      how,
      variable:
        how === "environment" && Array.isArray(provider.env)
          ? provider.env.filter((name) => typeof name === "string").join(" or ")
          : undefined,
      needsSignIn: false,
      canDisconnect: how === "key" || how === "account",
      methods: parsed.length > 0 ? parsed : V1_NO_KEY.has(id) ? [] : [KEY_METHOD],
    }];
  });
}

/** `/api/integration` on OpenCode 2, plus `/api/provider` for its free models
 * and for providers the user wrote into the settings file. */
export function parseV2Providers(rawIntegrations: unknown, rawProviders: unknown): ModelProvider[] {
  const live = new Map<string, string>();
  for (const value of Array.isArray(rawProviders) ? rawProviders : []) {
    const id = stringField(asRecord(value), "id");
    if (id) {
      live.set(id, stringField(asRecord(value), "name") ?? id);
    }
  }
  const known = (Array.isArray(rawIntegrations) ? rawIntegrations : []).flatMap((value) => {
    const integration = asRecord(value);
    const id = stringField(integration, "id");
    if (!integration || !id) {
      return [];
    }
    const methods: SignInMethod[] = (
      Array.isArray(integration.methods) ? integration.methods : []
    ).flatMap((item) => {
      const method = asRecord(item);
      const type = stringField(method, "type");
      const kind =
        type === "key" ? "key" : type === "oauth" ? "browser" : type === "external" ? "tool" : null;
      return kind
        ? [{
            id: stringField(method, "id") ?? "key",
            kind: kind as SignInMethod["kind"],
            label: stringField(method, "label") ?? (kind === "key" ? "API key" : "Sign in"),
            fields: parseFields(method?.form),
          }]
        : [];
    });
    const connections = (
      Array.isArray(integration.connections) ? integration.connections : []
    ).flatMap((item) => {
      const connection = asRecord(item);
      return connection ? [connection] : [];
    });
    const stored = connections.find((connection) => connection.type === "credential");
    const env = connections.find((connection) => connection.type === "env");
    const method = stringField(stored, "method");
    const how: ModelProvider["how"] = stored
      ? method === "oauth"
        ? "account"
        : method === "external"
          ? "tool"
          : "key"
      : env
        ? "environment"
        : live.has(id)
          ? "built-in"
          : undefined;
    return [{
      id,
      name: stringField(integration, "name") ?? id,
      connected: how !== undefined,
      how,
      variable: how === "environment" ? stringField(env, "name") : undefined,
      needsSignIn: connections.some(
        (connection) => stringField(asRecord(connection.status), "status") === "needs_auth",
      ),
      canDisconnect: stored !== undefined,
      methods,
    }];
  });
  const ids = new Set(known.map((provider) => provider.id));
  const written = [...live].flatMap(([id, name]): ModelProvider[] =>
    ids.has(id)
      ? []
      : [{
          id,
          name,
          connected: true,
          how: "settings",
          needsSignIn: false,
          canDisconnect: false,
          methods: [],
        }],
  );
  return [...known, ...written];
}

type Server = { url: string; password?: string };

export class OpenCodeProviders {
  private server: Promise<Server> | null = null;
  private closed = false;
  /** The servers as this page last saved them, for a second try after a failed key. */
  private readonly written = new Map<string, OwnEndpoint>();
  /** Its own name, so an old page that is still closing can't stop a new page's server. */
  private readonly childId = `${CHILD_ID}-${crypto.randomUUID()}`;

  private constructor(
    readonly generation: OpenCodeApiGeneration,
    private readonly path: string,
    private readonly cwd: string,
  ) {}

  static async open(): Promise<OpenCodeProviders> {
    const { path } = await resolveOpenCodeBinary();
    const cwd = await homeDir();
    const version = parseOpenCodeVersion(await execChild(path, ["--version"], cwd, "opencode"));
    return new OpenCodeProviders(assertSupportedOpenCodeVersion(version), path, cwd);
  }

  /** Stops the server this page started. OpenCode 2's own service stays up. */
  async close(): Promise<void> {
    this.closed = true;
    await this.stopServer();
  }

  async list(): Promise<ModelProvider[]> {
    const providers =
      this.generation === "v2"
        ? parseV2Providers(
            ...(await Promise.all([this.integrations(), this.call("GET", "/api/provider")])),
          )
        : parseV1Providers(
            ...(await Promise.all([
              // This reply carries each connected provider's key.
              this.pick("/provider", ["all", "connected", "id", "name", "env", "source"]),
              this.call("GET", "/provider/auth"),
            ])),
          );
    return providers.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Version 2 answers before it has read its own list of providers. */
  private async integrations(): Promise<unknown> {
    const until = Date.now() + SETTLE_TIMEOUT_MS;
    for (;;) {
      const known = await this.call("GET", "/api/integration");
      if ((Array.isArray(known) && known.length > 0) || Date.now() >= until) {
        return known;
      }
      await wait(250);
    }
  }

  async connectKey(
    provider: ModelProvider,
    method: SignInMethod,
    key: string,
    answers: Answers = {},
  ): Promise<void> {
    const asked = askedAnswers(method, answers);
    const more = Object.keys(asked).length > 0;
    const secret = key.trim();
    if (this.generation === "v2") {
      await this.call(
        "POST",
        `/api/integration/${encodeURIComponent(provider.id)}/connect/key`,
        { key: secret, ...(more ? { answer: asked } : {}) },
        secret,
      );
    } else {
      await this.storeV1Key(provider.id, secret, more ? asked : undefined);
    }
    await this.settle(provider.id, true);
  }

  /** OpenCode 2: use a sign-in another program on this computer already has. */
  async connectTool(provider: ModelProvider, method: SignInMethod, answers: Answers): Promise<void> {
    await this.call("POST", `/api/integration/${encodeURIComponent(provider.id)}/connect/external`, {
      methodID: method.id,
      answer: askedAnswers(method, answers),
    });
    await this.settle(provider.id, true);
  }

  async signIn(
    provider: ModelProvider,
    method: SignInMethod,
    answers: Answers = {},
  ): Promise<SignInAttempt> {
    const asked = askedAnswers(method, answers);
    const id = encodeURIComponent(provider.id);
    if (this.generation === "v1") {
      const index = Number(method.id);
      const started = asRecord(
        await this.call("POST", `/provider/${id}/oauth/authorize`, { method: index, inputs: asked }),
      );
      const needsCode = started?.method === "code";
      return {
        url: safeSignInUrl(stringField(started, "url")),
        instructions: stringField(started, "instructions") ?? "",
        needsCode,
        finish: async (code) => {
          await this.call(
            "POST",
            `/provider/${id}/oauth/callback`,
            { method: index, ...(needsCode ? { code: code?.trim() ?? "" } : {}) },
            code?.trim(),
            SIGN_IN_TIMEOUT_MS,
          );
          await this.settle(provider.id, true);
        },
        // Version 1 can't call a sign-in off, so its server goes instead.
        cancel: () => this.stopServer(),
      };
    }
    const started = asRecord(
      await this.call("POST", `/api/integration/${id}/connect/oauth`, {
        methodID: method.id,
        ...(Object.keys(asked).length > 0 ? { answer: asked } : {}),
      }),
    );
    const attempt = stringField(started, "attemptID");
    if (!attempt) {
      throw new Error("OpenCode couldn't start that sign-in.");
    }
    const place = `/api/integration/${id}/connect/oauth/${encodeURIComponent(attempt)}`;
    const needsCode = started?.mode === "code";
    let cancelled = false;
    return {
      url: safeSignInUrl(stringField(started, "url")),
      instructions: stringField(started, "instructions") ?? "",
      needsCode,
      finish: async (code) => {
        if (needsCode) {
          await this.call("POST", `${place}/complete`, { code: code?.trim() ?? "" }, code?.trim());
        }
        const until = Date.now() + SIGN_IN_TIMEOUT_MS;
        while (!cancelled && !this.closed && Date.now() < until) {
          const status = asRecord(await this.call("GET", place));
          if (status?.status === "complete") {
            await this.settle(provider.id, true);
            return;
          }
          if (status?.status === "failed" || status?.status === "expired") {
            throw new Error(
              stringField(status, "message") ??
                (status.status === "expired"
                  ? "That sign-in took too long. Start it again."
                  : "The sign-in didn't go through."),
            );
          }
          await wait(1_000);
        }
        throw new Error(cancelled ? "Sign-in cancelled." : "That sign-in took too long. Start it again.");
      },
      cancel: async () => {
        cancelled = true;
        await this.call("DELETE", place).catch(() => undefined);
      },
    };
  }

  /** Forget what OpenCode stored. True when that ended the connection: a key
   * in the environment, or another program's sign-in, can keep it going. */
  async disconnect(id: string): Promise<boolean> {
    await this.forgetKey(id);
    return this.settle(id, false);
  }

  async endpoints(): Promise<OwnEndpoint[]> {
    return readEndpoints(await readOpenCodeConfig());
  }

  /** `key` undefined keeps the stored one, "" removes it. `before` is the
   * server as the form opened it, none for a new one. */
  async saveEndpoint(endpoint: OwnEndpoint, key?: string, before?: OwnEndpoint): Promise<void> {
    const secret = key?.trim();
    const change = (files: OpenCodeConfigFiles) => {
      const now = readEndpoints(files).find((item) => item.id === endpoint.id);
      const known = [before, endpoint, this.written.get(endpoint.id)];
      if (now && !known.some((item) => sameEndpoint(now, item))) {
        throw new Error(`${now.name} was changed somewhere else. Close this and open it again.`);
      }
      return saveEndpointEdit(files, endpoint);
    };
    if (secret === "" || (secret && before && before.url !== endpoint.url)) {
      // Refused before the key goes, not after. A key never meets an address it wasn't meant for.
      change(await readOpenCodeConfig());
      await this.forgetKey(endpoint.id);
    }
    await this.edit(change);
    this.written.set(endpoint.id, endpoint);
    if (secret && this.generation === "v2") {
      const old = await this.credentialIds(endpoint.id);
      // A custom endpoint is not one of version 2's integrations, so its key
      // goes in as a plain credential.
      await this.call(
        "POST",
        "/api/credential",
        {
          integrationID: endpoint.id,
          label: endpoint.name,
          value: { type: "key", key: secret },
          activate: true,
        },
        secret,
      );
      await this.forgetCredentials(old);
    } else if (secret) {
      await this.storeV1Key(endpoint.id, secret);
    }
    await this.settle(endpoint.id, true);
  }

  /** `mine` looks at the entry again right before each write, so one that was
   * swapped for another meanwhile stays, with its key. */
  async removeEndpoint(id: string, mine?: (entry: OwnEndpoint) => boolean): Promise<void> {
    // Both settings files can hold it, and the one left would bring it back.
    while (await this.edit((files) => {
      if (mine && holdsEntry(files, id)) {
        const entry = readEndpoints(files).find((item) => item.id === id);
        if (!entry || !mine(entry)) {
          throw new Error(`The OpenCode provider ${id} changed while it was being removed.`);
        }
      }
      return removeEndpointEdit(files, id);
    })) {
      continue;
    }
    await this.forgetKey(id);
    await this.settle(id, false);
  }

  private async storeV1Key(id: string, key: string, metadata?: Answers): Promise<void> {
    await this.call(
      "PUT",
      `/auth/${encodeURIComponent(id)}`,
      { type: "api", key, ...(metadata ? { metadata } : {}) },
      key,
    );
  }

  private async forgetKey(id: string): Promise<void> {
    if (this.generation === "v1") {
      await this.call("DELETE", `/auth/${encodeURIComponent(id)}`);
      return;
    }
    await this.forgetCredentials(await this.credentialIds(id));
  }

  /** OpenCode 2's names for the keys it holds for one provider. */
  private async credentialIds(id: string): Promise<string[]> {
    // This reply carries every stored key, so only the ids are read.
    const stored = await this.pick("/api/credential", ["data", "id", "integrationID"]);
    return (Array.isArray(stored) ? stored : []).flatMap((value) => {
      const credential = asRecord(value);
      const credentialId = stringField(credential, "id");
      return credentialId && stringField(credential, "integrationID") === id ? [credentialId] : [];
    });
  }

  private async forgetCredentials(ids: string[]): Promise<void> {
    for (const id of ids) {
      await this.call("DELETE", `/api/credential/${encodeURIComponent(id)}`);
    }
  }

  /** False when there was nothing to change. */
  private async edit(
    change: (files: OpenCodeConfigFiles) => ConfigEdit | null,
  ): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const next = change(await readOpenCodeConfig());
      if (!next) {
        return false;
      }
      if (await writeOpenCodeConfig(next.file, next.expected, next.text)) {
        // Version 1 reads this file only when it starts; the next call starts
        // a fresh one. Version 2 watches it.
        await this.stopServer();
        return true;
      }
    }
    throw new Error("Another program is changing your OpenCode settings. Try again in a moment.");
  }

  /** Wait for OpenCode to act on a change; it does so in the background. */
  private async settle(id: string, present: boolean): Promise<boolean> {
    if (this.generation === "v1") {
      // Version 1 reads its keys once, until told to start over.
      await this.call("POST", "/instance/dispose");
    }
    const until = Date.now() + SETTLE_TIMEOUT_MS;
    for (;;) {
      const live =
        this.generation === "v2"
          ? await this.call("GET", "/api/provider")
          : asRecord(await this.pick("/provider", ["connected"]))?.connected;
      const found =
        Array.isArray(live) &&
        live.some((item) => item === id || stringField(asRecord(item), "id") === id);
      if (found === present) {
        return true;
      }
      if (Date.now() >= until) {
        return false;
      }
      await wait(250);
    }
  }

  private async call(
    method: string,
    path: string,
    body?: unknown,
    secret?: string,
    timeoutMs = OPENCODE_REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    const server = await this.ready();
    const response = await harnessHttp({
      url: `${server.url}${path}`,
      method,
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...authorization(server),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      timeoutMs,
    });
    return readReply(response, secret);
  }

  private async pick(path: string, keep: string[]): Promise<unknown> {
    const server = await this.ready();
    return readReply(
      await harnessHttpPick({
        url: `${server.url}${path}`,
        headers: authorization(server),
        keep,
        timeoutMs: OPENCODE_REQUEST_TIMEOUT_MS,
      }),
    );
  }

  private ready(): Promise<Server> {
    if (this.closed) {
      return Promise.reject(new Error(PAGE_CLOSED));
    }
    if (!this.server) {
      const starting =
        this.generation === "v2"
          ? resolveOpenCodeV2Service(this.path, this.cwd)
          : this.startV1();
      this.server = starting;
      starting.catch(() => {
        if (this.server === starting) {
          this.server = null;
        }
      });
    }
    return this.server;
  }

  private async startV1(): Promise<Server> {
    let url = "";
    let exited = false;
    const read = (line: string) => {
      url = parseServerUrlFromOutput(line) ?? url;
    };
    watchChild(
      this.childId,
      read,
      () => {
        exited = true;
        this.server = null;
      },
      read,
    );
    const port = await freeHarnessPort();
    if (this.closed) {
      unwatchChild(this.childId);
      throw new Error(PAGE_CLOSED);
    }
    await spawnChild(
      this.childId,
      this.path,
      ["serve", "--hostname=127.0.0.1", `--port=${port}`],
      this.cwd,
      undefined,
      "opencode",
    );
    const until = Date.now() + SERVER_START_TIMEOUT_MS;
    while (!url && !exited && Date.now() < until) {
      await wait(50);
    }
    if (!url || this.closed) {
      await killChild(this.childId).catch(() => undefined);
      throw new Error("OpenCode didn't start. Open it once in a terminal to see why.");
    }
    return { url: url.replace(/\/+$/, "") };
  }

  private async stopServer(): Promise<void> {
    const started = this.server;
    this.server = null;
    if (started && this.generation === "v1") {
      await killChild(this.childId).catch(() => undefined);
    }
  }
}

function authorization(server: Server): Record<string, string> {
  return server.password
    ? { Authorization: `Basic ${btoa(`opencode:${server.password}`)}` }
    : {};
}

function readReply(response: { status: number; body: string }, secret?: string): unknown {
  let parsed: unknown;
  try {
    parsed = response.body.trim() ? JSON.parse(response.body) : undefined;
  } catch {
    parsed = undefined;
  }
  const reply = asRecord(parsed);
  if (response.status >= 400) {
    const message =
      stringField(reply, "message") ??
      stringField(asRecord(reply?.data), "message") ??
      stringField(asRecord(reply?.error), "message") ??
      `OpenCode answered with error ${response.status}.`;
    // An error can quote what was sent.
    throw new Error(secret ? message.split(secret).join("•••") : message);
  }
  return reply && "data" in reply ? reply.data : parsed;
}

/** Only a real web page, or this computer, is opened in the browser. */
export function safeSignInUrl(url: string | undefined): string {
  if (!url) {
    return "";
  }
  let page: URL | undefined;
  try {
    page = new URL(url);
  } catch {
    page = undefined;
  }
  // "http://localhost@elsewhere" is a page on elsewhere, so read the parsed host.
  const here = page?.hostname === "127.0.0.1" || page?.hostname === "localhost";
  if (page && (page.protocol === "https:" || (page.protocol === "http:" && here))) {
    return url;
  }
  throw new Error("OpenCode sent a sign-in address that isn't a web page.");
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
