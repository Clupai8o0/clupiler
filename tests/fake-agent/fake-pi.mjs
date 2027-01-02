#!/usr/bin/env node
// Fake Pi and OMP CLIs (`--mode rpc` NDJSON wire) for tests and agent-set smokes.
import { createHash } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import {
  acpReply,
  acpStream,
  argValue,
  delay,
  fatal,
  longStream,
  printVersion,
  scenarioFor,
  stream,
  uniqueId,
  userText,
  waitForAbort,
  writeLine,
} from "./scenarios.mjs";

const CONTEXT_WINDOW = 200000;
const VALUE_FLAGS = new Set([
  "--mode",
  "--tools",
  "--model",
  "--session",
  "--resume",
]);
const USAGE_END = {
  role: "assistant",
  usage: {
    input: 100,
    output: 20,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 120,
  },
};

const wireStarted = performance.now();

function logLine(dir, line) {
  if (process.env.FAKE_AGENT_LOG) {
    appendFileSync(
      process.env.FAKE_AGENT_LOG,
      `${JSON.stringify({ t: Math.floor(performance.now() - wireStarted), at: Date.now(), pid: process.pid, dir, line })}\n`,
    );
  }
}

function emitEvent(frame) {
  const line = JSON.stringify(frame);
  logLine("out", line);
  process.stdout.write(`${line}\n`);
}

function respond(id, command, { success = true, data, error } = {}) {
  const frame = {
    type: "response",
    id,
    command,
    success: success && !error,
  };
  if (data !== undefined) frame.data = data;
  if (error) {
    frame.success = false;
    frame.error = error;
  }
  emitEvent(frame);
}

function resolveFlavor() {
  const env = process.env.FAKE_PI_FLAVOR?.trim().toLowerCase();
  if (env === "pi" || env === "omp") return env;
  const base = basename(process.argv[1] ?? "").toLowerCase();
  if (base === "pi" || base === "omp") return base;
  return "pi";
}

function flavorLabel(flavor) {
  return flavor === "omp" ? "Fake omp" : "Fake Pi";
}

function homeDir() {
  return process.env.FAKE_AGENT_HOME || join(tmpdir(), "fake-agent");
}

function sessionPath(flavor, sessionId) {
  const key = createHash("sha256").update(sessionId).digest("hex");
  return join(homeDir(), flavor, `${key}.messages.json`);
}

function loadMessages(flavor, sessionId) {
  try {
    const parsed = JSON.parse(readFileSync(sessionPath(flavor, sessionId), "utf8"));
    return Array.isArray(parsed.messages) ? parsed.messages : [];
  } catch {
    return [];
  }
}

