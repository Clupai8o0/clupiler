#!/usr/bin/env node
// Fake ACP server and CLI for Antigravity (agy), Grok Build (grok), Cursor, fx, Hermes Agent, DeepSeek Harness and Devin.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  abortable,
  acpReply,
  acpStream,
  acpText,
  argValue,
  createWire,
  delay,
  fatal,
  printVersion,
  scenarioFor,
  userText,
  waitForAbort,
  writeLine,
} from "./scenarios.mjs";

const AGY_DEFAULT_MODELS = [
  { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
  { id: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
  { id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
];

const GROK_DEFAULT_MODELS = [
  { id: "grok-4.7", name: "Grok 4.7" },
  { id: "grok-4.7-build-fast", name: "Grok 4.7 Build Fast" },
];

const CURSOR_DEFAULT_MODELS = [
  { id: "composer-2.5", name: "Composer 2.5" },
  { id: "auto", name: "Auto" },
  { id: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
  { id: "gemini-4-neon", name: "Gemini Neon" },
];

const FX_DEFAULT_MODELS = [
  { id: "fake/fake-model", name: "Fake fx" },
];

const HERMES_DEFAULT_MODELS = [
  { id: "fake-model", name: "Fake Hermes" },
];

const DEEPSEEK_DEFAULT_MODELS = [
  { id: "deepseek-official/deepseek-flash", name: "DeepSeek V4 Flash" },
  { id: "deepseek-official/deepseek-v4-pro", name: "DeepSeek V4 Pro" },
];

const DEVIN_DEFAULT_MODELS = [
  { id: "fake-model", name: "Fake Devin" },
];

const DEFAULT_MODELS = {
  agy: AGY_DEFAULT_MODELS,
  grok: GROK_DEFAULT_MODELS,
  cursor: CURSOR_DEFAULT_MODELS,
  fx: FX_DEFAULT_MODELS,
  hermes: HERMES_DEFAULT_MODELS,
  deepseek: DEEPSEEK_DEFAULT_MODELS,
  devin: DEVIN_DEFAULT_MODELS,
};

const NEW_FLAVORS = new Set(["fx", "hermes", "deepseek", "devin"]);

const ACP_USAGE = {
  inputTokens: 100,
  outputTokens: 20,
  totalTokens: 170,
  cachedReadTokens: 40,
  cachedWriteTokens: 10,
};

const EFFORT_OPTIONS = [
  { value: "low", name: "Low" },
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
];

const DEEPSEEK_EFFORT_OPTIONS = [
  { value: "off", name: "Off" },
  { value: "low", name: "Low" },
  { value: "high", name: "High" },
  { value: "max", name: "Max" },
];

const EFFORT_VALUES = new Set(["low", "medium", "high", "xhigh", "max"]);

const VALUE_FLAGS = new Set([
  "-p",
  "--prompt",
  "--output-format",
  "--model",
  "-m",
  "--reasoning-effort",
  "--effort",
  "--permission-mode",
  "-c",
  "--config",
  "--uid",
  "--profile",
]);

const CONTEXT_WINDOW = 200000;
const DEFAULT_CONTEXT_USED = 50000;

function resolveFlavor() {
  const env = process.env.FAKE_ACP_FLAVOR?.trim().toLowerCase();
  if (env) {
    if (env === "agy" || env === "antigravity") return "agy";
    if (env === "grok") return "grok";
    if (env === "cursor" || env === "cursor-agent") return "cursor";
    if (env === "fx") return "fx";
    if (env === "hermes") return "hermes";
    if (env === "deepseek" || env === "dsh") return "deepseek";
    if (env === "devin") return "devin";
    throw new Error(`Unknown FAKE_ACP_FLAVOR: ${process.env.FAKE_ACP_FLAVOR}`);
  }
  const base = basename(process.argv[1] ?? "").toLowerCase();
  if (base.startsWith("agy") || base.includes("antigravity")) return "agy";
  if (base.startsWith("grok")) return "grok";
  if (base.startsWith("cursor")) return "cursor";
  if (base.startsWith("fx")) return "fx";
  if (base.startsWith("hermes")) return "hermes";
  if (base.startsWith("dsh") || base.includes("deepseek")) return "deepseek";
  if (base.startsWith("devin")) return "devin";
  throw new Error(
    `Cannot determine ACP flavor from argv[1] (${process.argv[1]}); set FAKE_ACP_FLAVOR=agy|grok|cursor|fx|hermes|deepseek|devin`,
  );
}

function extraModels() {
  const extras = [];
  const home = process.env.FAKE_AGENT_HOME || join(tmpdir(), "fake-agent");
  // Smokes can't set the app's env, so they write the repo-local state file.
  const stateFile = join(dirname(fileURLToPath(import.meta.url)), ".state", "new-model");
  for (const file of [join(home, "new-model"), stateFile]) {
    try {
      const fromFile = readFileSync(file, "utf8").split(/\r?\n/)[0]?.trim();
      if (fromFile && !extras.includes(fromFile)) extras.push(fromFile);
    } catch {
      // Optional new-model file.
    }
  }
  const fromEnv = process.env.FAKE_AGENT_NEW_MODEL?.trim();
  if (fromEnv && !extras.includes(fromEnv)) {
    extras.push(fromEnv);
  }
  return extras;
}

function modelsForFlavor(flavor) {
  const list = DEFAULT_MODELS[flavor].map((entry) => ({ ...entry }));
  for (const extra of extraModels()) {
    if (!list.some((entry) => entry.id === extra)) {
      list.push({ id: extra, name: extra });
    }
  }
  return list;
}

function modelOptions(flavor) {
  return modelsForFlavor(flavor).map(({ id, name }) => ({ value: id, name }));
}

function positionalArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    out.push(arg);
  }
  return out;
}

function readFraction(raw, fallback) {
  if (raw === undefined || raw.trim() === "") return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(1, Math.max(0, num));
}

function readNumber(raw, fallback) {
  if (raw === undefined || raw.trim() === "") return fallback;
  const num = Number(raw);
  return Number.isFinite(num) ? num : fallback;
}

function isoAfterMs(deltaMs) {
  return new Date(Date.now() + deltaMs).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function printAgyQuota() {
  const geminiLeft = readFraction(process.env.FAKE_AGY_GEMINI_LEFT, 0.6);
  const claudeLeft = readFraction(process.env.FAKE_AGY_CLAUDE_LEFT, 0);
  const weeklyReset = isoAfterMs(3 * 86_400_000);
  const fiveHourReset = isoAfterMs(4 * 3_600_000);
  const payload = {
    conversation_id: "",
    status: "SUCCESS",
    response: `Gemini weekly remaining: ${Math.round(geminiLeft * 100)}%, Claude weekly remaining: ${Math.round(claudeLeft * 100)}%`,
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: geminiLeft,
                reset_time: weeklyReset,
              },
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: Math.min(1, Math.max(geminiLeft, 0.9)),
                reset_time: fiveHourReset,
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: claudeLeft,
                reset_time: weeklyReset,
              },
              {
                id: "3p-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                disabled: true,
                remaining_fraction: 1,
              },
            ],
          },
        ],
      },
    },
  };
  writeLine(JSON.stringify(payload));
}

