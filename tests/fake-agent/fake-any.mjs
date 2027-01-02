#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { constants, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { acpReply, acpStream, acpText, scenarioFor, userText } from "./scenarios.mjs";

const args = process.argv.slice(2);
const missing = new Set(args.filter((s) => s.startsWith("--without=")).flatMap((s) => s.slice(10).split(",")));
const has = (feature) => !missing.has(feature);
const legacy = args.includes("--old-models") || !has("config");
const version = Number(args.find((s) => s.startsWith("--version="))?.slice(10) ?? 1);
let signedOut = args.includes("--signed-out");
let sessionId;
let history = [];
let scripted = false;
let model = "small";
let effort = "low";
// "free" writes without asking until it is switched to "careful".
const free = args.includes("--free");
let mode = free ? "free" : "chat";
let fast = false;
let active;
let sequence = 0;
const models = ["large", "small"];
const modes = free ? ["free", "careful", "plan"] : ["chat", "plan"];
const about = { free: "Edits files on its own", careful: "Ask before every tool call" };

function send(frame) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
}

function update(fields) {
  send({ method: "session/update", params: { sessionId, update: fields } });
}

function chunk(text) {
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
}

function select(id, category, currentValue, values) {
  const options = values.map((value) => ({ value, name: value, ...(about[value] && { description: about[value] }) }));
  return { id, category, name: id, type: "select", currentValue, options };
}

function options() {
  const result = [];
  if (has("models") && !legacy) {
    result.push(select("engine", "model", model, models));
  }
  if (has("modes")) {
    result.push(select("operation", "mode", mode, modes));
  }
  result.push(select("depth", "thought_level", effort, model === "large" ? ["low", "high"] : ["low", "medium"]));
  result.push({ id: "turbo", name: "Fast mode", type: "boolean", category: "speed", currentValue: fast });
  return result;
}

function setup() {
  const result = { sessionId };
  if (has("config")) {
    result.configOptions = options();
  }
  if (has("models") && legacy) {
    result.models = { currentModelId: model, availableModels: models.map((modelId) => ({ modelId, name: modelId })) };
  }
  if (has("modes") && !has("config")) {
    result.modes = { currentModeId: mode, availableModes: modes.map((id) => ({ id, name: id, description: about[id] })) };
  }
  return result;
}

function historyFile() {
  if (!/^[a-f0-9-]{36}$/.test(sessionId)) {
    throw new Error("Unknown session");
  }
  mkdirSync(".fake-any", { recursive: true, mode: 0o700 });
  const path = ".fake-any/" + sessionId + ".json";
  if (!lstatSync(".fake-any").isDirectory()) {
    throw new Error("Invalid history directory");
  }
  return path;
}

function save() {
  writeFileSync(historyFile(), JSON.stringify({ history, mode, model, effort, fast, scripted }), {
    mode: 0o600, flag: constants.O_CREAT | constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW,
  });
}

function edit(turn, file) {
  const toolCall = { toolCallId: "edit-" + ++sequence, title: "Edit " + file, kind: "edit", rawInput: { path: file } };
  update({ sessionUpdate: "tool_call", ...toolCall, status: "pending" });
  const finish = (allowed) => {
    if (allowed && !turn.controller.signal.aborted) {
      writeFileSync(file, "Written by fake-any.\n", {
        flag: constants.O_CREAT | constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW,
      });
    }
    update({ sessionUpdate: "tool_call_update", toolCallId: toolCall.toolCallId, status: allowed ? "completed" : "failed" });
  };
  if (mode === "free" || args.includes("--never-asks")) {
    return finish(true);
  }
  turn.permission = args.includes("--text-ids") ? "permission-" + sequence : sequence;
  send({
    id: turn.permission, method: "session/request_permission",
    params: {
      sessionId, toolCall, options: [
        { kind: "allow_once", optionId: "once-yes", name: "Allow" },
        { kind: "reject_once", optionId: "once-no", name: "Deny" },
      ],
    },
  });
  return new Promise((resolve) => { turn.decide = resolve; }).then(finish);
}

