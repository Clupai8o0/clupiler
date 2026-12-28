import { execFileSync } from "node:child_process";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:http2";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { SendTurnInput } from "../src/integrations/harness/core/types";
import { HostEngine } from "./engine";
import { apnsSender, type PushSender } from "./push";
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

function setup(file: string | null = JSON.stringify(config)) {
  vi.useFakeTimers();
  const directory = temporary();
  const cwd = join(directory, "PrivateFolder");
  mkdirSync(cwd);
  const path = join(directory, "push.json");
  if (file !== null) writeFileSync(path, file, { mode: 0o600 });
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
    } }, undefined, { pushSender: sender });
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
  return { directory, cwd, path, store, sender, pair, phone: pair(), start, ...start() };
}

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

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