function saveMessages(flavor, sessionId, messages) {
  const path = sessionPath(flavor, sessionId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ sessionId, messages })}\n`);
}

function addUserMessage(flavor, sessionId, text, messages) {
  const entryId = uniqueId("entry");
  messages.push({ entryId, text });
  saveMessages(flavor, sessionId, messages);
  return entryId;
}

function missingSessions() {
  return (process.env.FAKE_PI_MISSING ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function emitDelta(delta) {
  emitEvent({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta },
  });
}

function effectiveScenario(message) {
  const scenario = scenarioFor(message);
  if (scenario.name === "slow-start" && !scenario.explicit) {
    return { ...scenario, name: "reply" };
  }
  return scenario;
}

function steerText(message) {
  const text = `Steered: ${message}\n`;
  emitDelta(text);
  return text;
}

const flavor = resolveFlavor();
const args = process.argv.slice(2);

if (args.includes("--version") || args.includes("-v")) {
  printVersion("0.0.1");
  process.exit(0);
}

if (args.includes("--help") || args.includes("-h")) {
  const lines =
    flavor === "pi"
      ? [
          "pi-coding-agent fake CLI",
          "Usage: pi --mode rpc [--session ID] [--model provider/id]",
          "       pi --mode rpc --no-session --no-extensions ...",
        ]
      : [
          "omp fake CLI",
          "Usage: omp --mode rpc [--resume ID] [--model provider/id]",
        ];
  for (const line of lines) writeLine(line);
  process.exit(0);
}

if (argValue(args, "--mode") !== "rpc") {
  fatal(new Error("This fake only supports --mode rpc"));
}

// Accept launch flags; ignore unknown ones.
for (let i = 0; i < args.length; i++) {
  if (VALUE_FLAGS.has(args[i])) i += 1;
}

const noSession = args.includes("--no-session");
const resumeId =
  argValue(args, "--session")?.trim() || argValue(args, "--resume")?.trim();
let sessionId = resumeId || uniqueId("ses");
const messages = resumeId ? loadMessages(flavor, sessionId) : [];

let fastModeEnabled = false;
let lastAssistantText = "";
let activeTurn = null;
let firstGetState = true;

const startupScenario = scenarioFor();
const startupHold =
  startupScenario.name === "slow-start" ? delay(startupScenario.secs) : null;

async function runTurn(turn) {
  const { signal } = turn.controller;
  const scenario = turn.scenario;
  let assembled = "";
  const send = (text) => {
    assembled += text;
    emitDelta(text);
  };

  try {
    if (scenario.name === "limit") {
      signal.throwIfAborted();
      emitEvent({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: "Usage limit reached",
        },
      });
      emitEvent({ type: "agent_end", willRetry: false });
      lastAssistantText = "";
      return;
    }

    if (scenario.name === "crash") {
      await stream("Before crash.\n", 0.05, signal, send);
      fatal(new Error("scripted crash"));
      await waitForAbort(signal);
    }

    if (scenario.name === "say") {
      await stream(scenario.text, scenario.secs, signal, send);
    } else if (scenario.name === "long") {
      await longStream(scenario.secs, signal, send);
      signal.throwIfAborted();
      send("Long stream completed.\n");
    } else if (["hang", "deaf", "memory"].includes(scenario.name)) {
      await acpStream(scenario, signal, send);
    } else {
      const echo = acpReply(turn.message);
      const body = `Fake ${flavor} reply.${echo ? `\n${echo}` : ""}\n`;
      await stream(body, 0.03, signal, send);
    }

    signal.throwIfAborted();
    emitEvent({ type: "message_end", message: { ...USAGE_END } });
    emitEvent({ type: "agent_end", willRetry: false });
    lastAssistantText = assembled;
  } catch {
    if (signal.aborted && turn.deaf) return;
    if (signal.aborted) {
      emitEvent({ type: "agent_end", willRetry: false });
      return;
    }
    throw new Error("turn failed");
  } finally {
    if (activeTurn === turn) activeTurn = null;
  }
}

function beginTurn(message, scenario) {
  const controller = new AbortController();
  const turn = {
    message,
    scenario,
    controller,
    deaf: scenario.name === "deaf",
  };
  activeTurn = turn;
  void runTurn(turn).catch(fatal);
}

async function handleFrame(frame) {
  const type = frame.type;
  const id = typeof frame.id === "string" ? frame.id : undefined;
  if (!type || !id) return;

  if (type === "get_state") {
    if (firstGetState && startupHold) {
      await startupHold;
    }
    firstGetState = false;
    if (resumeId && missingSessions().includes(sessionId)) {
      respond(id, type, {
        success: false,
        error: `Session not found: ${sessionId}`,
      });
      return;
    }
    respond(id, type, {
      data: {
        sessionId,
        model: {
          provider: "fake",
          id: "fake-model",
          contextWindow: CONTEXT_WINDOW,
        },
      },
    });
    return;
  }

  if (type === "get_available_models") {
    respond(id, type, {
      data: {
        models: [
          {
            provider: "fake",
            id: "fake-model",
            name: flavorLabel(flavor),
            reasoning: true,
            contextWindow: CONTEXT_WINDOW,
          },
        ],
      },
    });
    return;
  }

  if (type === "set_model") {
    respond(id, type, { data: { contextWindow: CONTEXT_WINDOW } });
    return;
  }

  if (type === "set_thinking_level") {
    respond(id, type, {});
    return;
  }

  if (type === "set_fast_mode") {
    fastModeEnabled = frame.enabled === true;
    respond(id, type, { data: { enabled: fastModeEnabled } });
    return;
  }

  if (type === "get_commands" || type === "get_available_commands") {
    respond(id, type, { data: { commands: [] } });
    return;
  }

  if (type === "new_session") {
    sessionId = uniqueId("ses");
    messages.length = 0;
    if (!noSession) saveMessages(flavor, sessionId, messages);
    respond(id, type, {});
    return;
  }

  if (type === "get_last_assistant_text") {
    respond(id, type, { data: { text: lastAssistantText } });
    return;
  }

  if (type === "get_session_stats") {
    respond(id, type, {
      data: {
        contextUsage: { tokens: 1200, contextWindow: CONTEXT_WINDOW },
      },
    });
    return;
  }

  if (type === "compact") {
    await delay(0.05);
    respond(id, type, { data: { estimatedTokensAfter: 600 } });
    return;
  }

  if (type === "get_fork_messages") {
    respond(id, type, { data: { messages: [...messages] } });
    return;
  }

  if (type === "fork") {
    respond(id, type, { data: { cancelled: false } });
    return;
  }

  if (type === "abort") {
    if (!activeTurn) {
      respond(id, type, {});
      return;
    }
    if (activeTurn.deaf) return;
    activeTurn.controller.abort();
    respond(id, type, {});
    return;
  }

  if (type === "steer") {
    const turn = activeTurn;
    const message = userText(frame.message ?? "");
    if (!turn || turn.deaf) {
      respond(id, type, { success: false, error: "No active turn" });
      return;
    }
    respond(id, type, {});
    const steered = steerText(message);
    lastAssistantText = (lastAssistantText || "") + steered;
    return;
  }

  if (type === "prompt") {
    const message = userText(frame.message ?? "");
    if (
      activeTurn &&
      frame.streamingBehavior === "steer" &&
      !activeTurn.deaf
    ) {
      respond(id, type, {});
      const steered = steerText(message);
      lastAssistantText = (lastAssistantText || "") + steered;
      return;
    }
    // Only one turn can own the abort handle and the end event.
    if (activeTurn) {
      respond(id, type, { success: false, error: "A turn is already running" });
      return;
    }
    const stripped = message.replace(/<(monocode_\w+)>[\s\S]*?<\/\1>/g, "").trim();
    const scenario = effectiveScenario(message);
    if (!noSession && message.trim()) {
      addUserMessage(flavor, sessionId, message.trim(), messages);
    }
    respond(id, type, {});
    beginTurn(stripped, scenario);
    return;
  }

  respond(id, type, {
    success: false,
    error: `Unknown command: ${type}`,
  });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    logLine("in", line);
    return;
  }
  logLine("in", line);
  Promise.resolve(handleFrame(frame)).catch(fatal);
});
