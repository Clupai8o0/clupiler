import { createHash, createPrivateKey, randomUUID, sign, type KeyObject } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect, sensitiveHeaders, type ClientHttp2Session } from "node:http2";
import { join, resolve } from "node:path";
import type { HostChatRequest } from "../src/features/connections/model/protocol";
import { PhoneAccess } from "./access";
import { chatRequest } from "./chat-line";
import type { HostEngine } from "./engine";
import { googleCredentials, GooglePush, type GoogleFile, type GooglePost } from "./push-google";
import type { PushTarget } from "./store";

type Settings = { keyId: string; teamId: string; topic: string };
type Credentials = Settings & { key: KeyObject };

function credentials(input: Settings & { key: string }): Credentials {
  const { keyId, teamId, topic, key } = input;
  if (![keyId, teamId].every(id => typeof id === "string" && /^[a-zA-Z0-9]{1,64}$/.test(id)) ||
    typeof topic !== "string" || topic.length > 255 || !/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*$/.test(topic) ||
    typeof key !== "string") throw new Error("Invalid settings");
  const parsed = createPrivateKey({ key, passphrase: "" });
  if (parsed.asymmetricKeyType !== "ec" || parsed.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("Invalid signing key");
  }
  return { keyId, teamId, topic, key: parsed };
}

export function setupPush(directory: string, source: string, settings: Settings) {
  return install(join(directory, "push.json"), source, "the P-256 private key, key id, team id and topic", text => {
    const file = { ...settings, key: text };
    credentials(file);
    return { file, answer: { keyId: settings.keyId, topic: settings.topic } };
  });
}

export function setupGooglePush(directory: string, source: string) {
  return install(join(directory, "push-google.json"), source, "the Google service account key", text => {
    const { type, project_id, client_email, private_key } = JSON.parse(text);
    if (type !== "service_account") throw new Error();
    const file: GoogleFile = { project_id, client_email, private_key };
    googleCredentials(file);
    return { file, answer: { projectId: project_id } };
  });
}

