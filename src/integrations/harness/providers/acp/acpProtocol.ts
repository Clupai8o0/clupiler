import type { AgentAbility } from "../../../../features/sessions/model/addedAgents";
import { promptText, type PromptContentBlock } from "../../../../features/sessions/model/attachments";
import type { AgentModel, ModelSetting, ModelSettingChoice } from "../../../../features/sessions/model/models";
import type { AddedHarness, Attachment } from "../../../../features/sessions/model/session";
import { redactSecrets } from "../../../../shared/lib/redactSecrets";
import { JsonRpcError } from "../../core/jsonRpc";
import { asRecord } from "../grok/grokProtocol";

/** Only messages written by the app can pass through the transport error boundary. */
export class AgentError extends Error {}
export class InputError extends AgentError {}

export const initializeParams = {
  protocolVersion: 1,
  clientInfo: { name: "monocode", version: "0.1.0" },
  clientCapabilities: {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    session: { configOptions: { boolean: {} } },
  },
};

export function capabilities(hello: unknown) {
  const agent = asRecord(asRecord(hello)?.agentCapabilities);
  const resume = asRecord(agent?.sessionCapabilities)?.resume;
  return {
    images: asRecord(agent?.promptCapabilities)?.image === true,
    load: agent?.loadSession === true,
    resume: resume === true || !!asRecord(resume),
  };
}

type Choice = ModelSettingChoice & { description?: string; provider?: AgentModel["provider"] };
export type Selector = {
  configId?: string;
  current: string;
  choices: Choice[];
  /** Remembered from earlier: the agent has not said it is in "current" now. */
  unconfirmed?: boolean;
};
type Setting = {
  configId: string;
  setting: ModelSetting;
  unconfirmed?: boolean;
  toggle?: [string | boolean, string | boolean];
};
export type SessionOptions = {
  model?: Selector;
  mode?: Selector;
  plan?: string;
  settings: Map<string, Setting>;
  legacyModel?: Selector;
  legacyMode?: Selector;
};

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function choices(raw: unknown, field = "value"): Choice[] {
  const found = new Map<string, Choice>();
  function add(item: unknown, provider?: AgentModel["provider"]) {
    const row = asRecord(item);
    const value = text(row?.[field]);
    if (value && !found.has(value)) {
      const description = text(row?.description);
      found.set(value, {
        value, label: text(row?.name) || value, ...(description && { description }), ...(provider && { provider }),
      });
    }
  }
  for (const item of list(raw)) {
    const group = asRecord(item);
    if (Array.isArray(group?.options)) {
      const name = text(group.name) || text(group.group);
      for (const option of group.options) {
        add(option, name ? { id: text(group.group) || name, name } : undefined);
      }
    } else {
      add(item);
    }
  }
  return [...found.values()];
}

function legacy(raw: unknown, field: "model" | "mode"): Selector | undefined {
  const state = asRecord(raw);
  const model = field === "model";
  const values = choices(model ? state?.availableModels : state?.availableModes, model ? "modelId" : "id");
  if (values.length) {
    return { current: text(model ? state?.currentModelId : state?.currentModeId), choices: values };
  }
}

function planMode(mode?: Selector): string | undefined {
  const plan = /^(plan|architect)$/i;
  return mode?.choices.find(({ value, label }) => plan.test(value) || plan.test(label))?.value;
}

/** The mode in which an agent asks before it acts. What it says about a mode comes first: one agent's
 * "ask" only answers questions, and another's "default" edits files freely. */
