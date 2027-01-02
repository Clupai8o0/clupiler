import { execFileSync } from "node:child_process";
import { generateKeyPairSync, verify } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:http2";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { SendTurnInput } from "../src/integrations/harness/core/types";
import { HostEngine } from "./engine";
import { apnsSender, setupGooglePush, type PushSender } from "./push";
import type { GooglePost } from "./push-google";
import { createHostRpc } from "./server";
import { HostStore, type PhoneRight } from "./store";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const key = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const config = { keyId: "TESTKEY123", teamId: "TESTTEAM12", topic: "com.example.test", key };
const registration = { token: "0123abcd".repeat(8), environment: "development" };
const title = "Privileged proposal";
const line = "Classified output";
const projectName = "Project Canary";
const machineName = "Confidential laptop";
const question = "Should we continue?";
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const project = "p" + crypto.randomUUID().slice(0, 12);
const googleKey = {
  project_id: project, client_email: crypto.randomUUID() + "@" + project + ".iam.gserviceaccount.com",
  private_key: rsa.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
};
const google = { environment: "google", token: crypto.randomUUID() + "Aa_:.~%-" };
const grant = () => ({ status: 200, data: { access_token: crypto.randomUUID(), expires_in: 3600 } });

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function temporary() {
  const path = mkdtempSync(join(tmpdir(), "monocode-push-"));
  cleanups.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function setup(file: string | null = JSON.stringify(config), android = false) {
  vi.useFakeTimers();
  const directory = temporary();
  const cwd = join(directory, "PrivateFolder");
  mkdirSync(cwd);
  const path = join(directory, "push.json");
  if (file !== null) writeFileSync(path, file, { mode: 0o600 });
  const googlePath = join(directory, "push-google.json");
  if (android) writeFileSync(googlePath, JSON.stringify(googleKey), { mode: 0o600 });
  const oauth = vi.fn<GooglePost>().mockImplementation(async () => grant());
  const fcm = vi.fn<GooglePost>().mockResolvedValue({ status: 200 });
  const googlePost: GooglePost = (...args) => args[1].authorization ? fcm(...args) : oauth(...args);
  const store = new HostStore(join(directory, "host.db"));
  cleanups.push(() => store.close());
  const sender = { send: vi.fn<PushSender["send"]>().mockResolvedValue({ status: 200 }), close: vi.fn() };
  let turn: SendTurnInput;
  let finish = () => {};
  function start() {
    const engine = new HostEngine(store, { codex: {
      send: input => new Promise<void>(resolve => {
        turn = input;
        finish = resolve;
        input.onAccepted?.();
      }),
      cancel: async () => finish(), stop: async () => finish(), bind() {}, approve() {}, answer() {},
    } }, undefined, { pushSender: sender, googlePost });
    const rpc = createHostRpc(engine, ["codex"]);
    const call = async (id: string | null, method: string, params: unknown = {}) => {
      const answer = await rpc({ version: 1, environmentId: store.environmentId, method, params },
        { device: () => id ? store.phone({ id }) : { id: "desktop", name: machineName } },
        new AbortController().signal);
      return { status: answer.status, ...JSON.parse(answer.body) };
    };
    const publish = (requestId?: number, runId = "turn-1", folder = cwd, text = line) => {
      const summary = { id: "chat", projectId: "p", cwd: folder, title, harness: "codex",
        status: "running", updatedAt: Date.now(), runId, needsInput: requestId !== undefined };
      const session = { id: "chat", cwd: folder, blocks: [{ role: "assistant", text }],
        pendingQuestion: requestId === undefined ? undefined : { requestId, questions: [{ prompt: question }] } };
      engine.mirror.publish({ nodeId: "n1", name: machineName, projects: [{ id: "p", cwd: folder, name: projectName }],
        sessions: [{ summary, contentKey: text, content: { projectId: "p", runId, session } }] },
      { clients: true, own: new Map(), looks: [], projects: [] });
    };
    const local = async () => {
      const projectId = store.addProject(cwd, projectName).id;
      const { sessionId } = engine.command({ type: "create", commandId: "create", projectId,
        harness: "codex", model: "m", runtimeMode: "supervised" });
      engine.command({ type: "send", commandId: "send", sessionId, text: line });
      await vi.waitFor(() => expect(turn).toBeDefined());
      return { sessionId, emit: turn.onEvent };
    };
    const close = async () => {
      const index = cleanups.indexOf(close);
      if (index !== -1) cleanups.splice(index, 1);
      await engine.close();
    };
    cleanups.push(close);
    return { engine, call, publish, local, close };
  }
  const pair = (rights: PhoneRight[] = []) => store.usePhoneCode(
    store.addPhoneCode(rights).secret, crypto.randomUUID(), "Phone")!.id;
  return { directory, cwd, path, googlePath, oauth, fcm, store, sender, pair, phone: pair(), start, ...start() };
}

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

it("installs only the Google service account fields and keeps the Apple configuration", () => {
  const { directory, path, googlePath, engine } = setup();
  const source = join(directory, "source.json");
  const account = { type: "service_account", ...googleKey, token_uri: crypto.randomUUID() };
  writeFileSync(source, JSON.stringify(account));
  const run = () => execFileSync(process.execPath, [resolve("build/host/monocode-host.mjs"), "push-setup",
    "--data-dir", directory, "--google", source], { encoding: "utf8", stdio: "pipe" });
  expect(JSON.parse(run())).toEqual({ projectId: project });
  if (process.platform !== "win32") expect(statSync(googlePath).mode & 0o777).toBe(0o600);
  const weak = generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey.export({ format: "pem", type: "pkcs8" });
  for (const bad of [{ type: "other" }, { client_email: project }, { project_id: project + "/" },
    { project_id: project.toUpperCase() }, { private_key: key }, { private_key: weak.toString() }]) {
    writeFileSync(source, JSON.stringify({ ...account, ...bad }));
    expect(() => setupGooglePush(directory, source)).toThrow(/^Could not set up push\. Check the Google service account key\.$/);
  }
  expect(readFileSync(googlePath, "utf8") === JSON.stringify(googleKey)).toBe(true);
  expect(readFileSync(path, "utf8") === JSON.stringify(config)).toBe(true);
  engine.push.reload("google");
  expect(engine.push.appleEnabled && engine.push.googleEnabled).toBe(true);
});

it.skipIf(process.platform === "win32")("refuses a shared, symlinked or oversized Google file", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { directory, googlePath, engine } = setup(null, true);
  chmodSync(googlePath, 0o640);
  engine.push.reload();
  expect(engine.push.enabled).toBe(false);
  rmSync(googlePath);
  const source = join(directory, "key.json");
  writeFileSync(source, JSON.stringify(googleKey), { mode: 0o600 });
  symlinkSync(source, googlePath);
  engine.push.reload();
  expect(engine.push.enabled).toBe(false);
  rmSync(googlePath);
  writeFileSync(googlePath, JSON.stringify(googleKey) + " ".repeat(16_384), { mode: 0o600 });
  engine.push.reload();
  expect(engine.push.enabled).toBe(false);
  expect(warn.mock.calls).toEqual(Array(3).fill(["Push disabled. Check push-google.json."]));
});

