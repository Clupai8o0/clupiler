import { createHash, createPrivateKey, randomUUID, sign, type KeyObject } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect, sensitiveHeaders, type ClientHttp2Session } from "node:http2";
import { join, resolve } from "node:path";
import type { HostChatRequest } from "../src/features/connections/model/protocol";
import { PhoneAccess } from "./access";
import { chatRequest } from "./chat-line";
import type { HostEngine } from "./engine";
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
  const path = join(directory, "push.json");
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    if (!source || resolve(source) === path) throw new Error();
    const file = { ...settings, key: readFileSync(source, "utf8") };
    credentials(file);
    writeFileSync(temporary, JSON.stringify(file), { flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
    return { keyId: settings.keyId, topic: settings.topic };
  } catch {
    rmSync(temporary, { force: true });
    throw new Error("Could not set up push. Check the P-256 private key, key id, team id and topic.");
  }
}

function readCredentials(directory: string): Credentials | undefined {
  try {
    const flags = process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const descriptor = openSync(join(directory, "push.json"), constants.O_RDONLY | flags);
    try {
      const file = fstatSync(descriptor);
      if (!file.isFile() || file.size > 16_384 || (process.platform !== "win32" && (file.mode & 0o077))) throw new Error();
      return credentials(JSON.parse(readFileSync(descriptor, "utf8")));
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    // JSON, OpenSSL and transport errors can all include private input.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("Push disabled. Check push.json.");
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

type Response = { status: number; reason?: string };
export type PushSender = {
  send(origin: string, headers: Record<string, string>, body: string, allowed: () => boolean): Promise<Response | undefined>;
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
  private bearer?: { value: string; iat: number };
  private waiting = new Map<string, Waiting>();
  private timers = new Set<NodeJS.Timeout>();

  constructor(private readonly engine: HostEngine, private readonly sender: PushSender = apnsSender()) {
    this.reload();
  }

  get enabled() {
    return !!this.key;
  }

  reload() {
    const { store } = this.engine;
    if (this.key) this.sender.close();
    this.bearer = undefined;
    this.key = store.db.location() ? readCredentials(store.directory) : undefined;
  }

  close() {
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
    if (!this.key) return;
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
    if (!this.key || (!done && waiting !== item)) return;
    // The same question came back before its alert was withdrawn, so that alert is right again.
    if (done && waiting !== item && waiting?.collapseId === item.collapseId && waiting.projectId === projectId) return;
    if (!done) {
      const current = id.startsWith("node:") ? mirror.pendingChat(id) : this.engine.session(id);
      if (!current || current.projectId !== projectId) return;
      const request = "session" in current
        ? !current.archived && chatRequest(current.session, current.runId ?? null)
        : current.request;
      if (!request || request.runId !== runId || request.requestId !== requestId) return;
    }
    const address = store.pushAddress(target, item.collapseId, done);
    if (!address || target.rights.some(right => !address.rights.includes(right))) return;
    // Even a phone explicitly allowed to browse client projects must not announce them through Apple.
    const access = new PhoneAccess(store, mirror, address.rights.filter(right => right !== "clients"));
    const project = this.engine.phoneProject(projectId);
    if (project && !access.hides(project.cwd) && access.sees(id)) return address;
  }

  private async deliver(item: Waiting, target: PushTarget, done: boolean, until = Date.now() + 120_000, retries = 0) {
    const { store } = this.engine;
    const key = this.key;
    if (!key || Date.now() >= until) return;
    try {
      const address = this.destination(item, target, done);
      if (!address) return;
      const origin = address.environment === "development" ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com";
      const now = Math.floor(Date.now() / 1000);
      if (!this.bearer || now < this.bearer.iat || now - this.bearer.iat >= 45 * 60) {
        this.bearer = { iat: now, value: jwt(key, now) };
      }
      const ids = { m: store.environmentId, s: item.id, r: item.runId, q: item.requestId };
      const body = done
        ? { aps: { "content-available": 1 }, ...ids, done: true }
        : { aps: { alert: { body: "A chat needs you" }, sound: "default", "mutable-content": 1,
          "thread-id": hash([ids.m, ids.s]) }, ...ids };
      const headers = {
        ":method": "POST", ":path": "/3/device/" + address.token,
        authorization: "bearer " + this.bearer.value, "apns-topic": key.topic,
        "apns-push-type": done ? "background" : "alert", "apns-priority": done ? "5" : "10",
        "apns-expiration": String(now + 3600), "apns-collapse-id": item.collapseId,
      };
      const response = await this.sender.send(origin, headers, JSON.stringify(body), () => {
        if (this.key !== key || Date.now() >= until) return false;
        const current = this.destination(item, target, done);
        return current?.token === address.token && current.environment === address.environment;
      }).catch((): Response => ({ status: 0 }));
      if (this.key !== key) return;
      // Nothing was sent when the address changed meanwhile: the next try has the new one, or finds the question answered.
      // Without an answer Apple may still have it. A second ring, which replaces the first alert, beats a missed one.
      const { status, reason } = response ?? { status: 0, reason: undefined };
      if (status === 410 || reason === "BadDeviceToken") {
        store.unregisterPush(target.device, address);
        // The phone may have sent its new address while Apple was refusing the old one.
        if (Date.now() + 1000 < until && this.destination(item, target, done)) {
          this.later(1000, () => void this.deliver(item, target, done, until, retries));
        }
      } else if (status === 200) {
        store.pushAccepted(address, item.collapseId, done);
        // A reply may have arrived while Apple was accepting the alert.
        const waiting = this.waiting.get(item.id);
        if (!done && waiting !== item) void this.deliver(item, target, true);
        // The same question came back while its alert was being withdrawn, and its own turn has passed.
        if (done && waiting && waiting !== item && waiting.collapseId === item.collapseId &&
          !(waiting.timer && this.timers.has(waiting.timer))) void this.deliver(waiting, target, false);
      } else if (status === 0 || ((status === 429 || status >= 500) && retries < 2)) {
        const delay = status === 0 ? 10_000 : retries === 0 ? 5000 : 30_000;
        if (Date.now() + delay < until && (done || this.waiting.get(item.id) === item)) {
          this.later(delay, () => void this.deliver(item, target, done, until, retries + Number(status !== 0)));
        }
      }
    } catch {
      // An unreadable device, folder or provider response must fail closed and stay out of logs.
    }
  }
}