export function askMode(mode?: Selector): string | undefined {
  const asks = /\b(?:asks?|requires?|prompts?|requests?|confirms?)\b[^.]*\b(?:approv|permission|confirm|before\b)/i;
  const partly = /\b(?:not|never|without|only|unless|decides?|skips?|bypass\w*|auto\w*)\b|n['’]t\b/i;
  const usual = /^(?:default|approve|manual|supervised|always[ _-]?ask|confirm)$/i;
  const free = /\b(?:not|never|without|skips?|bypass\w*|auto\w*)\b|n['’]t\b/i;
  const plan = planMode(mode);
  const open = (mode?.choices ?? []).filter(({ value }) => value !== plan);
  return (open.find(({ description = "" }) => asks.test(description) && !partly.test(description))
    ?? open.find(({ value, description = "" }) => usual.test(value) && !partly.test(description))
    // Asking about some things still beats a mode that asks about nothing.
    ?? open.find(({ description = "" }) => description.split(/[.;]/).some((part) => asks.test(part) && !free.test(part))))?.value;
}

function settingFor(option: Record<string, unknown>, id: string, values: Choice[]): Setting {
  const name = text(option.name) || id;
  const effort = option.category === "thought_level";
  const speed = option.category === "speed";
  const fastName = /(?:^|[\s_-])fast(?:mode|$|[\s_-])/i.test(id + " " + name);
  let fast = false;
  let toggle: Setting["toggle"];
  if (option.type === "boolean") {
    fast = speed || fastName;
    toggle = [false, true];
  } else if (speed && values.length === 2) {
    const on = values.findIndex(({ value, label }) =>
      /^(?:fast|fast[ _-]?mode|on|enabled|true)$/i.test(value) || /^fast( mode)?$/i.test(label),
    );
    if (on >= 0) {
      fast = true;
      toggle = [values[1 - on].value, values[on].value];
    }
  }
  const current = option.currentValue;
  const description = text(option.description);
  return {
    configId: id,
    toggle,
    setting: {
      id: effort ? "effort" : fast ? "fast" : id,
      label: effort ? "Reasoning" : fast ? "Fast" : name,
      kind: toggle ? "toggle" : "select",
      value: toggle ? String(current === toggle[1]) : text(current),
      options: toggle
        ? [{ value: "false", label: "Off" }, { value: "true", label: "On" }]
        : values.map(({ value, label }) => ({ value, label })),
      ...(description && { description }),
    },
  };
}

/** Config replies replace the entire list. Legacy selectors live outside that list. */
export function readOptions(result: unknown, previous?: SessionOptions): SessionOptions {
  const frame = asRecord(result);
  const legacyModel = legacy(frame?.models, "model") ?? previous?.legacyModel;
  const legacyMode = legacy(frame?.modes, "mode") ?? previous?.legacyMode;
  const settings = new Map<string, Setting>();
  let model: Selector | undefined;
  let mode: Selector | undefined;
  for (const item of list(frame?.configOptions)) {
    const option = asRecord(item);
    const id = text(option?.id);
    if (!id || !option || (option.type !== "select" && option.type !== "boolean")) {
      continue;
    }
    // Which company serves the models is set up in the agent. Changing it here would swap the model list mid-chat.
    if (id === "provider") {
      continue;
    }
    const values = choices(option.options);
    if (option.type === "select" && !values.length) {
      continue;
    }
    const category = text(option.category) || id;
    if (category === "model" || category === "mode") {
      if (option.type !== "select") {
        continue;
      }
      const selector = { configId: id, current: text(option.currentValue), choices: values };
      if (category === "model") {
        model ??= selector;
      } else if (!mode || planMode(selector)) {
        mode = selector;
      }
      continue;
    }
    const entry = settingFor(option, id, values);
    settings.set(entry.setting.id, entry);
  }
  if (!planMode(mode) && planMode(legacyMode)) {
    mode = legacyMode;
  }
  mode ??= legacyMode;
  return { model: model ?? legacyModel, mode, plan: planMode(mode), settings, legacyModel, legacyMode };
}

export function configChange(state: SessionOptions, settingId: string, value: string) {
  const entry = state.settings.get(settingId);
  if (!entry || (!entry.unconfirmed && entry.setting.value === value) || !entry.setting.options.some((v) => v.value === value)) {
    return;
  }
  const wire = entry.toggle ? entry.toggle[value === "true" ? 1 : 0] : value;
  return { configId: entry.configId, value: wire, ...(typeof wire === "boolean" && { type: "boolean" }) };
}

export function modelsFromSession(
  id: AddedHarness, hello: ReturnType<typeof capabilities>, setup: unknown,
): AgentModel[] {
  const { model, settings, plan } = readOptions(setup);
  const can: AgentAbility[] = [];
  if (hello.images) {
    can.push("images");
  }
  if (plan) {
    can.push("plan");
  }
  const common = {
    harness: id, can,
    ...(settings.size && { settings: Array.from(settings.values(), (entry) => entry.setting) }),
  };
  if (!model) {
    return [{ ...common, id: id + ":default", name: "Default" }];
  }
  const current = model.choices.findIndex((v) => v.value === model.current);
  if (current > 0) {
    model.choices.unshift(...model.choices.splice(current, 1));
  }
  return model.choices.slice(0, 600).map(({ value, label, provider }) => ({
    ...common, id: id + ":" + value, name: label, nativeId: value, ...(provider && { provider }),
  }));
}

export function fileUri(path: string): string {
  const windows = /^[a-z]:[\\/]/i.test(path) || path.startsWith("\\\\");
  const normalized = windows ? path.replace(/\\/g, "/") : path;
  const encoded = normalized.split("/").map((part, i) =>
    i === 0 && /^[a-z]:$/i.test(part) ? part : encodeURIComponent(part),
  ).join("/");
  if (windows && encoded.startsWith("//")) {
    return "file:" + encoded;
  }
  return "file://" + (encoded.startsWith("/") ? "" : "/") + encoded;
}

export function acpPrompt(
  name: string, images: boolean, message: string, attachments: Attachment[] = [],
): PromptContentBlock[] {
  const body = promptText(message, attachments);
  const blocks: PromptContentBlock[] = body ? [{ type: "text", text: body }] : [];
  for (const file of attachments) {
    if (images && file.kind === "image" && file.data) {
      blocks.push({ type: "image", data: file.data, mimeType: file.mimeType });
    } else if (file.path?.trim()) {
      blocks.push({
        type: "resource_link", uri: fileUri(file.path), name: file.name, mimeType: file.mimeType, size: file.size,
      });
    } else if (file.kind === "image" && !images) {
      throw new InputError(name + " can't read images. Remove the picture and send again.");
    } else {
      throw new InputError("A file is missing. Attach it again.");
    }
  }
  return blocks;
}

export function safeDetail(raw: string): string {
  const plain = raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\b(?:api[ _-]?key|token|password|secret|bearer)\b\s+[^=\n]*[:=].*/gi, "[hidden]");
  const masked = redactSecrets(plain, () => "[hidden]");
  return masked
    .replace(/\b(?:[a-z_]\w*["']?\s*=|(?:\w*(?:secret|key|token|password)|\w+_\w+)["']?\s*:)\s*(?:"[^"]*"|'[^']*'|\S+)/gi, "[hidden]")
    .replace(/(?:https?:\/\/)[^\s/]+@|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)\S+|[\w+/=-]{32,}/gi, "[hidden]")
    .replace(/\b(?:api[ _-]?key|token|password|secret|bearer)\s+(?:(?:is|was)\s+)?(?!(?:is|was|not|missing|required|invalid|expired|empty)\b)\S+/gi, "[hidden]")
    .replace(/\s+/g, " ").trim().slice(0, 300);
}

function detail(error: unknown): string {
  return text(asRecord(error)?.message ?? error);
}

/** The agent's own words on what went wrong, with anything secret hidden. Empty when it gave none. */
export function agentSaid(error: unknown): string {
  if (!(error instanceof JsonRpcError)) {
    return "";
  }
  if (!/^(?:(?:acp|internal|server|unknown) )?error[\s.:]*-?\d*$/i.test(error.message.trim())) {
    return safeDetail(error.message);
  }
  const data = asRecord(error.data);
  return safeDetail(text(data?.details) || text(data?.message) || text(error.data));
}

export function isSignedOut(error: unknown): boolean {
  return asRecord(error)?.code === -32000 ||
    /not (?:signed in|logged in|authenticated)|signed out|unauthori[sz]ed|(?:login|sign[ -]?in|authentication|auth)[ _-]required|please (?:log in|sign in|authenticate)|(?:invalid|expired) (?:credentials|token)/i.test(detail(error));
}

export function missingSession(error: unknown): boolean {
  const message = detail(error);
  const data = asRecord(asRecord(error)?.data);
  if (/\bsession (?:file|path) (?:not found|does not exist|is missing)/i.test(message)) {
    return true;
  }
  if (data?.path || data?.uri || /\b(?:file|folder|directory|executable|path)\b/i.test(message)) {
    return false;
  }
  const code = asRecord(error)?.code;
  // Many agents call an id they don't know a wrong parameter, and nothing else in the request can be wrong.
  return code === -32002 || code === -32602 ||
    /(?:unknown|missing|expired|no such) session|session.*(?:not found|does not exist|gone|expired|deleted)|not resumable/i.test(message);
}

export type SignInMethod = {
  id: string;
  name: string;
  description?: string;
  kind: "agent" | "terminal" | "env";
};

export function signInMethods(hello: unknown): SignInMethod[] {
  const result: SignInMethod[] = [];
  for (const entry of list(asRecord(hello)?.authMethods)) {
    const method = asRecord(entry);
    const id = text(method?.id);
    const kind = method?.type ?? "agent";
    if (!id || (kind !== "agent" && kind !== "terminal" && kind !== "env")) {
      continue;
    }
    const description = safeDetail(text(method?.description));
    result.push({ id, name: safeDetail(text(method?.name) || id), kind, ...(description && { description }) });
  }
  return result;
}
