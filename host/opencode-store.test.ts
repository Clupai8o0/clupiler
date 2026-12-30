import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { openCodeSecrets, openCodeState } from "./opencode-store";

const roots: string[] = [];

function fixture() {
  const HOME = mkdtempSync(join(tmpdir(), "monocode-opencode-"));
  roots.push(HOME);
  const env = { HOME, XDG_CONFIG_HOME: join(HOME, "settings"), XDG_DATA_HOME: join(HOME, "data") };
  const config = join(env.XDG_CONFIG_HOME, "opencode");
  const data = join(env.XDG_DATA_HOME, "opencode");
  mkdirSync(config, { recursive: true });
  mkdirSync(data, { recursive: true });
  return { env, config, auth: join(data, "auth.json") };
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

it("matches the desktop stamp and ignores token refreshes and object order", async () => {
  const { env, config, auth } = fixture();
  const a = { type: "api", key: "first", metadata: { z: "two", a: "one" } };
  const b = { type: "oauth", accountId: "person", access: "old", refresh: "older", expires: 1 };
  const c = { type: "wellknown", key: "id", token: "token" };
  const stamp = async () => (await openCodeState(env)).stamp;
  writeFileSync(auth, JSON.stringify({ c, b, a }));
  writeFileSync(join(config, "opencode.json"), '{"provider":{"a":{"name":"Alpha"}}}');
  const first = await stamp();
  expect(first).toBe("f7663a1d8ddff016339fb235aee33477ca71ddddb08da423d6d3c15c328fec5d");
  writeFileSync(auth, JSON.stringify({
    a: { ...a, metadata: { a: "one", z: "two" } },
    b: { ...b, access: "new", refresh: "newer", expires: 2 },
    c,
  }, null, 2));
  expect(await stamp()).toBe(first);
  for (const changed of [
    { a: { ...a, key: "second" } },
    { a: { ...a, metadata: { a: "one" } } },
    { b: { ...b, accountId: "another" } },
    { c: { ...c, token: "replacement" } },
    { c: { ...c, key: "other" } },
  ]) {
    writeFileSync(auth, JSON.stringify({ a, b, c, ...changed }));
    expect(await stamp()).not.toBe(first);
  }
});

it("hashes all three raw config files and reads names only from strict OpenCode JSON", async () => {
  const { env, config } = fixture();
  let state = await openCodeState(env);
  for (const [file, text] of [
    ["config.json", '{"provider":{"ignored":{"name":"Ignored"}}}'],
    ["opencode.json", '{"provider":{"a":{"name":"First"},"b":{"name":42}}}'],
    ["opencode.jsonc", '{"providers":{"a":{"name":"Skipped"}}} // comment'],
  ]) {
    writeFileSync(join(config, file), text);
    const next = await openCodeState(env);
    expect(next.stamp).not.toBe(state.stamp);
    state = next;
  }
  expect(state.names).toEqual({ a: "First" });
  writeFileSync(join(config, "opencode.jsonc"), '{"providers":{"a":{"name":"Last"},"b":{"name":"Second"}}}');
  expect((await openCodeState(env)).names).toEqual({ a: "Last", b: "Second" });
});

it("uses HOME defaults and collects only stored credentials", async () => {
  const { env: { HOME } } = fixture();
  const data = join(HOME, ".local", "share", "opencode");
  const config = join(HOME, ".config", "opencode");
  mkdirSync(data, { recursive: true });
  mkdirSync(config, { recursive: true });
  writeFileSync(join(data, "auth.json"), JSON.stringify({
    api: { type: "api", key: "key", metadata: { name: "ignore" } },
    known: { type: "wellknown", key: "known", token: "token" },
    login: { type: "oauth", access: "access", refresh: "refresh", accountId: "ignore" },
    bad: null,
  }));
  writeFileSync(join(config, "opencode.json"), '{"provider":{"a":{"name":"Home"}}}');
  expect((await openCodeState({ HOME })).names).toEqual({ a: "Home" });
  expect(await openCodeSecrets({ HOME })).toEqual(["key", "known", "token", "access", "refresh"]);
});

it("hashes non-object auth as bytes and distinguishes missing from unknown credentials", async () => {
  const { env, auth } = fixture();
  const stamps = new Set<string>();
  for (const raw of [undefined, "", "[]", "[ ]", "{", Buffer.of(0xff), Buffer.of(0xfe)]) {
    if (raw !== undefined) {
      writeFileSync(auth, raw);
    }
    stamps.add((await openCodeState(env)).stamp);
    expect(await openCodeSecrets(env)).toEqual(raw === undefined ? [] : undefined);
  }
  expect(stamps.size).toBe(6);
  writeFileSync(auth, "{}");
  expect(await openCodeSecrets(env)).toEqual([]);
  rmSync(auth);
  mkdirSync(auth);
  expect(await openCodeSecrets(env)).toBeUndefined();
});

it("treats failed, oversized, malformed and timed out v2 lookups as unknown", async () => {
  const value = { key: "abc", refresh: "fresh", access: "login", token: "ignore", metadata: { region: "east" } };
  const body = JSON.stringify({ data: [{ id: "id", integrationID: "vendor", value }] });
  const invalid = [
    body + " ".repeat(1024 * 1024), "{", "{}", '{"data":{}}', '{"data":[{}]}',
    '{"data":[{"value":{"key":123}}]}', '{"data":[{"value":{}}]}',
  ];
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push([request.method, request.url, request.headers.authorization].join(" "));
    const index = requests.length - 1;
    const status = [200, 302, 401, 200][index] ?? 200;
    response.writeHead(status, { Location: "/redirect" });
    if (index === 4 + invalid.length) {
      response.write('{"data":');
      return;
    }
    response.end([body, body, body, '{"data":[]}', ...invalid][index]);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("No server address");
    }
    const url = new URL("http://127.0.0.1:" + address.port + "/api/events?name=a");
    const read = () => openCodeSecrets({}, url, { Authorization: "Bearer fixture" });
    expect(await read()).toEqual(["abc", "login", "fresh"]);
    expect(await read()).toBeUndefined();
    expect(await read()).toBeUndefined();
    expect(await read()).toEqual([]);
    for (let i = 0; i <= invalid.length; i++) {
      expect(await read()).toBeUndefined();
    }
    expect(requests).toEqual(Array(5 + invalid.length).fill("GET /api/credential Bearer fixture"));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