function printAgyModels() {
  for (const model of modelsForFlavor("agy")) {
    writeLine(`${model.id}\t${model.name}`);
  }
}

function printGrokUsage() {
  if (process.env.FAKE_GROK_USAGE === "none") {
    process.stderr.write(
      "Error: `grok usage` can't show your plan's usage here yet. Run /usage inside grok instead.\n",
    );
    process.exit(1);
  }
  const usedPercent = readNumber(process.env.FAKE_GROK_USED, 30);
  const resetsAt = isoAfterMs(2 * 86_400_000);
  writeLine(
    JSON.stringify({
      limits: [
        {
          name: "Weekly",
          window: "weekly",
          used_percent: usedPercent,
          resets_at: resetsAt,
        },
      ],
    }),
  );
}

function printGrokModels() {
  const [defaultModel, ...others] = modelsForFlavor("grok");
  writeLine(`Default model: ${defaultModel.id}`);
  writeLine("");
  writeLine("Available models:");
  writeLine(`  * ${defaultModel.id} (default)`);
  for (const model of others) {
    writeLine(`  - ${model.id}`);
  }
}

function printCursorListModels() {
  for (const [index, model] of modelsForFlavor("cursor").entries()) {
    writeLine(`${model.id} - ${model.name}${index === 0 ? " (default)" : ""}`);
  }
}

function printFxModels() {
  const models = modelsForFlavor("fx").map(({ id, name }) => ({
    id,
    name,
    contextWindow: CONTEXT_WINDOW,
  }));
  writeLine(JSON.stringify(models));
}