it("advertises just the configured providers to phones and keeps one registration when paired twice", async () => {
  const { phone, call, pair, store, path, engine, googlePath } = setup(null, true);
  const capabilities = async (id: string | null) => (await call(id, "environment.describe")).result.capabilities;
  expect(await capabilities(null)).not.toContain("push.google");
  expect(await capabilities(phone)).toContain("push.google");
  expect(await capabilities(phone)).not.toContain("push");
  expect(await call(phone, "push.register", registration)).toMatchObject({ status: 400, error: "Push is not configured" });
  for (const token of [null, "a".repeat(31), "b".repeat(4097), google.token + "/", google.token + "\n"]) {
    expect((await call(phone, "push.register", { ...google, token })).status).toBe(400);
  }
  for (const token of ["X".repeat(32), "y".repeat(4096), google.token]) {
    expect((await call(phone, "push.register", { ...google, token })).status).toBe(200);
  }
  const other = pair();
  await call(other, "push.register", google);
  expect(store.pushTargets().map(row => row.device)).toEqual([other]);
  writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
  engine.push.reload("apple");
  expect(await capabilities(phone)).toEqual(expect.arrayContaining(["push", "push.google"]));
  await call(other, "push.register", registration);
  expect(store.pushAddress(store.pushTargets()[0], "", false)).toMatchObject(registration);
  rmSync(googlePath);
  engine.push.reload("google");
  expect(await call(phone, "push.register", google)).toMatchObject({ status: 400, error: "Push is not configured" });
});

it("shares the deadline and sends only ids to Google, then withdraws the same alert on both providers", async () => {
  const { phone, pair, call, publish, sender, fcm, store } = setup(undefined, true);
  await call(phone, "push.register", google);
  await call(pair(), "push.register", registration);
  publish(7);
  await advance(4999);
  expect(fcm).not.toHaveBeenCalled();
  await advance(1);
  const [url, , body] = fcm.mock.calls[0];
  expect(new URL(url).hostname).toBe("fcm.googleapis.com");
  expect(new URL(url).pathname).toBe("/v1/projects/" + project + "/messages:send");
  const data = { m: store.environmentId, s: "node:n1:chat", r: "turn-1", q: "7" };
  expect(JSON.parse(body)).toEqual({ message: { token: google.token, data, android: { priority: "HIGH", ttl: "3600s" } } });
  await call(phone, "push.register", google);
  publish();
  await advance(1);
  expect(JSON.parse(fcm.mock.calls[1][2])).toEqual({ message: { token: google.token, data: { ...data, done: "true" },
    android: { priority: "NORMAL", ttl: "3600s" } } });
  expect(sender.send).toHaveBeenCalledTimes(2);
});

it("shares one signed Google grant and refreshes five minutes early", async () => {
  const { phone, pair, call, publish, oauth, fcm } = setup(null, true);
  await call(phone, "push.register", google);
  await call(pair(), "push.register", { ...google, token: crypto.randomUUID() });
  publish(1);
  await advance(5000);
  expect(oauth).toHaveBeenCalledOnce();
  const [url, , form] = oauth.mock.calls[0];
  expect(new URL(url).hostname).toBe("oauth2.googleapis.com");
  const [header, payload, signature] = new URLSearchParams(form).get("assertion")!.split(".");
  expect(JSON.parse(Buffer.from(header, "base64url").toString()).alg).toBe("RS256");
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  const iat = Math.floor(Date.now() / 1000);
  expect(claims).toEqual({ iss: googleKey.client_email, aud: url, iat, exp: iat + 3600,
    scope: "https://www.googleapis.com/auth/firebase.messaging" });
  expect(verify("sha256", Buffer.from(header + "." + payload), rsa.publicKey, Buffer.from(signature, "base64url"))).toBe(true);
  expect(fcm).toHaveBeenCalledTimes(2);
  await advance(55 * 60_000 - 5000);
  publish(2);
  await advance(1);
  expect(oauth).toHaveBeenCalledOnce();
  await advance(4999);
  expect(oauth).toHaveBeenCalledTimes(2);
});

