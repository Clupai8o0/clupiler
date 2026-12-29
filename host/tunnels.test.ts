import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { findListeners, tcpListeners, type Listener } from "./sites";
import { Tunnels } from "./tunnels";

const cleanup: (() => void)[] = [];
const place = { cwd: process.cwd(), folders: [] };
const current = () => undefined;
const encode = (value: string) => Buffer.from(value).toString("base64");

afterEach(() => {
  for (const done of cleanup.splice(0)) done();
  vi.useRealTimers();
});

async function setup(accept: (socket: Socket) => void) {
  const sockets = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    accept(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const site: Listener = { port, cwd: place.cwd, name: "test", host: "127.0.0.1" };
  const tunnels = new Tunnels(async () => [{ ...site }]);
  cleanup.push(() => {
    tunnels.closeAll();
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  const { id } = await tunnels.open("one", place, port, current);
  const send = (seq: number, frames: unknown[]) => tunnels.send("one", id, seq, frames, current);
  const read = (from: number, ms = 2000) => tunnels.read("one", id, from, ms, current);
  return { tunnels, port, site, id, send, read };
}

it("replays both halves once, including the last bytes before a half close", async () => {
  let received = "";
  const { read, send, port } = await setup((socket) => {
    socket.on("data", (data) => { received += data; });
    socket.on("end", () => socket.end("reply"));
  });
  const frames = [{ c: 1, open: port, data: encode("hi"), end: true }];
  await Promise.all([send(1, frames), send(1, frames)]);
  await send(1, frames);
  await expect(send(3, [])).rejects.toThrow("sequence");
  let from = 0;
  let reply = "", got = 0;
  for (;;) {
    const next = await read(from);
    expect(next.frames.length).toBeGreaterThan(0);
    expect(await read(from)).toEqual(next);
    from = next.next;
    for (const frame of next.frames) {
      reply += Buffer.from(frame.data ?? "", "base64").toString();
      got += frame.got ?? 0;
    }
    if (next.frames.some((f) => f.end)) break;
  }
  expect(received).toBe("hi");
  expect(reply).toBe("reply");
  expect(got).toBe(2);
});

it("stops at the window while a second connection runs and resets an oversized write", async () => {
  const window = 512 * 1024;
  const { read, send, port } = await setup((socket) => socket.end(Buffer.alloc(2 * window)));
  await send(1, [{ c: 1, open: port }]);
  let from = 0, bytes = 0;
  while (bytes < window) {
    const next = await read(from);
    expect(next.frames.length).toBeGreaterThan(0);
    bytes += next.frames.reduce((n, frame) => n + Buffer.byteLength(frame.data ?? "", "base64"), 0);
    from = next.next;
  }
  expect(bytes).toBe(window);
  expect((await read(from, 20)).frames).toEqual([]);
  await send(2, [{ c: 2, open: port }, { c: 3, open: port, data: Buffer.alloc(window + 1).toString("base64") }]);
  const later: Record<string, unknown>[] = [];
  while (!later.some((frame) => frame.c === 2 && frame.data)) {
    const next = await read(from);
    expect(next.frames.length).toBeGreaterThan(0);
    later.push(...next.frames);
    from = next.next;
  }
  expect(later).toContainEqual({ c: 3, close: true });
  expect(later.some((frame) => frame.c === 1)).toBe(false);
  await send(3, [{ c: 2, close: true }, { c: 1, got: 13 }]);
  expect((await read(from)).frames).toEqual([{ c: 1, data: Buffer.alloc(13).toString("base64") }]);
});

it("checks each new connection, isolates owners and ends waiting reads", async () => {
  const { tunnels, site, read, send, port, id } = await setup(() => {});
  expect(await tunnels.read("two", id, 0, 0, current)).toMatchObject({ ended: true });
  await send(1, [{ c: 1, open: 80 }]);
  expect((await read(0)).frames).toEqual([{ c: 1, close: true }]);
  site.cwd = "/elsewhere";
  await send(2, [{ c: 2, open: port }]);
  expect((await read(1)).frames).toEqual([{ c: 2, close: true }]);
  const waiting = read(2);
  tunnels.close("one", id);
  expect(await waiting).toEqual({ ended: true, next: 2, frames: [] });
});

it("holds both directions if the listener changes hands during connect", async () => {
  let bytes = 0;
  const { tunnels, site, port, read, send } = await setup((socket) => {
    socket.on("data", (data) => { bytes += data.length; });
    socket.end("private");
  });
  vi.spyOn(tunnels, "find").mockResolvedValueOnce([site]).mockResolvedValue([{ ...site, cwd: "/unrelated" }]);
  await send(1, [{ c: 1, open: port, data: encode("request"), end: true }]);
  expect((await read(0)).frames).toEqual([{ c: 1, close: true }]);
  expect(bytes).toBe(0);
});

it("resets failed connects and accepts the next connection after a restart", async () => {
  const { port, read, send, site } = await setup((socket) => socket.end("up"));
  site.host = "::1";
  await send(1, [{ c: 1, open: port }]);
  expect((await read(0)).frames).toEqual([{ c: 1, close: true }]);
  site.host = "127.0.0.1";
  await send(2, [{ c: 2, open: port }]);
  expect((await read(1)).frames[0]).toMatchObject({ c: 2, data: encode("up") });
});

it("goes on with what is open when the computer can't look for sites", async () => {
  const { tunnels, port, read, send } = await setup((socket) => socket.on("data", (data) => socket.write(data)));
  await send(1, [{ c: 1, open: port, data: encode("a") }]);
  let next = 0;
  let first = "";
  while (!first) {
    const answer = await read(next);
    next = answer.next;
    first = answer.frames.map((frame) => frame.data ?? "").join("");
  }
  vi.spyOn(tunnels, "find").mockRejectedValue(new Error("busy"));
  expect(await send(2, [{ c: 1, data: encode("b") }, { c: 2, open: port, data: encode("c") }])).toEqual({});
  const frames: { c: number; data?: string; close?: true }[] = [];
  while (!frames.some((frame) => frame.data)) {
    const answer = await read(next);
    next = answer.next;
    frames.push(...answer.frames);
  }
  expect(frames).toContainEqual({ c: 2, close: true });
  expect(frames.find((frame) => frame.data)).toMatchObject({ c: 1, data: encode("b") });
});

it("keeps the requested port, evicts the least recently used and expires idle tunnels", async () => {
  const rows = Array.from({ length: 40 }, (_, i): Listener =>
    ({ name: "node", port: 3000 + i, host: "::1", cwd: place.cwd }));
  const tunnels = new Tunnels(async () => rows.reverse());
  expect((await tunnels.list(place, current)).sites.map((s) => s.port)).toEqual(
    Array.from({ length: 32 }, (_, i) => 3000 + i));
  const last = await tunnels.open("phone", place, 3039, current);
  expect(last.ports).toContain(3039);
  tunnels.close("phone", last.id);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const open = () => tunnels.open("phone", place, 3031, current);
  const first = await open();
  expect(first.ports).toHaveLength(16);
  expect(first.ports).toContain(3031);
  const second = await open();
  await open();
  vi.advanceTimersByTime(500);
  await tunnels.read("phone", first.id, 0, 0, current);
  await open();
  expect((await tunnels.read("phone", second.id, 0, 0, current)).ended).toBe(true);
  expect(tunnels.devices()).toHaveLength(3);
  vi.advanceTimersByTime(90_000);
  expect(tunnels.devices()).toEqual([]);
});

it("reads Linux TCP tables by family, state, port, uid and inode", () => {
  const table = [
    "0100007F:1435 0 0A", "00000000000000000000000001000000:1388 0 0A",
    "0101A8C0:1436 0 0A", "00000000:0050 0 0A", "00000000:1436 0 01",
    "00000000:2000 0 0A", "00000000:2010 0 0A",
  ].map((item, i) => `  ${i}: ${item} 0:0 0:0 0 ${i === 5 ? 1001 : 1000} 0 ${20 + i} 1`).join("\n");
  expect([...tcpListeners(table, 1000, true)]).toEqual([
    ["20", { port: 5173, host: "127.0.0.1" }], ["21", { port: 5000, host: "::1" }],
    ["26", { port: 8208, host: "127.0.0.1" }],
  ]);
});

it.runIf(process.platform === "darwin")("uses lsof for a real child listener but skips the engine", async () => {
  const { port } = await setup(() => {});
  const child = spawn(process.execPath, ["-e", `
    const s = require('node:net').createServer();
    s.listen(0, '127.0.0.1', () => console.log(s.address().port));
  `]);
  cleanup.push(() => child.kill());
  const childPort = Number((await once(child.stdout, "data"))[0]);
  const rows = await findListeners();
  expect(rows.find((s) => s.port === childPort)).toMatchObject({ host: "127.0.0.1", cwd: place.cwd });
  expect(rows.find((s) => s.port === port)).toBeUndefined();
}, 10_000);