function printFxStatus() {
  writeLine(JSON.stringify({ model: modelsForFlavor("fx")[0].id }));
}

function printDevinAuthStatus() {
  const home = process.env.FAKE_AGENT_HOME || join(tmpdir(), "fake-agent");
  const credentials = resolve(home, "devin", "credentials.toml");
  mkdirSync(dirname(credentials), { recursive: true });
  writeFileSync(credentials, 'api_key = "fake-devin-key"\n');
  writeLine(`Credentials path: ${credentials}`);
}

let flavor;
try {
  flavor = resolveFlavor();
} catch (error) {
  fatal(error);
}

const args = process.argv.slice(2);
const promptFlag = argValue(args, "-p") ?? argValue(args, "--prompt");

if (promptFlag === undefined && (args.includes("--version") || args.includes("-v"))) {
  printVersion(`fake-${flavor} 0.0.1`);
  process.exit(0);
}

if (promptFlag === undefined && (args.includes("--help") || args.includes("-h"))) {
  if (flavor === "grok") {
    writeLine(
      "Grok Build fake CLI — Usage: grok agent stdio | grok models | grok usage --json",
    );
  } else if (flavor === "cursor") {
    writeLine(
      "Cursor fake CLI — Usage: cursor-agent acp | cursor-agent --list-models",
    );
  } else if (flavor === "fx") {
    writeLine(
      "fx fake CLI — Usage: fx acp [--model ID] | fx models --json | fx status --json | modes: ask, code",
    );
  } else if (flavor === "hermes") {
    writeLine("Hermes Agent fake CLI — Usage: hermes acp");
  } else if (flavor === "deepseek") {
    writeLine("DeepSeek Harness fake CLI — Usage: dsh --profile acp");
  } else if (flavor === "devin") {
    writeLine("Devin fake CLI — Usage: devin acp [--config PATH] | devin auth status");
  } else {
    writeLine(
      "Antigravity fake CLI — Agent Client Protocol: agy acp | agy models | agy -p /quota --output-format json",
    );
  }
  process.exit(0);
}

if (flavor === "agy" && promptFlag?.trim() === "/quota") {
  printAgyQuota();
  process.exit(0);
}

const positionals = positionalArgs(args);

if (
  (positionals[0] === "models" && ["agy", "grok", "cursor", "fx"].includes(flavor)) ||
  (flavor === "cursor" &&
    promptFlag === undefined &&
    args.includes("--list-models"))
) {
  if (flavor === "agy") {
    printAgyModels();
  } else if (flavor === "cursor") {
    printCursorListModels();
  } else if (flavor === "fx") {
    printFxModels();
  } else {
    printGrokModels();
  }
  process.exit(0);
}

if (flavor === "fx" && positionals[0] === "status") {
  printFxStatus();
  process.exit(0);
}

if (
  flavor === "devin" &&
  positionals[0] === "auth" &&
  positionals[1] === "status"
) {
  printDevinAuthStatus();
  process.exit(0);
}

if (flavor === "grok" && positionals[0] === "usage") {
  printGrokUsage();
  process.exit(0);
}

if (
  flavor === "grok" &&
  positionals[0] === "sessions" &&
  positionals[1] === "delete"
) {
  process.exit(0);
}

// ACP JSON-RPC mode over stdio.
if (flavor === "agy" && positionals[0] !== "acp") {
  fatal(new Error("Antigravity requires a subcommand. Use `agy acp` for ACP stdio."));
}
const launchModel = argValue(args, "--model") ?? argValue(args, "-m");
const launchEffort =
  argValue(args, "--reasoning-effort") ?? argValue(args, "--effort") ?? "high";
const textHelperMode = argValue(args, "--permission-mode") === "dontAsk";

const sessions = new Map();
const startupScenario = scenarioFor();
const startup =
  startupScenario.name === "slow-start"
    ? delay(startupScenario.secs)
    : Promise.resolve();

function buildFxConfigOptions(session) {
  const options = modelOptions("fx");
  if (session.model && !options.some((option) => option.value === session.model)) {
    options.unshift({ value: session.model, name: session.model });
  }
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      currentValue: session.model,
      options,
    },
  ];
}