async function prompt(turn, blocks) {
  const text = acpText(userText(blocks));
  const { signal } = turn.controller;
  if (args.includes("--crash-mid-turn")) {
    save();
    chunk("Before crash.");
    process.stderr.write("fake-any: scripted crash\n", () => process.exit(1));
    return;
  }
  if (/^out of credit$/i.test(text)) {
    active = undefined;
    send({ id: turn.id, error: { code: -32603, message: "Internal error", data: { details: "Insufficient balance. key=sample" } } });
    return;
  }
  const scenario = scenarioFor(text);
  // Keep the original Echo replies for chats that never use scenarios.
  scripted ||= scenario.explicit;
  if (["hang", "deaf", "long", "memory"].includes(scenario.name)) {
    turn.deaf = scenario.name === "deaf";
    // A quit or forced stop during the very first turn must still be resumable.
    save();
    try {
      await acpStream(scenario, signal, chunk);
    } catch (error) {
      if (!signal.aborted) {
        throw error;
      }
    }
  } else {
    const file = /\bedit\s+([a-z0-9][\w.-]*)(?=\s|$)/i.exec(text)?.[1];
    if (file && !scenario.explicit) {
      await edit(turn, file);
    }
    await delay(10);
    if (!signal.aborted) {
      const reply = /what are you/i.test(text) ? "model=" + model + " effort=" + effort + " mode=" + mode
        : /^recall$/i.test(text) ? "Earlier: " + history.join(", ")
        : scripted ? acpReply(text) : "Echo: " + text;
      const split = Math.ceil(reply.length / 2);
      chunk(reply.slice(0, split));
      await delay(5);
      if (!signal.aborted) {
        chunk(reply.slice(split));
      }
    }
  }
  if (!signal.aborted) {
    history.push(text);
    save();
    update({ sessionUpdate: "usage_update", used: 100, size: 8000, inputTokens: 80, outputTokens: 20 });
  } else if (args.includes("--slow-stop")) {
    chunk("Late output from stopped turn");
    await delay(7000);
  }
  active = undefined;
  send({ id: turn.id, result: { stopReason: signal.aborted ? "cancelled" : "end_turn" } });
}

function handle({ id, method, params = {}, result }) {
  const ok = (result = {}) => send({ id, result });
  const fail = (code, message) => send({ id, error: { code, message } });
  if (!method) {
    if (active && id === active.permission) {
      active.decide(result?.outcome?.optionId === "once-yes");
    }
    return;
  }
  if (method === "initialize") {
    return ok({
      protocolVersion: version,
      agentCapabilities: {
        loadSession: has("load"), sessionCapabilities: has("resume") ? { resume: {} } : {},
        promptCapabilities: { image: has("images") },
      },
      authMethods: signedOut ? [
        { type: "terminal", id: "cli", name: "Terminal", description: "Run login." },
        { id: "web", name: "Browser" },
      ] : [],
    });
  }
  if (method === "authenticate" && params.methodId === "web") {
    signedOut = false;
    return ok();
  }
  if (signedOut) {
    return fail(-32000, "Unavailable");
  }
  if (method === "session/new") {
    sessionId = randomUUID();
    history = [];
    scripted = !!process.env.FAKE_AGENT_SCENARIO;
    return ok(setup());
  }
  if ((method === "session/resume" && has("resume")) || (method === "session/load" && has("load"))) {
    sessionId = params.sessionId;
    try {
      ({ history, mode, model, effort, fast, scripted = false } = JSON.parse(readFileSync(historyFile(), "utf8")));
    } catch {
      return fail(-32002, "Missing");
    }
    if (method === "session/load") {
      history.forEach((text) => chunk("Replay: " + text));
    }
    // Legacy agents can omit their model list on resume.
    const restored = setup();
    delete restored.models;
    return ok(restored);
  }
  if (method === "session/set_config_option" && has("config")) {
    const { configId, value } = params;
    const option = options().find((item) => item.id === configId);
    if (!option || (option.type === "boolean"
      ? params.type !== "boolean" || typeof value !== "boolean"
      : !option.options.some((entry) => entry.value === value))) {
      return fail(-32602, "Invalid selection");
    }
    switch (configId) {
      case "engine": model = value; effort = "low"; break;
      case "depth": effort = value; break;
      case "turbo": fast = value; break;
      case "operation": mode = value; break;
    }
    save();
    return ok({ configOptions: options() });
  }
  if (method === "session/set_model" && legacy && has("models")) {
    model = params.modelId;
    save();
    return ok(setup());
  }
  if (method === "session/set_mode" && !has("config") && has("modes")) {
    mode = params.modeId;
    save();
    return ok();
  }
  if (method === "session/cancel") {
    if (active && !active.deaf) {
      active.controller.abort();
      active.decide?.(false);
    }
    return;
  }
  if (method === "session/prompt") {
    if (active) {
      return fail(-32600, "Already busy");
    }
    active = { id, controller: new AbortController() };
    void prompt(active, params.prompt).catch(() => {
      active = undefined;
      fail(-32603, "Could not complete the turn");
    });
    return;
  }
  fail(-32601, "Method not found");
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!args.includes("--silent")) {
    handle(JSON.parse(line));
  }
});