it("resumes an interrupted grant after a Google reload without moving the original deadline", async () => {
  const { phone, call, publish, engine, oauth, fcm } = setup(null, true);
  await call(phone, "push.register", google);
  oauth.mockImplementationOnce((_url, _headers, _body, _allowed, signal) => new Promise(resolve => {
    signal.addEventListener("abort", () => resolve({ status: 0 }));
  }));
  publish(1);
  await advance(5000);
  engine.push.reload("google");
  await advance(1000);
  expect(oauth).toHaveBeenCalledTimes(2);
  expect(fcm).toHaveBeenCalledOnce();
});

it("refreshes only once on repeated 401 and drops the last rejected token", async () => {
  const { phone, call, publish, oauth, fcm } = setup(null, true);
  await call(phone, "push.register", google);
  fcm.mockResolvedValue({ status: 401 });
  publish(1);
  await advance(130_000);
  expect(oauth).toHaveBeenCalledTimes(2);
  expect(fcm).toHaveBeenCalledTimes(2);
  expect(fcm.mock.calls[0][1].authorization).not.toBe(fcm.mock.calls[1][1].authorization);
  fcm.mockResolvedValue({ status: 200 });
  publish(2);
  await advance(5000);
  expect(oauth).toHaveBeenCalledTimes(3);
});

it("keeps the replacement registration after a late Google rejection and retries a lost answer", async () => {
  const { phone, call, publish, fcm, store } = setup(null, true);
  await call(phone, "push.register", google);
  const pending = Promise.withResolvers<Awaited<ReturnType<GooglePost>>>();
  fcm.mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error());
  publish(1);
  await advance(5000);
  const next = { ...google, token: crypto.randomUUID() };
  await call(phone, "push.register", next);
  pending.resolve({ status: 404, data: { error: { details: [{ errorCode: "UNREGISTERED" }] } } });
  await advance(10_999);
  expect(fcm).toHaveBeenCalledTimes(2);
  expect(store.pushTargets()).toHaveLength(1);
  await advance(1);
  expect(JSON.parse(fcm.mock.calls[2][2]).message.token).toBe(next.token);
});

it.each([
  [404, { errorCode: "UNREGISTERED" }, 0],
  [403, { errorCode: "SENDER_ID_MISMATCH" }, 0],
  [400, { fieldViolations: [{ field: "message.token" }] }, 0],
  [400, { fieldViolations: [{ field: "message.data" }] }, 1],
  [403, {}, 1],
] as const)("only forgets a bad Google registration on %i with %o", async (status, detail, left) => {
  const { phone, call, publish, store, fcm } = setup(null, true);
  await call(phone, "push.register", google);
  fcm.mockResolvedValue({ status, data: { error: { details: [detail] } } });
  publish(1);
  await advance(5000);
  expect(store.pushTargets()).toHaveLength(left);
});

it("honours Retry-After within the deadline and does not retry a late answer", async () => {
  const { phone, call, publish, fcm } = setup(null, true);
  await call(phone, "push.register", google);
  fcm.mockResolvedValueOnce({ status: 429, retryAfter: "12" }).mockResolvedValue({ status: 503, retryAfter: "120" });
  publish(1);
  await advance(16_999);
  expect(fcm).toHaveBeenCalledOnce();
  await advance(1);
  expect(fcm).toHaveBeenCalledTimes(2);
  await advance(130_000);
  expect(fcm).toHaveBeenCalledTimes(2);
});

it("keeps client projects off Google and rechecks after OAuth and again at the socket", async () => {
  const { phone, call, store, directory, publish, fcm, oauth } = setup(null, true);
  store.setPhoneRights(phone, ["clients", "chat"]);
  await call(phone, "push.register", google);
  const client = join(directory, "Documents", "projects", "upwork", "private");
  mkdirSync(client, { recursive: true });
  publish(1, "turn-1", client);
  await advance(5000);
  expect(oauth).not.toHaveBeenCalled();
  const gate = Promise.withResolvers<ReturnType<typeof grant>>();
  oauth.mockReturnValueOnce(gate.promise);
  publish(2);
  await advance(5000);
  expect(oauth).toHaveBeenCalledOnce();
  publish(3);
  gate.resolve(grant());
  await advance(1);
  expect(fcm).not.toHaveBeenCalled();
  fcm.mockReturnValueOnce(new Promise(() => {}));
  await advance(5000);
  const allowed = fcm.mock.calls[0][3];
  expect(allowed()).toBe(true);
  store.setPhoneRights(phone, []);
  expect(allowed()).toBe(false);
});