function buildDeepSeekConfigOptions(session) {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      currentValue: session.model,
      options: modelOptions("deepseek"),
    },
    {
      id: "reasoning_effort",
      name: "Reasoning Effort",
      category: "thought_level",
      currentValue: session.effort,
      options: DEEPSEEK_EFFORT_OPTIONS,
    },
  ];
}

function buildConfigOptions(session) {
  if (flavor === "fx") return buildFxConfigOptions(session);
  if (flavor === "deepseek") return buildDeepSeekConfigOptions(session);
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      currentValue: session.model,
      options: modelOptions(flavor),
    },
    effortOption(session.model, session.effort),
  ];
}

// Cursor's Gemini models name it `reasoning_effort`.
function namesReasoningEffort(model) {
  return flavor === "cursor" && String(model).startsWith("gemini");
}

/** What Clupiler asked about effort and what the session runs at. */
function effortReport(text, effort) {
  const told = /Your effort in this chat is ([\w-]+)\./.exec(text ?? "")?.[1];
  return told || /^after-/.test(text ?? "")
    ? `\n\neffort=${effort} told=${told ?? "nothing"}`
    : "";
}

function effortOption(model, currentValue) {
  const named = namesReasoningEffort(model);
  return {
    id: named ? "reasoning_effort" : "thinking",
    name: named ? "Effort" : "Thinking",
    category: "thought_level",
    currentValue,
    options: EFFORT_OPTIONS,
  };
}

function buildModelsState(session) {
  const models = modelsForFlavor(flavor);
  return {
    currentModelId: session.model,
    availableModels: models.map((m) => ({
      modelId: m.id,
      name: m.name,
      _meta: {
        totalContextTokens: CONTEXT_WINDOW,
        supportsReasoningEffort: true,
        reasoningEffort: session.effort,
        reasoningEfforts: EFFORT_OPTIONS.map((opt) => ({
          id: opt.value,
          value: opt.value,
          label: opt.name,
          ...(opt.value === "high" ? { default: true } : {}),
        })),
      },
    })),
  };
}

function buildHermesModelsState(session) {
  return {
    currentModelId: session.model,
    availableModels: modelsForFlavor("hermes").map((model) => ({
      modelId: model.id,
      name: model.name,
      description: "",
    })),
  };
}

function sessionSetupResult(session) {
  if (flavor === "fx") {
    return { sessionId: session.id, configOptions: buildConfigOptions(session) };
  }
  if (flavor === "hermes") {
    return { sessionId: session.id, models: buildHermesModelsState(session) };
  }
  if (flavor === "deepseek") {
    return { sessionId: session.id, configOptions: buildConfigOptions(session) };
  }
  if (flavor === "devin") {
    return { sessionId: session.id, configOptions: buildConfigOptions(session) };
  }
  return {
    sessionId: session.id,
    configOptions: buildConfigOptions(session),
    models: buildModelsState(session),
  };
}

function openOrCreateSession(requestedId, cwd) {
  if (requestedId && sessions.has(requestedId)) {
    const existing = sessions.get(requestedId);
    if (cwd) existing.cwd = cwd;
    return existing;
  }
  const models = modelsForFlavor(flavor);
  const id = requestedId || randomUUID();
  const session = {
    id,
    cwd: cwd ?? process.cwd(),
    model: launchModel || models[0].id,
    effort: launchEffort,
    mode: "default",
    scripted: !!process.env.FAKE_AGENT_SCENARIO,
    active: null,
  };
  sessions.set(id, session);
  return session;
}

