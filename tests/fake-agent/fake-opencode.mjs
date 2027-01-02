#!/usr/bin/env node
// Fake OpenCode v1 CLI and HTTP/SSE server for smoke tests.
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import {
  acpReply, acpStream, acpText, argValue, delay, fatal,
  printVersion, scenarioFor, stream, waitForAbort, writeLine,
} from "./scenarios.mjs";

const VERSION = "1.19.6";
const SUPPORTED = new Set(["reply", "say", "long", "memory", "hang", "deaf", "crash", "limit", "slow-start"]);
const args = process.argv.slice(2);

if (args.includes("--version") || args.includes("-v")) {
  printVersion(VERSION);
  process.exit(0);
}
if (args[0] === "models") {
  writeLine("fake/fake-model");
  writeLine(JSON.stringify({ id: "fake-model", name: "Fake OpenCode", limit: { context: 200000 } }));
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "list") {
  writeLine("build (primary)");
  writeLine("plan (primary)");
  process.exit(0);
}
if (args[0] !== "serve") { process.exit(0); }

const sessions = new Map();
const clients = new Set();
const buffered = [];
const sockets = new Set();

function logRequest(method, path, body) {
  if (!process.env.FAKE_AGENT_LOG) { return; }
  try {
    appendFileSync(
      process.env.FAKE_AGENT_LOG,
      `${JSON.stringify({ at: Date.now(), pid: process.pid, method, path, body })}\n`,
    );
  } catch {
    // Logging is optional.
  }
}

function newId(prefix) {
  return `${prefix}_${randomUUID()}`;
}

function getSession(sessionId) {
  let session = sessions.get(sessionId);
  if (!session) {
    session = { id: sessionId, active: null };
    sessions.set(sessionId, session);
  }
  return session;
}

async function readBody(req) {
  const chunks = [];
  try {
    for await (const chunk of req) { chunks.push(chunk); }
    return Buffer.concat(chunks).toString("utf8");
  } catch {
    return "";
  }
}

function parseBody(raw) {
  if (!raw) { return {}; }
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function sendJson(res, status, value) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

function sendEmpty(res, status = 204) {
  res.writeHead(status);
  res.end();
}

function writeSse(res, frame) {
  try {
    res.write(frame);
  } catch {
    clients.delete(res);
  }
}

function emitEvent(type, properties) {
  const frame = `data: ${JSON.stringify({ type, properties })}\n\n`;
  if (clients.size === 0) {
    buffered.push(frame);
    return;
  }
  for (const client of clients) { writeSse(client, frame); }
}

function openStream(res) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  res.flushHeaders();
  clients.add(res);
  const remove = () => clients.delete(res);
  res.on("close", remove);
  res.on("error", remove);
  for (const frame of buffered.splice(0)) { writeSse(res, frame); }
}

function emitIdle(sessionId) {
  emitEvent("session.status", { sessionID: sessionId, status: { type: "idle" } });
}

function chooseScenario(text) {
  try {
    return scenarioFor(text);
  } catch (error) {
    if (error.scenario === "memory") {
      return { error: error.message };
    }
    return { name: "reply", secs: 1, explicit: false, text: "" };
  }
}

function requestFrom(body) {
  const parts = Array.isArray(body?.parts) ? body.parts : [];
  const raw = parts
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
  const text = acpText(raw);
  return { text, scenario: chooseScenario(text) };
}

function makeTurn(request) {
  const controller = new AbortController();
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  return {
    initial: request, controller, signal: controller.signal, steers: [],
    deaf: request.scenario.name === "deaf", done, finish,
  };
}

async function runScenario(session, turn, request) {
  const { signal } = turn.controller;
  const { scenario, text } = request;
  if (scenario.name === "slow-start" && scenario.explicit) { await delay(scenario.secs, signal); }
  const name = SUPPORTED.has(scenario.name) ? scenario.name : "reply";
  if (name === "limit") {
    emitEvent("session.error", {
      sessionID: session.id,
      error: { name: "UnknownError", data: { message: "Usage limit reached" } },
    });
    return "limited";
  }
  const messageID = newId("msg");
  const partID = newId("prt");
  const part = { id: partID, sessionID: session.id, messageID, type: "text", text: "" };
  const info = {
    id: messageID, sessionID: session.id, role: "assistant",
    agent: "build", providerID: "fake", modelID: "fake-model",
  };
  emitEvent("message.updated", { sessionID: session.id, info });
  emitEvent("message.part.updated", { sessionID: session.id, part });

  let full = "";
  const emitDelta = (delta) => {
    full += delta;
    emitEvent("message.part.delta", {
      sessionID: session.id, messageID, partID, field: "text", delta,
    });
  };
  if (name === "crash") {
    emitDelta("Before crash.\n");
    await delay(0.05);
    fatal(new Error("scripted crash"));
    return await waitForAbort(signal);
  }
  if (name === "hang" || name === "deaf") {
    if (name === "deaf") { turn.deaf = true; }
    emitDelta("Waiting for interrupt.\n");
    return await waitForAbort(signal);
  }
  if (name === "long" || name === "memory") {
    await acpStream(scenario, signal, emitDelta);
  } else if (name === "say") {
    if (scenario.text) { await stream(scenario.text, 0.03, signal, emitDelta); }
  } else {
    const echo = acpReply(text);
    await stream(`Fake opencode reply.${echo ? `\n\n${echo}` : ""}`, 0.03, signal, emitDelta);
  }
  signal.throwIfAborted();
  emitEvent("message.part.updated", { sessionID: session.id, part: { ...part, text: full } });
  emitEvent("message.updated", {
    sessionID: session.id,
    info: { ...info, tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } },
  });
  return "completed";
}

