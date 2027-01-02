// The fake OpenCode: a real process, real HTTP and a real event stream, as the
// app drives OpenCode v1 (`opencode serve`). Contract: tests/fake-agent/README.md.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "bin", "opencode");
const READY = /opencode server listening on (http:\/\/127\.0\.0\.1:\d+)/;

type Event = { type: string; properties: Record<string, any> };
type Server = {
  child: ChildProcess;
  url: string;
  startedMs: number;
  exited: Promise<number | null>;
  output: () => string;
};

const servers: Server[] = [];
const streams: AbortController[] = [];

afterEach(async () => {
  for (const stream of streams.splice(0)) stream.abort();
  for (const server of servers.splice(0)) {
    server.child.kill("SIGKILL");
    await server.exited;
  }
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

async function serve(env: Record<string, string> = {}): Promise<Server> {
  const port = await freePort();
  const began = Date.now();
  const child = spawn(BIN, ["serve", "--hostname=127.0.0.1", `--port=${port}`], {
    env: { ...process.env, FAKE_AGENT_SCENARIO: "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  const url = await new Promise<string>((resolve, reject) => {
    const read = (chunk: Buffer) => {
      output += chunk.toString();
      const match = READY.exec(output);
      if (match) resolve(match[1]);
    };
    child.stdout!.on("data", read);
    child.stderr!.on("data", read);
    child.once("exit", (code) => reject(new Error(`exited ${code} before ready: ${output}`)));
  });
  const server = { child, url, startedMs: Date.now() - began, exited, output: () => output };
  servers.push(server);
  return server;
}

function call(server: Server, method: string, path: string, body?: unknown) {
  return fetch(`${server.url}${path}?directory=%2Frepo`, {
    method,
    headers: { "content-type": "application/json", "x-opencode-directory": "%2Frepo" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function newSession(server: Server): Promise<string> {
  const reply = await call(server, "POST", "/session", { permission: [] });
  expect(reply.status).toBe(200);
  const { id } = (await reply.json()) as { id: string };
  expect(id).toEqual(expect.any(String));
  return id;
}

function prompt(server: Server, session: string, text: string) {
  return call(server, "POST", `/session/${session}/prompt_async`, {
    model: { providerID: "fake", modelID: "fake-model" },
    agent: "build",
    parts: [{ type: "text", text }],
  });
}

/** Opens `GET /event` and collects every event from then on. */
async function events(server: Server): Promise<Event[]> {
  const stop = new AbortController();
  streams.push(stop);
  const reply = await fetch(`${server.url}/event?directory=%2Frepo`, { signal: stop.signal });
  expect(reply.headers.get("content-type")).toContain("text/event-stream");
  const seen: Event[] = [];
  void (async () => {
    const reader = reply.body!.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        pending += decoder.decode(value, { stream: true });
        let cut = pending.indexOf("\n\n");
        while (cut >= 0) {
          for (const line of pending.slice(0, cut).split("\n")) {
            if (line.startsWith("data:")) seen.push(JSON.parse(line.slice(5)));
          }
          pending = pending.slice(cut + 2);
          cut = pending.indexOf("\n\n");
        }
      }
    } catch {
      // The test closed the stream, or the server went away.
    }
  })();
  return seen;
}

async function until(check: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const idle = (event: Event) =>
  event.type === "session.status" && event.properties.status?.type === "idle";
const idles = (seen: Event[]) => seen.filter(idle).length;
const text = (seen: Event[]) =>
  seen
    .filter((event) => event.type === "message.part.delta")
    .map((event) => event.properties.delta)
    .join("");

describe("fake opencode, one-shot commands", () => {
  const run = (...args: string[]) => spawnSync(BIN, args, { encoding: "utf8" });

  it("prints a v1 version the app accepts", () => {
    expect(run("--version").stdout.trim()).toBe("1.19.6");
  });

  it("lists its models the way `models --verbose` does", () => {
    const lines = run("models", "--verbose").stdout.trim().split("\n");
    expect(lines[0]).toBe("fake/fake-model");
    expect(JSON.parse(lines.slice(1).join("\n"))).toMatchObject({
      id: "fake-model",
      name: "Fake OpenCode",
      limit: { context: 200000 },
    });
  });

  it("lists the build and plan agents", () => {
    expect(run("agent", "list").stdout).toMatch(/^build \(primary\)$/m);
    expect(run("agent", "list").stdout).toMatch(/^plan \(primary\)$/m);
  });
});

describe("fake opencode, server", () => {
  it("answers the session calls the app makes, for any session id", async () => {
    const server = await serve();
    const id = await newSession(server);
    for (const session of [id, "ses_from_before_a_restart"]) {
      expect(await (await call(server, "GET", `/session/${session}`)).json()).toEqual({ id: session });
      expect(
        await (await call(server, "PATCH", `/session/${session}`, { permission: [] })).json(),
      ).toEqual({ id: session });
      expect(await (await call(server, "GET", `/session/${session}/message`)).json()).toEqual([]);
    }
    expect((await call(server, "DELETE", `/session/${id}`)).status).toBe(204);
  });

  it("streams a normal turn in the order the app needs, then goes idle once", async () => {
    const server = await serve();
    const session = await newSession(server);
    const seen = await events(server);
    expect((await prompt(server, session, "[[fake:reply]] hi there")).status).toBe(204);
    await until(() => idles(seen) === 1);

    expect(seen.every((event) => event.properties.sessionID === session)).toBe(true);
    const types = seen.map((event) => event.type);
    const firstDelta = types.indexOf("message.part.delta");
    expect(types[0]).toBe("message.updated");
    expect(seen[0].properties.info).toMatchObject({ role: "assistant", sessionID: session });
    expect(types.indexOf("message.part.updated")).toBeLessThan(firstDelta);
    expect(text(seen)).toContain("You said: hi there");
    expect(text(seen)).not.toContain("[[fake:");
    // Context usage rides on the last message update before idle.
    const usage = seen.filter((event) => event.type === "message.updated").at(-1)!;
    expect(usage.properties.info.tokens).toMatchObject({ input: expect.any(Number) });
    expect(idle(seen.at(-1)!)).toBe(true);
    // Every delta names the message and part the earlier events announced.
    const message = seen[0].properties.info.id;
    const part = seen.find((event) => event.type === "message.part.updated")!.properties.part;
    expect(part).toMatchObject({ messageID: message, type: "text", text: "" });
    for (const delta of seen.filter((event) => event.type === "message.part.delta")) {
      expect(delta.properties).toMatchObject({ messageID: message, partID: part.id, field: "text" });
    }
  });

  it("uses new message and part ids every turn", async () => {
    const server = await serve();
    const session = await newSession(server);
    const seen = await events(server);
    await prompt(server, session, "one");
    await until(() => idles(seen) === 1);
    await prompt(server, session, "two");
    await until(() => idles(seen) === 2);
    const ids = seen
      .filter((event) => event.type === "message.part.updated" && event.properties.part.text === "")
      .map((event) => `${event.properties.part.messageID}/${event.properties.part.id}`);
    expect(new Set(ids).size).toBe(2);
  });

  it("keeps a turn's events for a stream that connects after the prompt", async () => {
    const server = await serve();
    const session = await newSession(server);
    expect((await prompt(server, session, "early bird")).status).toBe(204);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const seen = await events(server);
    await until(() => idles(seen) === 1);
    expect(seen[0].type).toBe("message.updated");
    expect(text(seen)).toContain("You said: early bird");
  });

  it("hangs until aborted, then goes idle and answers the abort", async () => {
    const server = await serve();
    const session = await newSession(server);
    const seen = await events(server);
    await prompt(server, session, "[[fake:hang]] stop me");
    await until(() => text(seen).includes("Waiting for interrupt."));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(idles(seen)).toBe(0);
    expect((await call(server, "POST", `/session/${session}/abort`, {})).status).toBe(204);
    await until(() => idles(seen) === 1);
    // The server is still usable: the next turn runs.
    await prompt(server, session, "after the stop");
    await until(() => idles(seen) === 2);
    expect(text(seen)).toContain("You said: after the stop");
  });

  it("answers an abort for a session with no turn running", async () => {
    const server = await serve();
    const session = await newSession(server);
    const seen = await events(server);
    expect((await call(server, "POST", `/session/${session}/abort`, {})).status).toBe(204);
    await new Promise((resolve) => setTimeout(resolve, 200));
    // Nothing late: a stray idle or error would end the app's next turn.
    expect(seen).toEqual([]);
  });

  it("deaf: answers the abort but never goes idle, and dies at once on SIGTERM", async () => {
    const server = await serve();
    const session = await newSession(server);
    const seen = await events(server);
    await prompt(server, session, "[[fake:deaf]] ignore the stop");
    await until(() => text(seen).includes("Waiting for interrupt."));
    expect((await call(server, "POST", `/session/${session}/abort`, {})).status).toBe(204);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(idles(seen)).toBe(0);
    const began = Date.now();
    server.child.kill("SIGTERM");
    await server.exited;
    // The open event stream must not hold the process up.
    expect(Date.now() - began).toBeLessThan(1000);
  });

  it("rejects invalid memory options before starting a turn", async () => {
    const server = await serve();
    const session = await newSession(server);
    for (const options of ["mb=0", "mb=1 grow=4097", "mb=1 secs=-1", "mb=1 grow"]) {
      const response = await prompt(server, session, `[[fake:memory ${options}]]`);
      expect(response.status).toBe(400);
      expect(await response.text()).toMatch(/mb|grow|secs/);
    }
  });

  it("stops a memory hold when its session is deleted", async () => {
    const server = await serve();
    const session = await newSession(server);
    const seen = await events(server);
    await prompt(server, session, "[[fake:memory mb=1]]");
    await until(() => text(seen).includes("Holding 1 MB"));
    expect((await call(server, "DELETE", `/session/${session}`)).status).toBe(204);
    await until(() => idles(seen) === 1, 1500);
    expect(text(seen)).not.toContain("Memory released");
  });

  it("plays the memory scenario", async () => {
    const server = await serve();
    const session = await newSession(server);
    const seen = await events(server);
    await prompt(server, session, "[[fake:memory mb=1 secs=0]]");
    await until(() => idles(seen) === 1);
    expect(text(seen).trim()).toBe("Holding 1 MB\nMemory released");
  });

  it("long: streams for the time asked, then completes", async () => {
    const server = await serve();
    const session = await newSession(server);
    const seen = await events(server);
    const began = Date.now();
    await prompt(server, session, "[[fake:long secs=1]] take a while");
    await until(() => idles(seen) === 1);
    expect(Date.now() - began).toBeGreaterThanOrEqual(900);
    expect(text(seen)).toContain("Streaming step 1.");
    expect(text(seen)).toContain("Long stream completed.");
  });

  it("say: streams exactly the text asked for", async () => {
    const server = await serve();
    const session = await newSession(server);
    const seen = await events(server);
    await prompt(server, session, '[[fake:say text="Exactly this."]] ignored');
    await until(() => idles(seen) === 1);
    expect(text(seen)).toBe("Exactly this.");
  });

  it("takes a prompt during a turn as a steer: one turn, one idle, both answered", async () => {
    const server = await serve();
    const session = await newSession(server);
    const seen = await events(server);
    await prompt(server, session, "[[fake:long secs=1]] first");
    await until(() => text(seen).includes("Streaming step 1."));
    expect((await prompt(server, session, "steered in")).status).toBe(204);
    await until(() => idles(seen) === 1);
    expect(text(seen)).toContain("Long stream completed.");
    expect(text(seen)).toContain("You said: steered in");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(idles(seen)).toBe(1);
  });

  it("crash: streams a little, then the process exits 1", async () => {
    const server = await serve();
    const session = await newSession(server);
    const seen = await events(server);
    await prompt(server, session, "[[fake:crash]] die");
    expect(await server.exited).toBe(1);
    expect(text(seen)).toContain("Before crash.");
    expect(idles(seen)).toBe(0);
    expect(server.output()).toContain("fake-agent: scripted crash");
  });

  it("limit: fails the turn with wording the app reads as a usage limit", async () => {
    const server = await serve();
    const session = await newSession(server);
    const seen = await events(server);
    await prompt(server, session, "[[fake:limit]] over the top");
    await until(() => seen.some((event) => event.type === "session.error"));
    const error = seen.find((event) => event.type === "session.error")!;
    expect(error.properties).toMatchObject({
      sessionID: session,
      error: { data: { message: "Usage limit reached" } },
    });
    // And the next turn is clean: nothing from the failed one arrives late.
    const count = seen.length;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(seen.length - count).toBeLessThanOrEqual(1);
    await prompt(server, session, "after the limit");
    await until(() => text(seen).includes("You said: after the limit"));
    expect(seen.filter((event) => event.type === "session.error")).toHaveLength(1);
  });

  it("answers the text helper plainly, whatever scenario its prompt quotes", async () => {
    const server = await serve();
    const session = await newSession(server);
    const seen = await events(server);
    for (const quoted of ["[[fake:crash]] die", "[[fake:hang]] wait", "[[fake:deaf]] x"]) {
      const reply = await call(server, "POST", `/session/${session}/message`, {
        model: { providerID: "fake", modelID: "fake-model" },
        parts: [{ type: "text", text: `Write a title for: ${quoted}` }],
      });
      expect(reply.status).toBe(200);
      const body = (await reply.json()) as { parts: { type: string; text: string }[] };
      expect(body.parts[0]).toMatchObject({ type: "text" });
      expect(body.parts[0].text.trim().length).toBeGreaterThan(0);
    }
    // The helper call is not a turn: no events for the chat's stream.
    expect(seen).toEqual([]);
  });

  it("slow-start from the environment delays the listening line", async () => {
    const server = await serve({ FAKE_AGENT_SCENARIO: "slow-start secs=1" });
    expect(server.startedMs).toBeGreaterThanOrEqual(900);
    const session = await newSession(server);
    const seen = await events(server);
    await prompt(server, session, "started late");
    await until(() => idles(seen) === 1);
    expect(text(seen)).toContain("You said: started late");
  });

  it("ignores unknown event-less routes with a 404, not a crash", async () => {
    const server = await serve();
    expect((await call(server, "GET", "/no/such/route")).status).toBe(404);
    expect((await call(server, "GET", "/session/ses_x")).status).toBe(200);
  });
});