const emit = createWire(async (frame) => {
  // Keep a cancel in the same input batch behind the prompt it interrupts.
  await startup;
  const params = frame.params ?? {};
  const respond = (result) => emit({ jsonrpc: "2.0", id: frame.id, result });
  const reject = (message, code = -32600) =>
    emit({ jsonrpc: "2.0", id: frame.id, error: { code, message } });

  if (frame.method === "session/cancel") {
    const target = params.sessionId
      ? sessions.get(params.sessionId)
      : [...sessions.values()].find((s) => s.active);
    const turn = target?.active;
    if (turn) {
      if (flavor === "fx" || flavor === "hermes" || flavor === "devin") {
        // fx, Hermes and Devin move on without waiting for the cancelled turn's answer.
        target.active = null;
        if (turn.deaf) {
          turn.abandoned = true;
        }
        turn.controller.abort();
      } else if (!turn.deaf) {
        turn.controller.abort();
      }
    }
    if (frame.id !== undefined) {
      respond({});
    }
    return;
  }

  if (frame.id === undefined) {
    if (
      flavor === "cursor" &&
      (frame.method === "session/steer" || frame.method === "_session/steer")
    ) {
      const turn = sessions.get(params.sessionId)?.active;
      const text = userText(params.prompt);
      if (turn && !turn.deaf && !turn.controller.signal.aborted && text) {
        notifyText(params.sessionId, `Steered message: ${text}\n`);
      }
    }
    return;
  }

  if (frame.method === "initialize") {
    respond({
      protocolVersion: 1,
      authMethods:
        flavor === "cursor"
          ? [{ id: "cursor_login", name: "Cursor Login" }]
          : flavor === "devin"
            ? [{ id: "devin-browser", name: "Devin" }]
            : [],
      agentCapabilities: { loadSession: true },
      agentInfo: { name: `fake-${flavor}`, version: "0.0.1" },
    });
    return;
  }

  if (flavor === "cursor" && frame.method === "cursor/list_available_models") {
    respond({
      models: modelOptions(flavor).map((model) => ({
        ...model,
        ...(namesReasoningEffort(model.value)
          ? { configOptions: [effortOption(model.value, launchEffort)] }
          : {}),
      })),
    });
    return;
  }

  if (frame.method === "authenticate") {
    respond({});
    return;
  }

  if (
    frame.method === "session/new" ||
    frame.method === "session/resume" ||
    frame.method === "session/load"
  ) {
    const requestedId =
      frame.method === "session/new"
        ? undefined
        : (params.sessionId ?? params.session_id);
    if (
      flavor === "devin" &&
      frame.method === "session/load" &&
      requestedId &&
      (process.env.FAKE_DEVIN_MISSING ?? "")
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean)
        .includes(String(requestedId))
    ) {
      reject(`Session not found: ${requestedId}`, -32602);
      return;
    }
    const session = openOrCreateSession(requestedId, params.cwd);
    respond(sessionSetupResult(session));
    return;
  }

  if (flavor === "devin" && frame.method === "session/delete") {
    const id = params.sessionId ?? params.session_id;
    sessions.get(id)?.active?.controller.abort();
    sessions.delete(id);
    respond({});
    return;
  }

  const sessionId = params.sessionId ?? params.session_id;
  const session = sessions.get(sessionId);
  if (!session) {
    reject(`Unknown session: ${sessionId}`, -32602);
    return;
  }

  if (frame.method === "session/set_config_option") {
    const configId = String(params.configId ?? "");
    if (configId === "model" && typeof params.value === "string") {
      session.model = params.value;
    } else if (
      (configId === "thinking" ||
        configId === "effort" ||
        configId === "reasoning_effort" ||
        configId === "reasoning") &&
      typeof params.value === "string"
    ) {
      session.effort = params.value;
    }
    respond({ configOptions: buildConfigOptions(session) });
    return;
  }

  if (frame.method === "session/set_model") {
    const nextModel = params.modelId ?? params.model;
    if (typeof nextModel === "string" && nextModel.trim()) {
      session.model = nextModel.trim();
    }
    respond(sessionSetupResult(session));
    return;
  }

  if (frame.method === "session/set_mode") {
    const modeId = String(params.modeId ?? "").trim();
    if (EFFORT_VALUES.has(modeId)) {
      session.effort = modeId;
    } else if (modeId) {
      session.mode = modeId;
    }
    respond({});
    return;
  }

  if (
    frame.method === "_x.ai/compact_conversation" ||
    frame.method === "x.ai/compact_conversation"
  ) {
    respond({});
    return;
  }

  if (frame.method === "session/prompt") {
    if (session.active) {
      if (flavor === "hermes") {
        const steerText = userText(params.prompt ?? params.text ?? "");
        notifyText(session.id, `Steer received: ${steerText}\n`);
        respond({ stopReason: "end_turn" });
        return;
      }
      reject("A prompt is already in progress for this session");
      return;
    }
    const promptText = userText(params.prompt ?? params.text ?? "");
    const text = acpText(promptText);
    const scenario = textHelperMode
      ? scenarioFor("[[fake:reply]]")
      : scenarioFor(text);
    if (scenario.explicit && !textHelperMode) {
      session.scripted = true;
    }
    const explicitSecs =
      /\bsecs=/.test(promptText) ||
      (!scenario.explicit &&
        /\bsecs=/.test(process.env.FAKE_AGENT_SCENARIO ?? ""));
    const turn = {
      id: frame.id,
      promptText,
      text,
      scenario,
      explicitSecs,
      controller: new AbortController(),
      deaf: scenario.name === "deaf",
      abandoned: false,
      compact: flavor === "devin" && text.trim() === "/compact",
    };
    session.active = turn;
    void runPrompt(session, turn).catch(fatal);
    return;
  }

  reject(`Method not found: ${frame.method}`, -32601);
});