it("offers push only to phones with a configured sender and registers only the caller", async () => {
  const { phone, store, call } = setup();
  expect((await call(phone, "environment.describe")).result.capabilities).toContain("push");
  expect((await call(null, "environment.describe")).result.capabilities).not.toContain("push");
  for (const method of ["push.register", "push.unregister"]) {
    expect((await call(null, method, registration)).status).toBe(403);
  }
  for (const token of [null, [registration.token], "a".repeat(31), "b".repeat(201), "g".repeat(32), registration.token + "\n"]) {
    const answer = await call(phone, "push.register", { ...registration, token });
    expect(answer.status).toBe(400);
    expect(JSON.stringify(answer)).not.toContain(registration.token);
  }
  expect((await call(phone, "push.register", { ...registration, environment: "sandbox" })).status).toBe(400);
  for (const token of ["A".repeat(32), "b".repeat(200), registration.token]) {
    expect(await call(phone, "push.register", { ...registration, token })).toEqual({ status: 200, result: { ok: true } });
  }
  expect(store.pushTargets()).toHaveLength(1);
  expect(JSON.stringify([store.devices(), store.phone({ id: phone })])).not.toContain(registration.token);
  expect(await call(phone, "push.unregister")).toEqual({ status: 200, result: { ok: true } });
  expect(store.pushTargets()).toEqual([]);
});