async function runTurn(session, turn) {
  const { signal } = turn.controller;
  let limited = false;
  try {
    let outcome = await runScenario(session, turn, turn.initial);
    if (outcome === "limited") { limited = true; }
    while (!limited && !signal.aborted && turn.steers.length > 0) {
      outcome = await runScenario(session, turn, turn.steers.shift());
      if (outcome === "limited") { limited = true; }
    }
  } catch (error) {
    if (!signal.aborted) {
      emitEvent("session.error", {
        sessionID: session.id,
        error: { name: "UnknownError", data: { message: error?.message ?? String(error) } },
      });
    }
  }
  emitIdle(session.id);
  if (session.active === turn) { session.active = null; }
  turn.finish();
}

function startPrompt(session, request, res) {
  if (session.active) {
    session.active.steers.push(request);
    sendEmpty(res, 204);
    return;
  }
  const turn = makeTurn(request);
  session.active = turn;
  sendEmpty(res, 204);
  setImmediate(() => { void runTurn(session, turn); });
}

function abortSession(session, res) {
  const active = session.active;
  if (active && !active.deaf) {
    active.controller.abort();
    active.done.then(() => sendEmpty(res, 204));
    return;
  }
  sendEmpty(res, 204);
}

async function handle(req, res) {
  const method = req.method ?? "GET";
  let path;
  try {
    path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  } catch {
    return sendJson(res, 400, { error: "Bad request" });
  }
  const body = parseBody(await readBody(req));
  logRequest(method, path, body);

  if (method === "GET" && path === "/event") {
    openStream(res);
    return;
  }
  if (method === "POST" && path === "/session") {
    const sessionId = newId("ses");
    getSession(sessionId);
    return sendJson(res, 200, { id: sessionId });
  }
  const match = /^\/session\/([^/]+)(?:\/([^/]+))?$/.exec(path);
  if (!match) { return sendJson(res, 404, { error: "Not found" }); }
  let sessionId;
  try {
    sessionId = decodeURIComponent(match[1]);
  } catch {
    return sendJson(res, 404, { error: "Not found" });
  }
  const action = match[2];

  if (!action) {
    if (method === "GET" || method === "PATCH") {
      getSession(sessionId);
      return sendJson(res, 200, { id: sessionId });
    }
    if (method === "DELETE") {
      const turn = sessions.get(sessionId)?.active;
      sessions.delete(sessionId);
      if (turn) {
        turn.controller.abort();
        await turn.done;
      }
      return sendEmpty(res, 204);
    }
    return sendJson(res, 404, { error: "Not found" });
  }
  if (action === "message") {
    if (method === "GET") { return sendJson(res, 200, []); }
    if (method === "POST") {
      return sendJson(res, 200, { info: {}, parts: [{ type: "text", text: "Fake title" }] });
    }
  } else if (method === "POST" && action === "prompt_async") {
    const request = requestFrom(body);
    if (request.scenario.error) {
      return sendJson(res, 400, { error: request.scenario.error });
    }
    startPrompt(getSession(sessionId), request, res);
    return;
  } else if (method === "POST" && action === "abort") {
    abortSession(getSession(sessionId), res);
    return;
  }
  return sendJson(res, 404, { error: "Not found" });
}

async function startServer() {
  const hostname = argValue(args, "--hostname", "127.0.0.1");
  const port = Number(argValue(args, "--port", "4096"));
  let startup;
  try {
    startup = scenarioFor();
  } catch {
    startup = { name: "reply" };
  }
  if (startup.name === "slow-start") { await delay(startup.secs ?? 1); }

  const server = createServer((req, res) => {
    void handle(req, res).catch((error) => {
      try {
        sendJson(res, 500, { error: error?.message ?? "Internal error" });
      } catch {
        // Response already sent or socket closed.
      }
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, hostname, () => resolve());
  });
  const stop = () => {
    for (const socket of sockets) { socket.destroy(); }
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  writeLine(`opencode server listening on http://${hostname}:${port}`);
}

await startServer();