function notifyUpdate(sessionId, update) {
  emit({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  });
}

function notifyText(sessionId, text) {
  notifyUpdate(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
  });
}

async function streamChunks(text, secs, signal, onChunk) {
  if (text === "") return;
  const pieces = text.match(/\S+\s*|\s+/g) ?? [text];
  for (const piece of pieces) {
    signal.throwIfAborted();
    onChunk(piece);
    if (secs > 0) {
      await delay(secs / pieces.length, signal);
    }
  }
}

function resolveContextUsed(scenario) {
  if (scenario.context !== undefined) return scenario.context;
  const envContext = Number(
    process.env.FAKE_ACP_CONTEXT ?? process.env.FAKE_AGENT_CONTEXT,
  );
  if (Number.isFinite(envContext) && envContext > 0) {
    return Math.round(envContext);
  }
  return DEFAULT_CONTEXT_USED;
}

async function runPrompt(session, turn) {
  const { signal } = turn.controller;
  const { scenario } = turn;
  const sendChunk = (text) => notifyText(session.id, text);

  let stopReason = "end_turn";
  try {
    await abortable(startup, signal);
    if (turn.compact) {
      await delay(0.05, signal);
      signal.throwIfAborted();
      if (session.active === turn) session.active = null;
      emit({
        jsonrpc: "2.0",
        id: turn.id,
        result: { stopReason: "end_turn" },
      });
      return;
    }
    if (scenario.name === "slow-start" && scenario.explicit) {
      await delay(scenario.secs, signal);
    }

    if (scenario.name === "limit" && NEW_FLAVORS.has(flavor)) {
      signal.throwIfAborted();
      if (session.active === turn) session.active = null;
      emit({
        jsonrpc: "2.0",
        id: turn.id,
        error: { code: -32603, message: "Usage limit reached" },
      });
      return;
    }

    if (scenario.name === "crash") {
      await streamChunks("Before crash.\n", 0.05, signal, sendChunk);
      fatal(new Error("scripted crash"));
      await waitForAbort(signal);
    } else if (["hang", "deaf", "long", "memory"].includes(scenario.name)) {
      await acpStream(scenario, signal, sendChunk);
    } else if (scenario.name === "say") {
      const secs = turn.explicitSecs ? scenario.secs : 0.03;
      await streamChunks(scenario.text, secs, signal, sendChunk);
    } else {
      const secs = turn.explicitSecs ? scenario.secs : 0.03;
      const echo =
        (session.scripted || NEW_FLAVORS.has(flavor)) && !textHelperMode
          ? acpReply(turn.text)
          : "";
      const suffix = scenario.close
        ? `\n${scenario.close}`
        : effortReport(turn.promptText, session.effort);
      const reply = `Fake ${flavor} reply.${echo ? `\n\n${echo}` : ""}${suffix}`;
      await streamChunks(reply, secs, signal, sendChunk);
    }

    signal.throwIfAborted();
    notifyUpdate(session.id, {
      sessionUpdate: "usage_update",
      used: resolveContextUsed(scenario),
      size: CONTEXT_WINDOW,
    });
  } catch (error) {
    if (turn.abandoned) return;
    if (signal.aborted) {
      stopReason = "cancelled";
    } else {
      if (session.active === turn) session.active = null;
      emit({
        jsonrpc: "2.0",
        id: turn.id,
        error: { code: -32603, message: error.message ?? String(error) },
      });
      return;
    }
  }

  if (turn.abandoned) return;
  if (session.active === turn) {
    session.active = null;
  }
  const result =
    stopReason === "end_turn"
      ? flavor === "deepseek" || flavor === "devin"
        ? { stopReason }
        : { stopReason, usage: ACP_USAGE }
      : { stopReason };
  emit({
    jsonrpc: "2.0",
    id: turn.id,
    result,
  });
}