it("waits five seconds for the exact window request, then sends only ids and generic text", async () => {
  const { call, phone, publish, sender, store, cwd } = setup();
  await call(phone, "push.register", registration);
  publish(7);
  await advance(4999);
  expect(sender.send).not.toHaveBeenCalled();
  publish(7, "turn-1", cwd, "streaming again");
  await advance(1);
  expect(sender.send).toHaveBeenCalledOnce();
  const [origin, headers, body] = sender.send.mock.calls[0];
  expect(origin).toBe("https://api.sandbox.push.apple.com");
  expect(headers).toMatchObject({
    ":method": "POST", ":path": "/3/device/" + registration.token, "apns-topic": config.topic,
    "apns-push-type": "alert", "apns-priority": "10", "apns-expiration": String(Math.floor(Date.now() / 1000) + 3600),
    "apns-collapse-id": expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  const ids = { m: store.environmentId, s: "node:n1:chat", r: "turn-1", q: 7 };
  expect(JSON.parse(body)).toEqual({ ...ids, aps: { alert: { body: "A chat needs you" },
    sound: "default", "mutable-content": 1, "thread-id": expect.stringMatching(/^[a-f0-9]{64}$/) } });
  publish();
  await advance(6000);
  expect(sender.send).toHaveBeenCalledTimes(2);
  const [, doneHeaders, done] = sender.send.mock.calls[1];
  expect(doneHeaders).toMatchObject({ "apns-push-type": "background", "apns-priority": "5",
    "apns-collapse-id": headers["apns-collapse-id"] });
  expect(JSON.parse(done)).toEqual({ ...ids, done: true, aps: { "content-available": 1 } });
  const bytes = Buffer.from(JSON.stringify(sender.send.mock.calls));
  for (const secret of [title, line, question, projectName, cwd, "PrivateFolder", machineName, "streaming again", "PRIVATE KEY"]) {
    expect(bytes.includes(secret)).toBe(false);
  }
});

it.each([null, '{"key":"secret-marker"', JSON.stringify({ ...config, key: "secret-marker" })])(
  "disables push on missing or unreadable configuration and reports damage only once", async file => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { path, call, phone, engine, sender, publish } = setup(file);
    writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
    expect((await call(phone, "environment.describe")).result.capabilities).not.toContain("push");
    expect((await call(phone, "push.register", registration)).status).toBe(400);
    publish(1);
    await advance(6000);
    expect(sender.send).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(file === null ? 0 : 1);
    expect(JSON.stringify(log.mock.calls)).not.toContain("secret-marker");
    engine.push.reload();
    expect((await call(phone, "environment.describe")).result.capabilities).toContain("push");
  },
);

it("push-setup installs only a P-256 private key and prints only the key id and topic", () => {
  const directory = temporary();
  const source = join(directory, "AuthKey.p8");
  const run = () => execFileSync(process.execPath, [resolve("build/host/monocode-host.mjs"), "push-setup",
    "--data-dir", directory, "--key", source, "--key-id", config.keyId, "--team-id", config.teamId, "--topic", config.topic],
  { encoding: "utf8", stdio: "pipe" });
  writeFileSync(source, key);
  expect(JSON.parse(run())).toEqual({ keyId: config.keyId, topic: config.topic });
  expect(readFileSync(source, "utf8")).toBe(key);
  const path = join(directory, "push.json");
  if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  for (const bad of ["secret-marker", publicKey.export({ format: "pem", type: "spki" }),
    generateKeyPairSync("ec", { namedCurve: "secp384r1" }).privateKey.export({ format: "pem", type: "pkcs8" })]) {
    writeFileSync(source, bad);
    expect(run).toThrow(/P-256/);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(config);
  }
});

it("signs the APNs JWT and reuses it for 45 minutes", async () => {
  const { call, phone, sender, publish } = setup();
  await call(phone, "push.register", { ...registration, environment: "production" });
  publish(1);
  await advance(5000);
  const [origin, headers] = sender.send.mock.calls[0];
  expect(origin).toBe("https://api.push.apple.com");
  const [scheme, jwt] = headers.authorization.split(" ");
  expect(scheme).toBe("bearer");
  const [head, claims, signature] = jwt.split(".");
  const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString());
  expect(decode(head)).toEqual({ alg: "ES256", kid: config.keyId });
  expect(decode(claims)).toEqual({ iss: config.teamId, iat: Math.floor(Date.now() / 1000) });
  expect(verify("sha256", Buffer.from(head + "." + claims),
    { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"))).toBe(true);
  publish(2);
  await advance(5000);
  expect(sender.send.mock.calls.at(-1)![1].authorization).toBe(headers.authorization);
  await advance(45 * 60_000);
  publish(3);
  await advance(5000);
  expect(sender.send.mock.calls.at(-1)![1].authorization).not.toBe(headers.authorization);
});

it("follows engine approvals and subsequent questions in the same run without list scans", async () => {
  const { phone, call, local, sender, engine, store } = setup();
  await call(phone, "push.register", registration);
  const { sessionId, emit } = await local();
  const runId = engine.session(sessionId)!.runId;
  const reads = [vi.spyOn(store, "recentSummaries"), vi.spyOn(engine.mirror, "recentSummaries"), vi.spyOn(store, "pushTargets")];
  for (let i = 0; i < 10; i++) {
    emit({ type: "message.delta", text: line });
    await advance(150);
  }
  for (const read of reads) expect(read).not.toHaveBeenCalled();
  emit({ type: "approval.requested", requestId: 3, title });
  await advance(5000);
  emit({ type: "question.asked", requestId: 4, questions: [
    { id: "a", prompt: question, options: [], multiSelect: false, allowCustom: true },
  ] });
  emit({ type: "approval.resolved", requestId: 3, decision: "allow" });
  await advance(4999);
  expect(sender.send).toHaveBeenCalledTimes(2);
  await advance(1);
  const bodies = sender.send.mock.calls.map(([, , body]) => JSON.parse(body));
  expect(bodies).toMatchObject([{ s: sessionId, r: runId, q: 3 }, { q: 3, done: true }, { s: sessionId, r: runId, q: 4 }]);
  expect(sender.send.mock.calls[0][1]["apns-collapse-id"]).not.toBe(sender.send.mock.calls[2][1]["apns-collapse-id"]);
  emit({ type: "question.resolved", requestId: 4, decision: "skipped" });
  await advance(1);
  expect(JSON.parse(sender.send.mock.calls[3][2])).toMatchObject({ q: 4, done: true });
});

it("drops quick answers and starts a new wait for a replacement run or request", async () => {
  const { phone, call, publish, sender } = setup();
  await call(phone, "push.register", registration);
  publish(1);
  await advance(4999);
  publish();
  await advance(5000);
  publish(2);
  await advance(4000);
  publish(2, "turn-2");
  await advance(4000);
  publish(3, "turn-2");
  await advance(4999);
  expect(sender.send).not.toHaveBeenCalled();
  await advance(1);
  expect(JSON.parse(sender.send.mock.calls[0][2])).toMatchObject({ r: "turn-2", q: 3 });
  publish(3, "turn-2");
  await advance(6000);
  expect(sender.send).toHaveBeenCalledOnce();
});

it("keeps even a phone with client access from alerting on a client project", async () => {
  const { phone, call, store, sender, directory, publish } = setup();
  store.setPhoneRights(phone, ["clients", "chat"]);
  await call(phone, "push.register", registration);
  const client = join(directory, "Documents", "projects", "upwork", "private");
  mkdirSync(client, { recursive: true });
  publish(1, "turn-1", client);
  expect((await call(phone, "chats.list")).result.chats[0].request.requestId).toBe(1);
  await advance(5000);
  expect(sender.send).not.toHaveBeenCalled();
});

it("uses one deadline for a streaming window and has one alert at a time for a request", async () => {
  const { phone, call, engine, store, publish, sender, cwd } = setup();
  await call(phone, "push.register", registration);
  const targets = vi.spyOn(store, "pushTargets");
  const reads = [vi.spyOn(store, "recentSummaries"), vi.spyOn(engine.mirror, "recentSummaries")];
  for (let i = 0; i < 40; i++) {
    publish(9, "turn-1", cwd, line + i);
    await advance(150);
  }
  expect(sender.send).toHaveBeenCalledOnce();
  expect(targets).toHaveBeenCalledOnce();
  for (const read of reads) expect(read).not.toHaveBeenCalled();
  // A window that was out of reach for a while took its alert along. It gets it back with the request.
  publish();
  publish(9);
  await advance(5000);
  expect(sender.send.mock.calls.map(([, headers]) => headers["apns-push-type"])).toEqual(["alert", "background", "alert"]);
});

it("takes an engine approval's alert along when a crash ends its turn", async () => {
  const { engine, phone, call, sender, local, start } = setup();
  await call(phone, "push.register", registration);
  const { sessionId, emit } = await local();
  emit({ type: "approval.requested", requestId: 4, title });
  await advance(5000);
  expect(sender.send).toHaveBeenCalledOnce();
  engine.push.close();
  sender.send.mockClear();
  start();
  await advance(5000);
  expect(sender.send).toHaveBeenCalledOnce();
  expect(JSON.parse(sender.send.mock.calls[0][2])).toMatchObject({ s: sessionId, q: 4, done: true });
});

it("sends to the new token when it changes while connecting to Apple", async () => {
  const { phone, call, sender, publish } = setup();
  await call(phone, "push.register", registration);
  const token = "f".repeat(64);
  sender.send.mockImplementationOnce(async (_origin, _headers, _body, allowed) => {
    await call(phone, "push.register", { ...registration, token });
    return allowed() ? { status: 200 } : undefined;
  });
  publish(9);
  await advance(16_000);
  expect(sender.send.mock.calls.map(([, headers]) => headers[":path"]))
    .toEqual(["/3/device/" + registration.token, "/3/device/" + token]);
});

it("rechecks the live request, registration and rights even after waiting for a connection", async () => {
  const { phone, call, sender, store, publish } = setup();
  store.setPhoneRights(phone, ["chat"]);
  await call(phone, "push.register", registration);
  const gate = Promise.withResolvers<{ status: number }>();
  sender.send.mockReturnValue(gate.promise);
  publish(5);
  await advance(5000);
  const allowed = sender.send.mock.calls[0][3];
  expect(allowed()).toBe(true);
  store.setPhoneRights(phone, []);
  expect(allowed()).toBe(false);
  store.setPhoneRights(phone, ["chat"]);
  publish();
  expect(allowed()).toBe(false);
  publish(6);
  await advance(5000);
  const next = sender.send.mock.calls[1][3];
  await call(phone, "push.unregister");
  expect(next()).toBe(false);
  gate.resolve({ status: 0 });
});

it("clears an in-flight retry and a pending deadline on Engine stop", async () => {
  const { phone, call, sender, local, close, publish } = setup();
  await call(phone, "push.register", registration);
  const { emit } = await local();
  sender.send.mockResolvedValue({ status: 503 });
  publish(1);
  await advance(5000);
  emit({ type: "approval.requested", requestId: 2, title });
  await close();
  expect(vi.getTimerCount()).toBe(0);
  await advance(120_000);
  expect(sender.close).toHaveBeenCalledOnce();
  expect(sender.send).toHaveBeenCalledOnce();
});

it.each(["hidden", "archived", "rights", "removed", "revoked", "unregistered"])(
  "checks access and the current pairing again when %s during the delay", async action => {
    const { phone, call, store, cwd, engine, sender, publish } = setup();
    store.setPhoneRights(phone, ["chat"]);
    await call(phone, "push.register", registration);
    publish(1);
    await advance(4999);
    if (action === "hidden") store.setHiddenFolders([cwd]);
    if (action === "archived") engine.mirror.markArchived("node:n1:p");
    if (action === "rights") store.setPhoneRights(phone, []);
    if (action === "removed") store.removePhone(phone);
    if (action === "revoked") await call(phone, "devices.revokeSelf");
    if (action === "unregistered") await call(phone, "push.unregister");
    await advance(1);
    expect(sender.send).not.toHaveBeenCalled();
    if (["removed", "revoked", "unregistered"].includes(action)) expect(store.pushTargets()).toEqual([]);
  },
);

it.each([2000, 5000])("does not replay a window's waiting request after restarting at %i ms", async ms => {
  const { phone, call, sender, publish, close, start } = setup();
  await call(phone, "push.register", registration);
  publish(1);
  await advance(ms);
  await close();
  expect(sender.close).toHaveBeenCalledOnce();
  sender.send.mockClear();
  const next = start();
  next.publish(1);
  await advance(6000);
  expect(sender.send).not.toHaveBeenCalled();
  next.publish(2);
  await advance(5000);
  const sent = sender.send.mock.calls.map(([, , body]) => JSON.parse(body));
  expect(sent).toMatchObject(ms === 5000 ? [{ q: 1, done: true }, { q: 2 }] : [{ q: 2 }]);
});

it("withdraws an accepted alert after a restart even if the first new publish is already answered", async () => {
  const { phone, call, sender, publish, close, start, pair } = setup();
  await call(phone, "push.register", registration);
  publish(1);
  await advance(5000);
  await call(pair(), "push.register", { ...registration, token: "f".repeat(64) });
  await close();
  sender.send.mockClear();
  const next = start();
  await next.call(phone, "push.register", registration);
  next.publish();
  await advance(5000);
  expect(sender.send).toHaveBeenCalledOnce();
  const [, headers, body] = sender.send.mock.calls[0];
  expect(headers[":path"]).toBe("/3/device/" + registration.token);
  expect(JSON.parse(body)).toMatchObject({ q: 1, done: true });
});

it("does not send a withdrawal to a replacement token", async () => {
  const { phone, call, sender, publish } = setup();
  await call(phone, "push.register", registration);
  publish(1);
  await advance(5000);
  await call(phone, "push.register", { ...registration, token: "d".repeat(64) });
  publish();
  await advance(5000);
  expect(sender.send).toHaveBeenCalledOnce();
});

it.each([{ status: 410 }, { status: 400, reason: "BadDeviceToken" }])(
  "forgets an invalid device token on $status", async response => {
    const { phone, call, store, publish, sender } = setup();
    sender.send.mockResolvedValue(response);
    await call(phone, "push.register", registration);
    publish(1);
    await advance(5000);
    expect(store.pushTargets()).toEqual([]);
    publish(2);
    await advance(5000);
    expect(sender.send).toHaveBeenCalledOnce();
  },
);

it("ignores a late 410 for an older registration", async () => {
  const { phone, call, sender, publish } = setup();
  await call(phone, "push.register", registration);
  const response = Promise.withResolvers<{ status: number }>();
  sender.send.mockReturnValueOnce(response.promise);
  publish(1);
  await advance(5000);
  const token = "b".repeat(64);
  await call(phone, "push.register", { ...registration, token });
  response.resolve({ status: 410 });
  await advance(1);
  publish(2);
  await advance(5000);
  expect(sender.send.mock.calls[1][1][":path"]).toBe("/3/device/" + token);
});

it("sends the waiting question to the new address when Apple refused the old one", async () => {
  const { phone, call, sender, publish } = setup();
  await call(phone, "push.register", registration);
  const response = Promise.withResolvers<{ status: number }>();
  sender.send.mockReturnValueOnce(response.promise);
  publish(1);
  await advance(5000);
  const token = "b".repeat(64);
  await call(phone, "push.register", { ...registration, token });
  response.resolve({ status: 410 });
  await advance(1001);
  expect(sender.send).toHaveBeenCalledTimes(2);
  expect(sender.send.mock.calls[1][1][":path"]).toBe("/3/device/" + token);
});

it("keeps the alert when the same question comes back before a failed withdrawal is retried", async () => {
  const { phone, call, sender, publish } = setup();
  await call(phone, "push.register", registration);
  publish(1);
  await advance(5000);
  sender.send.mockResolvedValueOnce({ status: 503 });
  publish();
  await advance(1);
  expect(sender.send).toHaveBeenCalledTimes(2);
  publish(1);
  await advance(10_000);
  expect(sender.send).toHaveBeenCalledTimes(2);
  publish();
  await advance(1);
  expect(sender.send).toHaveBeenCalledTimes(3);
  expect(JSON.parse(sender.send.mock.calls[2][2]).done).toBe(true);
});

it("rings again when the same question comes back during a slow withdrawal", async () => {
  const { phone, call, sender, publish } = setup();
  await call(phone, "push.register", registration);
  publish(1);
  await advance(5000);
  const response = Promise.withResolvers<{ status: number }>();
  sender.send.mockReturnValueOnce(response.promise);
  publish();
  await advance(1);
  publish(1);
  await advance(6000);
  expect(sender.send).toHaveBeenCalledTimes(2);
  response.resolve({ status: 200 });
  await advance(1);
  expect(sender.send).toHaveBeenCalledTimes(3);
  expect(JSON.parse(sender.send.mock.calls[2][2]).done).toBeUndefined();
});

it("does not ring a new address twice when a slow withdrawal at the old one succeeds", async () => {
  const { phone, call, sender, publish } = setup();
  await call(phone, "push.register", registration);
  publish(1);
  await advance(5000);
  const response = Promise.withResolvers<{ status: number }>();
  sender.send.mockReturnValueOnce(response.promise);
  publish();
  await advance(1);
  const token = "b".repeat(64);
  await call(phone, "push.register", { ...registration, token });
  publish(1);
  await advance(5000);
  expect(sender.send).toHaveBeenCalledTimes(3);
  expect(sender.send.mock.calls[2][1][":path"]).toBe("/3/device/" + token);
  response.resolve({ status: 200 });
  await advance(1);
  expect(sender.send).toHaveBeenCalledTimes(3);
  publish();
  await advance(1);
  expect(JSON.parse(sender.send.mock.calls[3][2]).done).toBe(true);
});

it.each([429, 503])("spaces and limits retries on %i", async status => {
  const { phone, call, sender, publish } = setup();
  sender.send.mockResolvedValue({ status });
  await call(phone, "push.register", registration);
  publish(1);
  await advance(9999);
  expect(sender.send).toHaveBeenCalledOnce();
  await advance(1);
  expect(sender.send).toHaveBeenCalledTimes(2);
  await advance(29_999);
  expect(sender.send).toHaveBeenCalledTimes(2);
  await advance(1);
  expect(sender.send).toHaveBeenCalledTimes(3);
  await advance(120_000);
  expect(sender.send).toHaveBeenCalledTimes(3);
});

it.each(["answered", "removed", "hidden", "stopped"])("cancels a retry when %s", async action => {
  const { call, phone, sender, publish, close, store, cwd } = setup();
  await call(phone, "push.register", registration);
  sender.send.mockResolvedValueOnce({ status: 429 });
  publish(1);
  await advance(5000);
  if (action === "answered") publish();
  if (action === "removed") store.removePhone(phone);
  if (action === "hidden") store.setHiddenFolders([cwd]);
  if (action === "stopped") await close();
  await advance(120_000);
  expect(sender.send).toHaveBeenCalledOnce();
});

it("gives up after two minutes offline without leaking transport errors", async () => {
  const { call, phone, sender, publish } = setup();
  const logs = (["log", "warn", "error", "debug"] as const).map(name => vi.spyOn(console, name).mockImplementation(() => {}));
  sender.send.mockRejectedValue(new Error(registration.token));
  await call(phone, "push.register", registration);
  publish(1);
  for (let i = 0; i < 5; i++) {
    await advance(30_000);
    publish(1);
  }
  expect(sender.send).toHaveBeenCalledTimes(12);
  expect(JSON.stringify(logs.map(log => log.mock.calls))).not.toContain(registration.token);
});

it("withdraws only accepted alerts, including a success received after the answer", async () => {
  const { call, phone, pair, sender, publish } = setup();
  const response = Promise.withResolvers<{ status: number }>();
  const second = "f".repeat(64);
  await call(phone, "push.register", registration);
  await call(pair(), "push.register", { ...registration, token: second });
  sender.send.mockImplementation((_, headers) =>
    headers[":path"].endsWith(second) ? Promise.resolve({ status: 400 }) : response.promise);
  publish(1);
  await advance(5000);
  await call(pair(), "push.register", { ...registration, token: "c".repeat(64) });
  publish();
  await advance(1);
  expect(sender.send).toHaveBeenCalledTimes(2);
  response.resolve({ status: 200 });
  await advance(5000);
  expect(sender.send).toHaveBeenCalledTimes(3);
  const [, headers, body] = sender.send.mock.calls[2];
  expect(headers[":path"]).toBe("/3/device/" + registration.token);
  expect(JSON.parse(body)).toMatchObject({ done: true, q: 1 });
});

it("reuses a real HTTP/2 connection, checks before writing and closes it on stop", async () => {
  const server = createServer();
  const received: string[] = [];
  server.on("stream", (stream, headers) => {
    stream.on("data", data => received.push(data.toString()));
    stream.on("end", () => {
      stream.respond({ ":status": 400 });
      stream.end(JSON.stringify({ reason: headers[":path"] === "/test" ? "BadDeviceToken" : "other" }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const open = vi.fn(() => {
    const client = connect("http://127.0.0.1:" + (server.address() as AddressInfo).port);
    vi.spyOn(client, "setTimeout");
    return client;
  });
  const sender = apnsSender(open);
  try {
    const send = (allowed: boolean) => sender.send("test", { ":method": "POST", ":path": "/test" }, "message", () => allowed);
    await send(false);
    expect(await send(true)).toMatchObject({ status: 400, reason: "BadDeviceToken" });
    await send(true);
    expect(open).toHaveBeenCalledOnce();
    expect(received).toEqual(["message", "message"]);
    const first = open.mock.results[0].value;
    expect(first.setTimeout).toHaveBeenCalledWith(5 * 60_000);
    first.emit("timeout");
    expect(first.destroyed).toBe(true);
    await send(true);
    expect(open).toHaveBeenCalledTimes(2);
  } finally {
    sender.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it("keeps storage failures with the registration secret out of RPC errors", async () => {
  const { phone, store, call } = setup();
  vi.spyOn(store, "registerPush").mockImplementation(() => { throw new Error(registration.token); });
  const answer = await call(phone, "push.register", registration);
  expect(answer.status).toBe(400);
  expect(JSON.stringify(answer)).not.toContain(registration.token);
});

it("uses a continuously paired phone's latest token when it rotates during the wait", async () => {
  const { phone, call, sender, publish } = setup();
  await call(phone, "push.register", registration);
  publish(1);
  await advance(4000);
  const token = "e".repeat(32);
  await call(phone, "push.register", { token, environment: "production" });
  await advance(1000);
  expect(sender.send).toHaveBeenCalledOnce();
  expect(sender.send.mock.calls[0][0]).toBe("https://api.push.apple.com");
  expect(sender.send.mock.calls[0][1][":path"]).toBe("/3/device/" + token);
});

it("does not transfer a delayed alert across removal and re-pairing with the same key", async () => {
  const { store, call, sender, publish } = setup();
  const pair = () => store.usePhoneCode(store.addPhoneCode([]).secret, "same-key", "Phone")!.id;
  const id = pair();
  await call(id, "push.register", registration);
  publish(1);
  await advance(1000);
  store.removePhone(id);
  expect(pair()).toBe(id);
  expect(store.pushTargets()).toEqual([]);
  await call(id, "push.register", registration);
  await advance(5000);
  expect(sender.send).not.toHaveBeenCalled();
});

it("does not accept a malformed mirror request or treat a stale transcript as a new request", async () => {
  const { phone, call, engine, sender, cwd } = setup();
  await call(phone, "push.register", registration);
  const summary = { id: "chat", projectId: "p", cwd, title, harness: "codex",
    status: "running", updatedAt: 1, runId: "turn-2", needsInput: true };
  const publish = (runId: string, pendingQuestion: unknown) => engine.mirror.publish({
    nodeId: "n1", name: machineName, projects: [{ id: "p", cwd, name: projectName }],
    sessions: [{ summary, contentKey: "v1", content: { projectId: "p", runId,
      session: { id: "chat", cwd, blocks: [], pendingQuestion } } }],
  });
  expect(() => publish("turn-2", { requestId: 9 })).not.toThrow();
  publish("turn-1", { requestId: 9, questions: [{ prompt: question }] });
  await advance(5000);
  expect(sender.send).not.toHaveBeenCalled();
});

it("does not push anything for a muted chat, and pushes again once unmuted", async () => {
  const { phone, call, sender, local, engine } = setup();
  await call(phone, "push.register", registration);
  const { sessionId, emit } = await local();
  engine.updateSession(sessionId, { muted: true });
  emit({ type: "approval.requested", requestId: 3, title });
  await advance(5000);
  expect(sender.send).not.toHaveBeenCalled();
  emit({ type: "approval.resolved", requestId: 3, decision: "allow" });
  await advance(1);
  engine.updateSession(sessionId, { muted: false });
  emit({ type: "approval.requested", requestId: 4, title });
  await advance(5000);
  expect(sender.send).toHaveBeenCalledOnce();
});