function install<T>(path: string, source: string, check: string, parse: (text: string) => { file: object; answer: T }) {
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    if (!source || resolve(source) === path) throw new Error();
    const { file, answer } = parse(readFileSync(source, "utf8"));
    const value = JSON.stringify(file);
    if (Buffer.byteLength(value) > 16_384) throw new Error();
    writeFileSync(temporary, value, { flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
    return answer;
  } catch {
    try { rmSync(temporary, { force: true }); } catch { /* No path in the error. */ }
    throw new Error("Could not set up push. Check " + check + ".");
  }
}

function readCredentials<I, T>(directory: string, name: string, parse: (input: I) => T): T | undefined {
  try {
    const flags = process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const descriptor = openSync(join(directory, name), constants.O_RDONLY | flags);
    try {
      const file = fstatSync(descriptor);
      if (!file.isFile() || file.size > 16_384 || (process.platform !== "win32" && (file.mode & 0o077))) throw new Error();
      return parse(JSON.parse(readFileSync(descriptor, "utf8")));
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    // JSON, OpenSSL and transport errors can all include private input.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("Push disabled. Check " + name + ".");
  }
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function jwt({ key, keyId, teamId }: Credentials, iat: number): string {
  const encode = (part: object) => Buffer.from(JSON.stringify(part)).toString("base64url");
  const data = encode({ alg: "ES256", kid: keyId }) + "." + encode({ iss: teamId, iat });
  return data + "." + sign("sha256", Buffer.from(data), { key, dsaEncoding: "ieee-p1363" }).toString("base64url");
}

export type PushIds = { m: string; s: string; r: string; q: number };
export type PushResponse = { status: number; reason?: string; invalid?: boolean; retryAfter?: number };
export type PushSender = {
  send(origin: string, headers: Record<string, string>, body: string, allowed: () => boolean): Promise<PushResponse | undefined>;
  close(): void;
};

/** One session per Apple endpoint. The first connection may take long enough for a decision or revocation. */
export function apnsSender(open: (origin: string) => ClientHttp2Session = connect): PushSender {
  const connections = new Map<string, { session: ClientHttp2Session; ready: Promise<boolean> }>();
  function connection(origin: string) {
    const previous = connections.get(origin);
    if (previous && !previous.session.closed && !previous.session.destroyed) return previous;
    const session = open(origin);
    const ready = new Promise<boolean>(resolve => {
      session.on("error", () => session.destroy());
      session.once("close", () => {
        if (connections.get(origin)?.session === session) connections.delete(origin);
        resolve(false);
      });
      session.setTimeout(15_000, () => session.destroy());
      session.once("connect", () => {
        session.setTimeout(5 * 60_000);
        resolve(true);
      });
    });
    connections.set(origin, { session, ready });
    return { session, ready };
  }
  return {
    async send(origin, headers, body, allowed) {
      const { session, ready } = connection(origin);
      if (!await ready) return { status: 0 };
      if (!allowed()) return;
      return new Promise(resolve => {
        const stream = session.request({ ...headers, [sensitiveHeaders]: [":path", "authorization"] });
        let status = 0;
        let response = "";
        stream.setTimeout(15_000, () => stream.destroy());
        stream.on("response", headers => { status = Number(headers[":status"]); });
        stream.setEncoding("utf8");
        stream.on("data", chunk => { if (response.length < 4096) response += chunk; });
        stream.on("error", () => stream.destroy());
        stream.on("close", () => {
          let reason: string | undefined;
          try {
            if (response) reason = JSON.parse(response).reason;
          } catch { /* Status alone determines whether to retry. */ }
          resolve({ status, reason });
        });
        stream.end(body);
      });
    },
    close() {
      for (const { session } of connections.values()) session.destroy();
      connections.clear();
    },
  };
}

type Waiting = {
  id: string;
  projectId: string;
  runId: string;
  requestId: number;
  collapseId: string;
  targets: PushTarget[];
  timer?: NodeJS.Timeout;
};

/** The watch writers supply just the changed rows. Never queue a transcript, request text or a device token. */
export class PhonePush {
  private key?: Credentials;
  private google?: GooglePush;
  private bearer?: { value: string; iat: number };
  private waiting = new Map<string, Waiting>();
  private timers = new Set<NodeJS.Timeout>();

  constructor(private readonly engine: HostEngine, private readonly sender: PushSender = apnsSender(),
    private readonly googlePost?: GooglePost) {
    this.reload();
  }

  get enabled() {
    return this.appleEnabled || this.googleEnabled;
  }

  get appleEnabled() { return !!this.key; }
  get googleEnabled() { return !!this.google; }

  reload(provider?: "apple" | "google") {
    const { store } = this.engine;
    if (provider !== "google") {
      if (this.key) this.sender.close();
      this.bearer = undefined;
      this.key = store.db.location() ? readCredentials(store.directory, "push.json", credentials) : undefined;
    }
    if (provider !== "apple") {
      this.google?.close();
      const key = store.db.location() ? readCredentials(store.directory, "push-google.json", googleCredentials) : undefined;
      this.google = key ? new GooglePush(key, this.googlePost) : undefined;
    }
  }

  close() {
    this.google?.close();
    this.google = undefined;
    this.key = this.bearer = undefined;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.waiting.clear();
    this.sender.close();
  }

  private later(ms: number, run: () => void) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      run();
    }, ms).unref();
    this.timers.add(timer);
    return timer;
  }

  changed(id: string, row?: { projectId: string; request?: HostChatRequest }, restored = false) {
    if (!this.enabled) return;
    const prior = this.waiting.get(id);
    const request = row?.request;
    if (prior) {
      if (request?.runId === prior.runId && request.requestId === prior.requestId && row?.projectId === prior.projectId) return;
      this.waiting.delete(id);
      if (prior.timer) {
        clearTimeout(prior.timer);
        this.timers.delete(prior.timer);
      }
      // A receipt is required even if the engine restarted while this window was waiting.
      for (const phone of prior.targets) void this.deliver(prior, phone, true);
    }
    if (!row || !request) return;
    const { runId, requestId } = request;
    // Mirror input is not trusted. In particular an id must never be a JSON object, prose or a path.
    if (typeof runId !== "string" || !/^[\w.:-]{1,128}$/.test(runId) || !/^[\w.:-]{1,262}$/.test(id) ||
      !Number.isSafeInteger(requestId) || requestId < 0) return;
    const collapseId = hash([id, runId, requestId]);
    let targets: PushTarget[];
    try {
      targets = this.engine.store.pushTargets();
    } catch {
      return;
    }
    const item: Waiting = { id, projectId: row.projectId, runId, requestId, collapseId, targets };
    this.waiting.set(id, item);
    if (restored) return;
    // Each request has its own deadline. Repeated publishes and other streams cannot postpone it.
    item.timer = this.later(5000, () => {
      for (const phone of targets) void this.deliver(item, phone, false);
    });
  }

  private destination(item: Waiting, target: PushTarget, done: boolean) {
    const { store, mirror } = this.engine;
    const { id, projectId, runId, requestId } = item;
    const waiting = this.waiting.get(id);
    if (!this.enabled || (!done && waiting !== item)) return;
    // The same question came back before its alert was withdrawn, so that alert is right again.
    if (done && waiting !== item && waiting?.collapseId === item.collapseId && waiting.projectId === projectId) return;
    if (!done) {
      const current = id.startsWith("node:") ? mirror.pendingChat(id) : this.engine.session(id);
      // A muted chat is silent; its alert can still be withdrawn.
      if (!current || current.projectId !== projectId || current.muted) return;
      const request = "session" in current
        ? !current.archived && chatRequest(current.session, current.runId ?? null)
        : current.request;
      if (!request || request.runId !== runId || request.requestId !== requestId) return;
    }
    const address = store.pushAddress(target, item.collapseId, done);
    if (!address || target.rights.some(right => !address.rights.includes(right))) return;
    // Even a phone allowed to browse client projects must not announce them through a push provider.
    const access = new PhoneAccess(store, mirror, address.rights.filter(right => right !== "clients"));
    const project = this.engine.phoneProject(projectId);
    if (project && !access.hides(project.cwd) && access.sees(id)) return address;
  }

  private apple(key: Credentials, token: string, environment: string, ids: PushIds, done: boolean,
    collapseId: string, allowed: () => boolean) {
    const origin = environment === "development" ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com";
    const now = Math.floor(Date.now() / 1000);
    if (!this.bearer || now < this.bearer.iat || now - this.bearer.iat >= 45 * 60) {
      this.bearer = { iat: now, value: jwt(key, now) };
    }
    const body = done
      ? { aps: { "content-available": 1 }, ...ids, done: true }
      : { aps: { alert: { body: "A chat needs you" }, sound: "default", "mutable-content": 1,
        "thread-id": hash([ids.m, ids.s]) }, ...ids };
    const headers = {
      ":method": "POST", ":path": "/3/device/" + token,
      authorization: "bearer " + this.bearer.value, "apns-topic": key.topic,
      "apns-push-type": done ? "background" : "alert", "apns-priority": done ? "5" : "10",
      "apns-expiration": String(now + 3600), "apns-collapse-id": collapseId,
    };
    return this.sender.send(origin, headers, JSON.stringify(body), allowed);
  }

  private async deliver(item: Waiting, target: PushTarget, done: boolean, until = Date.now() + 120_000, retries = 0) {
    const { store } = this.engine;
    if (Date.now() >= until) return;
    try {
      const address = this.destination(item, target, done);
      if (!address) return;
      const { token, environment } = address;
      const provider = () => environment === "google" ? this.google : this.key;
      const key = provider();
      if (!key) return;
      const ids = { m: store.environmentId, s: item.id, r: item.runId, q: item.requestId };
      const allowed = () => {
        if (provider() !== key || Date.now() >= until) return false;
        const current = this.destination(item, target, done);
        return current?.token === token && current.environment === environment;
      };
      const sent = key instanceof GooglePush
        ? key.send(token, ids, done, allowed)
        : this.apple(key, token, environment, ids, done, item.collapseId, allowed);
      const response = await sent.catch((): PushResponse => ({ status: 0 }));
      if (!this.enabled) return;
      if (provider() !== key && response?.status !== 200) {
        // A reload can close the connection after the five-second timer has already fired.
        if (provider() && Date.now() + 1000 < until) {
          this.later(1000, () => void this.deliver(item, target, done, until, retries));
        }
        return;
      }
      // Without a reply the provider may still have it. Replacing the alert beats missing it.
      const { status, reason, invalid, retryAfter } = response ?? { status: 0 };
      if (invalid || environment !== "google" && (status === 410 || reason === "BadDeviceToken")) {
        store.unregisterPush(target.device, address);
        // A newer address may have arrived while the old one was being refused.
        if (Date.now() + 1000 < until && this.destination(item, target, done)) {
          this.later(1000, () => void this.deliver(item, target, done, until, retries));
        }
      } else if (status === 200) {
        store.pushAccepted(address, item.collapseId, done);
        // A reply may have arrived while the alert was being accepted.
        const waiting = this.waiting.get(item.id);
        if (!done && waiting !== item) void this.deliver(item, target, true);
        // The same question came back while its alert was being withdrawn, and its own turn has passed.
        if (done && waiting && waiting !== item && waiting.collapseId === item.collapseId &&
          !(waiting.timer && this.timers.has(waiting.timer))) void this.deliver(waiting, target, false);
      } else if (status === 0 || ((status === 429 || status >= 500) && retries < 2)) {
        const delay = retryAfter ?? (status === 0 ? 10_000 : retries === 0 ? 5000 : 30_000);
        if (Date.now() + delay < until && (done || this.waiting.get(item.id) === item)) {
          this.later(delay, () => void this.deliver(item, target, done, until, retries + Number(status !== 0)));
        }
      }
    } catch {
      // An unreadable device, folder or provider response must fail closed and stay out of logs.
    }
  }
}
