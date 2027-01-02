import { cappedStartSettings } from "./effortCap";
import { catalogFresh, loadCachedCatalogs, MAX_MODELS, saveCatalog } from "./catalogCache";
import type { BuiltInHarness, HarnessId } from "./session";
import { everyHarness, isKnownHarness } from "./session";
import { addedAgent, isAddedHarness, subscribeAddedAgents, type AgentAbility } from "./addedAgents";
import { loadProjectProviderSettings } from "./projectProviders";
import {
  hasProbedHarnessAvailability,
  isHarnessAvailable,
} from "../../../integrations/harness/core/availabilityState";
import { projectWallBlocks } from "../../../integrations/harness/core/projectWall";
import { LEGACY_PROVIDER, legacyProvider } from "../../runpod/model/runpodEntries";
import { isHarnessFeatureEnabled } from "../../switches/model/featureSwitches";

export type ModelSettingChoice = {
  value: string;
  label: string;
};

export type ModelSetting = {
  id: string;
  label: string;
  kind: "select" | "toggle";
  value: string;
  options: ModelSettingChoice[];
  description?: string;
};

export type AgentModel = {
  id: string;
  harness: HarnessId;
  name: string;
  nativeId?: string;
  /** Concrete native id a moving alias (`opus`) currently launches. */
  aliasTarget?: string;
  /** Upstream provider inside a multi-provider harness such as OpenCode. */
  provider?: {
    id: string;
    name: string;
  };
  settings?: ModelSetting[];
  /** Context window, when the harness catalog reports one. */
  contextWindow?: number;
  /** What an added agent said it can do. A missing one means it can't; built-in agents leave this out. */
  can?: AgentAbility[];
};

const DEEPSEEK_EFFORT: ModelSetting = {
  id: "effort",
  label: "Reasoning",
  kind: "select",
  value: "high",
  options: [
    { value: "off", label: "Off" },
    { value: "low", label: "Low" },
    { value: "high", label: "High" },
    { value: "max", label: "Max" },
  ],
};

export const MODELS: AgentModel[] = [
  {
    id: "claude:sonnet-5",
    harness: "claude",
    name: "Claude Sonnet 5",
    nativeId: "claude-sonnet-5",
  },
  {
    id: "claude:opus-5",
    harness: "claude",
    name: "Claude Opus 5",
    nativeId: "claude-opus-5",
  },
  {
    id: "claude:opus-5-5",
    harness: "claude",
    name: "Claude Opus 5.5",
    nativeId: "claude-opus-5-5",
  },
  {
    id: "claude:fable-5",
    harness: "claude",
    name: "Claude Fable 5",
    nativeId: "claude-fable-5",
  },
  {
    id: "claude:opus-4.6",
    harness: "claude",
    name: "Opus 4.6",
    nativeId: "claude-opus-4-6",
  },
  {
    id: "claude:sonnet-4.6",
    harness: "claude",
    name: "Sonnet 4.6",
    nativeId: "claude-sonnet-4-6",
  },
  {
    id: "claude:haiku-4.5",
    harness: "claude",
    name: "Haiku 4.5",
    nativeId: "claude-haiku-4-5",
  },
  {
    id: "claude:opus-4.5",
    harness: "claude",
    name: "Opus 4.5",
    nativeId: "claude-opus-4-5",
  },

  {
    id: "cursor:composer-2.5",
    harness: "cursor",
    name: "Composer 2.5",
    nativeId: "composer-2.5",
  },
  {
    id: "cursor:gpt-5.4",
    harness: "cursor",
    name: "GPT-5.4",
    nativeId: "gpt-5.4",
  },
  {
    id: "cursor:claude-sonnet-4-6",
    harness: "cursor",
    name: "Sonnet 4.6",
    nativeId: "claude-sonnet-4-6",
  },
  {
    id: "cursor:grok-4.6",
    harness: "cursor",
    name: "Cursor Grok 4.6",
    nativeId: "grok-4.6",
  },

  {
    id: "grok:grok-4.6",
    harness: "grok",
    name: "Grok 4.6",
    nativeId: "grok-4.6",
    contextWindow: 500_000,
    settings: [
      {
        id: "effort",
        label: "Reasoning",
        kind: "select",
        value: "high",
        options: [
          { value: "xhigh", label: "Extra High" },
          { value: "high", label: "High" },
          { value: "medium", label: "Medium" },
          { value: "low", label: "Low" },
        ],
      },
    ],
  },
  {
    id: "grok:grok-4.5",
    harness: "grok",
    name: "Grok 4.5",
    nativeId: "grok-4.5",
    contextWindow: 500_000,
    settings: [
      {
        id: "effort",
        label: "Reasoning",
        kind: "select",
        value: "high",
        options: [
          { value: "high", label: "High" },
          { value: "medium", label: "Medium" },
          { value: "low", label: "Low" },
        ],
      },
    ],
  },

  { id: "opencode:glm-5", harness: "opencode", name: "GLM 5" },
  { id: "opencode:minimax-m2.5", harness: "opencode", name: "MiniMax M2.5" },
  { id: "opencode:kimi-k2.5", harness: "opencode", name: "Kimi K2.5" },
  {
    id: "opencode:deepseek-v4-flash",
    harness: "opencode",
    name: "DeepSeek V4 Flash",
  },
  { id: "opencode:qwen-3.5", harness: "opencode", name: "Qwen 3.5" },
  { id: "opencode:grok-4.5", harness: "opencode", name: "Grok 4.5" },
  {
    id: "opencode:claude-sonnet-4.6",
    harness: "opencode",
    name: "Claude Sonnet 4.6",
  },
  { id: "opencode:gpt-5.4", harness: "opencode", name: "GPT-5.4" },
  {
    id: "pi:default",
    harness: "pi",
    name: "Default",
    nativeId: "",
  },
  {
    id: "omp:default",
    harness: "omp",
    name: "Default",
    nativeId: "",
  },
  {
    id: "fx:zai/glm-5.2-fast",
    harness: "fx",
    name: "GLM 5.2 Fast",
    nativeId: "zai/glm-5.2-fast",
  },
  {
    id: "hermes:default",
    harness: "hermes",
    name: "Configured model",
    nativeId: "",
  },
  {
    id: "antigravity:gemini-3.8-flash-high",
    harness: "antigravity",
    name: "Gemini 3.8 Flash (High)",
    nativeId: "gemini-3.8-flash-high",
  },
  {
    id: "devin:adaptive",
    harness: "devin",
    name: "Adaptive",
    nativeId: "adaptive",
  },
  {
    id: "deepseek:deepseek-official/deepseek-flash",
    harness: "deepseek",
    name: "DeepSeek V4.1 Flash",
    nativeId: "deepseek-official/deepseek-flash",
    settings: [DEEPSEEK_EFFORT],
  },
  {
    id: "deepseek:deepseek-official/deepseek-v4-pro",
    harness: "deepseek",
    name: "DeepSeek V4 Pro",
    nativeId: "deepseek-official/deepseek-v4-pro",
    settings: [DEEPSEEK_EFFORT],
  },
];

export const DEFAULT_MODEL_ID: Record<BuiltInHarness, string> = {
  claude: "claude:sonnet-5",
  codex: "",
  cursor: "cursor:composer-2.5",
  grok: "grok:grok-4.6",
  opencode: "opencode:glm-5",
  pi: "pi:default",
  omp: "omp:default",
  fx: "fx:zai/glm-5.2-fast",
  hermes: "hermes:default",
  antigravity: "antigravity:gemini-3.8-flash-high",
  devin: "devin:adaptive",
  deepseek: "deepseek:deepseek-official/deepseek-flash",
};

/** An added agent runs on the model it was set up with until it says which it has. */
function fallbackModelId(harness: HarnessId): string {
  return isAddedHarness(harness) ? `${harness}:default` : DEFAULT_MODEL_ID[harness];
}

const FAVORITES_KEY = "monocode.favoriteModels";
const MODEL_PICKER_TAB_KEY = "monocode.modelPickerTab";
const HIDDEN_PICKER_PROVIDERS_KEY = "monocode.hiddenPickerProviders";
const LAST_MODEL_KEY = "monocode.lastModel";
const LAST_USED_MODEL_KEY = "monocode.lastUsedModel";
const NEW_CHAT_MODEL_KEY = "monocode.newChatModel";
const LAST_MODEL_SETTINGS_KEY = "monocode.lastModelSettings";
const DEFAULT_MODELS_KEY = "monocode.defaultModels";
/** Where the usual agent, its model and each agent's model are kept. */
export const MODEL_CHOICE_KEYS: ReadonlySet<string> = new Set([
  LAST_MODEL_KEY,
  NEW_CHAT_MODEL_KEY,
  DEFAULT_MODELS_KEY,
]);
const RECENT_MODELS_KEY = "monocode.recentModels";
const RECENT_MODEL_LIMIT = 6;

export type ModelPickerTab = "favorites" | HarnessId;
export type NewChatModelMode = "last-used" | "default";

export type LastModelChoice = {
  harness: HarnessId;
  model: string;
  /** The user chose it. Absent when the app filled it in, or an older version saved it. */
  picked?: boolean;
};

const EMPTY_MODELS: AgentModel[] = [];

let overlays: Partial<Record<HarnessId, AgentModel[]>> = {};
let overlayDefaults: Partial<Record<HarnessId, string>> = {};
/** Lists read from the agent itself since the app started, saved or not. */
const discovered = new Set<HarnessId>();
let catalogVersion = 0;
const listeners = new Set<() => void>();

function emit() {
  catalogVersion += 1;
  baseByHarness = null;
  indexById = null;
  allCache = null;
  for (const listener of listeners) listener();
}

// An agent added or removed changes which models there are.
subscribeAddedAgents(emit);

export function subscribeModels(onStoreChange: () => void): () => void {
  listeners.add(onStoreChange);
  return () => {
    listeners.delete(onStoreChange);
  };
}

export function getModelSnapshot(): number {
  return catalogVersion;
}

export function setHarnessModels(harness: HarnessId, models: AgentModel[]) {
  applyHarnessModels(harness, models);
  if (models.length > 0) {
    discovered.add(harness);
    saveCatalog(harness, models);
  }
}

/** For when the last model is known to be gone. An empty discovery is ignored instead, since it can be a failed look. */
export function clearHarnessModels(harness: HarnessId) {
  const { [harness]: _gone, ...defaults } = overlayDefaults;
  discovered.add(harness);
  overlays = { ...overlays, [harness]: [] };
  overlayDefaults = defaults;
  saveCatalog(harness, []);
  emit();
}

/** Take models out of a list. A cut-short or old list stays one that still has to be read again. */
export function dropHarnessModels(harness: HarnessId, gone: (model: AgentModel) => boolean) {
  const left = modelsFor(harness).filter((model) => !gone(model));
  if (!hasFullCatalog(harness)) {
    if (left.length > 0) {
      applyHarnessModels(harness, left);
    } else {
      const { [harness]: _gone, ...defaults } = overlayDefaults;
      overlays = { ...overlays, [harness]: [] };
      overlayDefaults = defaults;
      emit();
    }
    saveCatalog(harness, left, 0);
  } else if (left.length > 0) {
    setHarnessModels(harness, left);
  } else {
    clearHarnessModels(harness);
  }
}

/** Install a cached or forwarded list without recording a new CLI discovery. */
export function applyHarnessModels(harness: HarnessId, models: AgentModel[]) {
  if (models.length === 0) return;
  overlays = { ...overlays, [harness]: models };
  overlayDefaults = {
    ...overlayDefaults,
    [harness]: pickDefaultId(harness, models),
  };
  emit();
}

export function hydrateCachedCatalogs(): void {
  for (const [harness, entry] of Object.entries(loadCachedCatalogs())) {
    if (entry && entry.models.length > 0) applyHarnessModels(harness as HarnessId, entry.models);
  }
}

/** True after a live CLI catalog has replaced the built-in fallback list. */
export function hasLiveCatalog(harness: HarnessId): boolean {
  return overlays[harness] != null;
}

/** Test seam. */
export function resetHarnessModelOverlays() {
  discovered.clear();
  overlays = {};
  overlayDefaults = {};
  emit();
}

/** Empty for OpenCode: it lists models from many companies, so only the user picks one. */
export function defaultModelId(harness: HarnessId): string {
  if (harness === "opencode") return "";
  return overlayDefaults[harness] ?? fallbackModelId(harness);
}

// `modelsFor`/`findModel` sit in render bodies (every session card, every
// provider row, the picker itself), so they must not rebuild the catalog on
// each call. These caches are dropped in `emit()` whenever an overlay lands.
let baseByHarness: Partial<Record<HarnessId, AgentModel[]>> | null = null;
let allCache: AgentModel[] | null = null;
let indexById: Map<string, AgentModel> | null = null;

function baseModelsFor(harness: HarnessId): AgentModel[] {
  if (!baseByHarness) {
    const grouped: Partial<Record<HarnessId, AgentModel[]>> = {};
    for (const model of MODELS) {
      (grouped[model.harness] ??= []).push(model);
    }
    baseByHarness = grouped;
  }
  const known = baseByHarness[harness];
  if (known || !addedAgent(harness)) {
    return known ?? EMPTY_MODELS;
  }
  // Kept, so every render gets the same list.
  return (baseByHarness[harness] = [{ id: fallbackModelId(harness), harness, name: "Default" }]);
}

export function modelsFor(harness: HarnessId): AgentModel[] {
  return overlays[harness] ?? baseModelsFor(harness);
}

export function allModels(): AgentModel[] {
  return (allCache ??= everyHarness().flatMap(modelsFor));
}

export function findModel(id: string): AgentModel | undefined {
  if (!indexById) {
    const index = new Map<string, AgentModel>();
    // First writer wins, matching the previous `allModels().find(...)` order.
    for (const model of allModels()) {
      if (!index.has(model.id)) index.set(model.id, model);
    }
    indexById = index;
  }
  const exact = indexById.get(id);
  if (exact || !id.startsWith(`opencode:${LEGACY_PROVIDER}/`)) {
    return exact;
  }
  const name = id.slice(id.indexOf("/") + 1);
  const provider = legacyProvider(name);
  return provider ? indexById.get(`opencode:${provider}/${name}`) : undefined;
}

/** The bundled list never changes, so index it once for `lookupModel`. */
const bundledById = new Map(MODELS.map((model) => [model.id, model]));

/**
 * Catalog entry for a saved model id, live list first and bundled list second.
 *
 * A live overlay replaces the bundled list rather than adding to it, so a
 * model the CLI stops advertising misses `findModel` entirely. Falling back to
 * the bundle keeps the full native id (`claude:opus-5-5` → `claude-opus-5-5`)
 * instead of re-deriving one from the key, which strips the provider prefix
 * and hands the CLI an id it rejects.
 */
function lookupModel(id: string): AgentModel | undefined {
  return findModel(id) ?? bundledById.get(id);
}

const CLAUDE_ALIAS = /^(opus|sonnet|haiku)$/;

/** Saved sessions can retain unknown ids. A new launch needs evidence that
 * the exact choice is supported, even when only an alias is advertised. */
export function supportsExactModel(harness: HarnessId, id: string): boolean {
  const model = resolveModel(harness, id);
  if (model.harness !== harness || model.id !== id) return false;
  // Only Claude can still launch bundled versions hidden behind a live alias.
  const listed = harness === "claude" ? lookupModel(id) : findModel(id);
  if (listed?.harness === harness) return true;
  const native = comparableNativeId(harness, nativeModelId(model));
  if (harness === "claude" && CLAUDE_ALIAS.test(native)) return true;
  return modelsFor(harness).some(
    (entry) => entry.aliasTarget != null && comparableNativeId(harness, entry.aliasTarget) === native,
  );
}

/** Whether the list is all there is. One restored at startup can be cut short or old. */
function hasFullCatalog(harness: HarnessId): boolean {
  const count = modelsFor(harness).length;
  return hasLiveCatalog(harness) &&
    (discovered.has(harness) || count > MAX_MODELS || catalogFresh(harness));
}

/** An OpenCode model that is no longer offered, such as a rented one turned off. */
export function isModelGone(harness: HarnessId, id: string): boolean {
  return harness === "opencode" &&
    id.includes("/") &&
    hasFullCatalog(harness) &&
    !findModel(resolveModel(harness, id).id);
}

/** What an OpenCode chat shows until the user picks a model. */
const UNPICKED_MODEL: AgentModel = { id: "", harness: "opencode", name: "Pick a model", nativeId: "" };

/** An OpenCode chat that can't run until the user picks a model. */
export function needsModelPick(harness: HarnessId, id: string): boolean {
  return harness === "opencode" && (!resolveModel(harness, id).id || isModelGone(harness, id));
}

export function resolveModel(harness: HarnessId, id?: string): AgentModel {
  const available = modelsFor(harness);
  if (id) {
    // An OpenCode id can come without `opencode:`, and a model's own name can hold a colon.
    if (harness === "opencode" && /^[^:/]+\//.test(id.trim())) {
      id = `opencode:${id.trim()}`;
    }
    const exact = findModel(id);
    if (exact && exact.harness === harness) return exact;
    const slug = nativeIdFrom(id);
    const byNative = available.find(
      (model) => (model.nativeId ?? nativeIdFrom(model.id)) === slug,
    );
    if (byNative) return byNative;
    // OpenCode lists models from many companies. Keep one that has gone, so its
    // chat asks for another instead of moving to some other company's model.
    if (harness === "opencode" && slug.includes("/")) {
      return { id: `opencode:${slug}`, harness, name: slug.slice(slug.lastIndexOf("/") + 1), nativeId: slug };
    }
    if (harness === "opencode") return UNPICKED_MODEL;
    // Keep moving Claude aliases as aliases until the CLI advertises them.
    if (harness === "claude" && CLAUDE_ALIAS.test(slug)) {
      return {
        id: `claude:${slug}`,
        harness,
        name: `Claude ${slug.charAt(0).toUpperCase()}${slug.slice(1)}`,
        nativeId: slug,
      };
    }
    // A versioned id may differ only by Claude's provider prefix. Do not
    // resolve it to a moving alias or another version via a prefix match.
    const comparableSlug = comparableNativeId(harness, slug);
    const hits = available.filter((model) => {
      const native = model.nativeId ?? nativeIdFrom(model.id);
      const comparableNative = comparableNativeId(harness, native);
      return (
        comparableNative.startsWith(comparableSlug) ||
        comparableSlug.startsWith(comparableNative)
      );
    });
    if (/\d/.test(comparableSlug)) {
      const same = hits.find(
        (model) =>
          comparableNativeId(
            harness,
            model.nativeId ?? nativeIdFrom(model.id),
          ) === comparableSlug,
      );
      if (same) return same;
      if (
        harness !== "claude" &&
        hits.length === 1 &&
        !/\d/.test(
          comparableNativeId(
            harness,
            hits[0].nativeId ?? nativeIdFrom(hits[0].id),
          ),
        )
      )
        return hits[0];
    } else if (hits.length === 1) {
      return hits[0];
    } else if (hits.length > 0) {
      return hits[0];
    }
    const bundled = bundledById.get(id);
    if (bundled && bundled.harness === harness) {
      return withAliasSettings(bundled, available);
    }

    // A saved concrete Claude version may be absent from both catalogs.
    // Keep the requested id so a new session does not silently switch models.
    const requested = id.trim();
    if (harness === "claude" && /^claude:[a-z][a-z0-9-]*-\d/.test(requested)) {
      const nativeId = nativeIdForUnknownKey(requested);
      return withAliasSettings(
        { id: requested, harness, name: nativeId, nativeId },
        available,
      );
    }
  }
  if (harness === "opencode") return UNPICKED_MODEL;
  // Codex has no built-in catalog. During startup, retain the saved model
  // until discovery finishes instead of borrowing another provider's model.
  if (available.length === 0) {
    const requested = id?.trim() ?? "";
    const modelId =
      requested &&
      (!requested.includes(":") || requested.startsWith(`${harness}:`))
        ? requested
        : "";
    const nativeId = nativeIdFrom(modelId);
    return {
      id: modelId,
      harness,
      name: nativeId
        ? nativeId
            .replace(/^gpt/i, "GPT")
            .replace(
              /-([a-z])/g,
              (_, letter: string) => `-${letter.toUpperCase()}`,
            )
        : harness.charAt(0).toUpperCase() + harness.slice(1),
      nativeId,
    };
  }
  const fallbackId = defaultModelId(harness);
  return (fallbackId ? findModel(fallbackId) : undefined) ?? available[0];
}

/**
 * A concrete version missing from the live catalog borrows the settings of the
 * alias that launches it. Claude lists Opus 5.5 only as `opus`, so a saved
 * `claude:opus-5-5` would otherwise lose its effort and fast options.
 */
function withAliasSettings(
  model: AgentModel,
  available: AgentModel[],
): AgentModel {
  if (model.settings) return model;
  const native = comparableNativeId(
    model.harness,
    model.nativeId ?? nativeIdFrom(model.id),
  );
  const alias = available.find(
    (item) =>
      item.settings &&
      item.aliasTarget != null &&
      comparableNativeId(item.harness, item.aliasTarget) === native,
  );
  return alias ? { ...model, settings: alias.settings } : model;
}

/** Catalog-reported context window for a model id, when known. */
export function modelContextWindow(id: string): number | undefined {
  const window = findModel(id)?.contextWindow;
  return window && window > 0 ? window : undefined;
}

export function nativeModelId(model: AgentModel | string): string {
  if (typeof model !== "string") {
    return claudeNativeId(
      model.harness,
      model.nativeId ?? nativeIdFrom(model.id),
    );
  }
  const found = lookupModel(model);
  if (found) {
    return claudeNativeId(
      found.harness,
      found.nativeId ?? nativeIdFrom(found.id),
    );
  }
  return nativeIdForUnknownKey(model);
}

/**
 * Last-resort native id for a saved key no catalog knows.
 *
 * Every concrete Claude model is `claude-` plus a digit-bearing slug
 * (`claude:opus-5-5` → `claude-opus-5-5`); only family aliases (`opus`,
 * `sonnet`) reach the CLI bare. Reconstructing from that convention keeps the
 * provider prefix instead of emitting `opus-5-5`, which the CLI rejects.
 */
function nativeIdForUnknownKey(id: string): string {
  const trimmed = id.trim();
  const slug = nativeIdFrom(trimmed);
  const colon = trimmed.indexOf(":");
  const harness = colon >= 0 ? trimmed.slice(0, colon).toLowerCase() : "";
  // Picker keys can use dotted versions (`opus-4.8`), while Claude's CLI
  // expects hyphenated native ids (`claude-opus-4-8`).
  return harness === "claude"
    ? claudeNativeId("claude", slug.replace(/\.(?=\d)/g, "-"))
    : slug;
}

/**
 * Claude's CLI rejects digit-bearing slugs without the `claude-` prefix
 * (`opus-5-5` is invalid; `claude-opus-5-5` and the alias `opus` both work).
 * Live `list_models` can still advertise the short form as `value`.
 */
function claudeNativeId(harness: HarnessId, native: string): string {
  if (harness !== "claude" || !native || native.startsWith("claude-")) {
    return native;
  }
  return /\d/.test(native) ? `claude-${native}` : native;
}

export function defaultModelSettings(
  model: AgentModel,
): Record<string, string> {
  const settings: Record<string, string> = {};
  for (const setting of model.settings ?? []) {
    settings[setting.id] = setting.value;
  }
  return settings;
}

export function mergeModelSettings(
  model: AgentModel,
  current?: Record<string, string>,
): Record<string, string> {
  if (modelsFor(model.harness).length === 0) return { ...current };
  const next = defaultModelSettings(model);
  if (!current) return next;
  for (const setting of model.settings ?? []) {
    const value = compatibleSettingValue(setting, current[setting.id]);
    if (value != null) next[setting.id] = value;
  }
  return next;
}

/**
 * A restored session's settings, checked against a freshly loaded catalog.
 * Keeps only what the session already had (dropping values the model no
 * longer offers) and never fills in catalog defaults: a session started
 * without an effort runs on the agent's own default, and writing the
 * catalog's default in later would switch the running agent on its own.
 */
export function keepModelSettings(
  model: AgentModel,
  current: Record<string, string> = {},
): Record<string, string> {
  // Without the live catalog the bundled model lists no settings: checking
  // against it would drop the chosen effort (the effort-meter smoke).
  // An OpenCode model missing from the list lists none either, and may come back.
  if (
    modelsFor(model.harness).length === 0 ||
    !hasLiveCatalog(model.harness) ||
    (model.harness === "opencode" && !findModel(model.id))
  )
    return { ...current };
  const next: Record<string, string> = {};
  const known = new Map((model.settings ?? []).map((s) => [s.id, s]));
  for (const [id, raw] of Object.entries(current)) {
    const setting = known.get(id);
    if (!setting) continue;
    const value =
      setting.kind === "select" ? compatibleSettingValue(setting, raw) : raw;
    if (value != null) next[id] = value;
  }
  return next;
}

const EFFORT_SETTING_IDS = new Set([
  "effort",
  "reasoning",
  "reasoningEffort",
  // Cursor names it differently per model: Gemini and newer Claude use this.
  "reasoning_effort",
  // Pi and OMP expose their reasoning level as a `thinking` select.
  "thinking",
  // OpenCode exposes reasoning levels as `variant`; treat it as effort so the
  // standalone effort control and dedup behave like Codex/Cursor/Grok.
  "variant",
]);

/** True for the select setting ids that control reasoning effort. */
export function isEffortSettingId(id: string): boolean {
  return EFFORT_SETTING_IDS.has(id);
}

/** The select setting that controls reasoning effort for this model, if any. */
export function modelEffortSetting(
  model: AgentModel,
): ModelSetting | undefined {
  return model.settings?.find(
    (setting) =>
      setting.kind === "select" && EFFORT_SETTING_IDS.has(setting.id),
  );
}

export function modelEffortLabel(
  model: AgentModel,
  values?: Record<string, string>,
): string | undefined {
  const setting = modelEffortSetting(model);
  if (!setting) return undefined;
  const value = values?.[setting.id] ?? setting.value;
  return (
    setting.options.find((option) => option.value === value)?.label ?? value
  );
}

/** Last chosen effort/fast/etc., applied to any model that supports those values. */
export function preferredModelSettings(
  model: AgentModel,
  current?: Record<string, string>,
): Record<string, string> {
  if (modelsFor(model.harness).length === 0) {
    return withLastEffortBeforeCatalog(model, { ...current }, current);
  }
  // A new session starts at most on High (or the session's own level):
  // the reply's Effort line raises it when a task needs more.
  const stored = cappedStartSettings(
    loadLastModelSettings(),
    modelEffortSetting(model)?.id,
    current,
    model.harness === "claude",
  );
  const merged = mergeModelSettings(model, { ...current, ...stored });
  return withLastEffortBeforeCatalog(model, merged, current);
}

/**
 * Before the agent's live catalog arrives, the bundled model has no effort
 * setting, so the merge drops the last chosen effort and the session would
 * start on the agent's default. Carry it (held to the start cap) instead.
 */
function withLastEffortBeforeCatalog(
  model: AgentModel,
  merged: Record<string, string>,
  current?: Record<string, string>,
): Record<string, string> {
  if (hasLiveCatalog(model.harness) || model.settings?.length) return merged;
  const last = loadLastModelSettings();
  // Codex turn/start reads only reasoningEffort, even before discovery.
  const id =
    model.harness === "codex"
      ? "reasoningEffort"
      : model.harness === "claude" && last.effort != null
        ? "effort"
        : Object.keys(last).find((key) => EFFORT_SETTING_IDS.has(key));
  if (!id || last[id] == null || merged[id] != null) return merged;
  const capped = cappedStartSettings(
    { [id]: last[id]! },
    id,
    current,
    model.harness === "claude",
  );
  return { ...merged, [id]: capped[id]! };
}

export function loadLastModelSettings(): Record<string, string> {
  try {
    const raw = localStorage.getItem(LAST_MODEL_SETTINGS_KEY);
    if (!raw) return {};
    return parseStringRecord(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function saveLastModelSettings(
  settings: Record<string, string>,
  mode: "overwrite" | "fill" = "overwrite",
) {
  const prev = loadLastModelSettings();
  const incoming = parseStringRecord(settings);
  const next =
    mode === "fill" ? { ...incoming, ...prev } : { ...prev, ...incoming };
  try {
    localStorage.setItem(LAST_MODEL_SETTINGS_KEY, JSON.stringify(next));
  } catch {
    // private mode / quota
  }
}

/** Compound launch id, e.g. `claude-opus-4-8[effort=high,fast=false]`. */
export function encodeModelLaunchId(
  modelId: string,
  settings?: Record<string, string>,
): string {
  const model = lookupModel(modelId);
  const native = nativeModelId(model ?? modelId);
  const defs = model?.settings ?? [];
  if (!native || defs.length === 0) return native;
  const parts = defs.map(
    (setting) => `${setting.id}=${settings?.[setting.id] ?? setting.value}`,
  );
  return `${native}[${parts.join(",")}]`;
}

export function loadFavoriteModels(): string[] {
  try {
    const raw = localStorage.getItem(FAVORITES_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === "string");
  } catch {
    return [];
  }
}

export function saveFavoriteModels(ids: string[]) {
  try {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(ids));
  } catch {
    // private mode / quota
  }
}

function isHarnessId(value: string): value is HarnessId {
  return isKnownHarness(value);
}

export function loadModelPickerTab(): ModelPickerTab {
  try {
    const raw = localStorage.getItem(MODEL_PICKER_TAB_KEY);
    if (!raw) return "favorites";
    if (raw === "favorites") return "favorites";
    if (isHarnessId(raw)) return raw;
    return "favorites";
  } catch {
    return "favorites";
  }
}

export function saveModelPickerTab(tab: ModelPickerTab) {
  try {
    localStorage.setItem(MODEL_PICKER_TAB_KEY, tab);
  } catch {
    // private mode / quota
  }
}

let pickerVisibilityVersion = 0;
const pickerVisibilityListeners = new Set<() => void>();

function emitPickerVisibility() {
  pickerVisibilityVersion += 1;
  for (const listener of pickerVisibilityListeners) listener();
}

export function subscribePickerVisibility(
  onStoreChange: () => void,
): () => void {
  // Another window's change arrives as a storage event.
  const onStorage = (event: StorageEvent) => {
    if (event.key === HIDDEN_PICKER_PROVIDERS_KEY || event.key === null) {
      emitPickerVisibility();
    }
  };
  pickerVisibilityListeners.add(onStoreChange);
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    pickerVisibilityListeners.delete(onStoreChange);
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

export function getPickerVisibilitySnapshot(): number {
  return pickerVisibilityVersion;
}

export function loadHiddenPickerProviders(): HarnessId[] {
  try {
    const raw = localStorage.getItem(HIDDEN_PICKER_PROVIDERS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (id): id is HarnessId => typeof id === "string" && isHarnessId(id),
    );
  } catch {
    return [];
  }
}

export function isPickerProviderVisible(id: HarnessId): boolean {
  return !loadHiddenPickerProviders().includes(id);
}

export function savePickerProviderVisible(id: HarnessId, visible: boolean) {
  const hidden = new Set(loadHiddenPickerProviders());
  if (visible) hidden.delete(id);
  else hidden.add(id);
  try {
    localStorage.setItem(
      HIDDEN_PICKER_PROVIDERS_KEY,
      JSON.stringify([...hidden]),
    );
  } catch {
    // private mode / quota
  }
  emitPickerVisibility();
}

/**
 * Installed providers the user has not hidden appear as picker tabs.
 * Before the first probe we keep them visible so the tab strip does not
 * collapse to Favorites and then jump once CLIs are found.
 */
export function showProviderInModelPicker(
  id: HarnessId,
  installed: boolean,
  probed: boolean,
): boolean {
  if (!isPickerProviderVisible(id)) return false;
  if (!isHarnessFeatureEnabled(id)) return false;
  return !probed || installed;
}

export function modelPickerTabs(
  available: (id: HarnessId) => boolean,
  harnesses: readonly HarnessId[] = everyHarness(),
): ModelPickerTab[] {
  return ["favorites", ...harnesses.filter(available)];
}

export function coerceModelPickerTab(
  tab: ModelPickerTab,
  available: (id: HarnessId) => boolean,
  harnesses?: readonly HarnessId[],
): ModelPickerTab {
  const tabs = modelPickerTabs(available, harnesses);
  return tabs.includes(tab) ? tab : "favorites";
}

export function stepModelPickerTab(
  tab: ModelPickerTab,
  delta: -1 | 1,
  available: (id: HarnessId) => boolean,
): ModelPickerTab {
  const tabs = modelPickerTabs(available);
  if (tabs.length === 0) return tab;
  const index = tabs.indexOf(tab);
  const from = index < 0 ? 0 : index;
  return tabs[(from + delta + tabs.length) % tabs.length] ?? tab;
}

export function loadDefaultModels(): Partial<Record<HarnessId, string>> {
  try {
    const raw = localStorage.getItem(DEFAULT_MODELS_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Partial<Record<HarnessId, string>> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (isHarnessId(key) && typeof value === "string" && value) {
        out[key] = value;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveDefaultModel(harness: HarnessId, model: string) {
  const next = { ...loadDefaultModels(), [harness]: model };
  try {
    localStorage.setItem(DEFAULT_MODELS_KEY, JSON.stringify(next));
  } catch {
    // private mode / quota
  }
}

/**
 * The model the user picked for this provider: the project's, then the last one
 * picked and the saved default. Undefined when they never picked one, and never a
 * guess from the catalog. Recent models don't count: sending adds to those, also
 * with a model the app filled in. Once the full live list is known, a pick
 * it no longer has is passed over.
 */
export function chosenModelId(harness: HarnessId, cwd?: string): string | undefined {
  const project = loadProjectProviderSettings(cwd);
  const lastUsed = loadLastUsedModel();
  const last = loadLastModelChoice();
  const picks = [
    project.models?.[harness],
    project.defaultHarness === harness ? project.defaultModel : undefined,
    lastUsed?.harness === harness && lastUsed.picked ? lastUsed.model : undefined,
    loadDefaultModels()[harness],
    last?.harness === harness ? last.model : undefined,
  ].filter((model): model is string => Boolean(model?.trim()));
  return hasFullCatalog(harness)
    ? picks.find((model) => supportsExactModel(harness, model))
    : picks[0];
}

/** User-picked model for a provider, else the catalog default. OpenCode has none: then it is empty. */
export function preferredModelId(harness: HarnessId): string {
  const saved = loadDefaultModels()[harness];
  if (saved) return saved;
  const last = loadLastModelChoice();
  if (last?.harness === harness && last.model) return last.model;
  const lastUsed = loadLastUsedModel();
  if (harness === "opencode" && lastUsed?.harness === harness && lastUsed.picked) return lastUsed.model;
  return defaultModelId(harness);
}

/**
 * `preferred` unless the project hides it, or is a client project that keeps it
 * out, in which case the first provider the project still allows. Falls back to
 * `preferred` when a project has hidden everything, so a conversation always has
 * a provider.
 */
export function firstEnabledHarness(
  cwd: string | undefined,
  preferred: HarnessId,
): HarnessId {
  const hidden = new Set(loadProjectProviderSettings(cwd).hidden ?? []);
  const enabled = (id: HarnessId) =>
    !hidden.has(id) &&
    !projectWallBlocks(id, cwd) &&
    showProviderInModelPicker(
      id,
      isHarnessAvailable(id),
      hasProbedHarnessAvailability(),
    );
  if (enabled(preferred)) return preferred;
  return everyHarness().find(enabled) ?? preferred;
}

/** Provider + model new conversations should start with. */
export function defaultSessionChoice(cwd?: string): LastModelChoice {
  const project = loadProjectProviderSettings(cwd);
  const lastUsed =
    !project.defaultHarness && loadNewChatModelMode() === "last-used"
      ? loadLastUsedModel()
      : null;
  const harness = firstEnabledHarness(
    cwd,
    project.defaultHarness ??
      lastUsed?.harness ??
      loadLastModelChoice()?.harness ??
      "cursor",
  );
  const model =
    project.models?.[harness] ??
    (project.defaultHarness === harness ? project.defaultModel : undefined) ??
    (lastUsed?.harness === harness && (lastUsed.picked || harness !== "opencode") ? lastUsed.model : undefined) ??
    preferredModelId(harness);
  return { harness, model };
}

export function loadNewChatModelMode(): NewChatModelMode {
  try {
    return localStorage.getItem(NEW_CHAT_MODEL_KEY) === "default"
      ? "default"
      : "last-used";
  } catch {
    return "last-used";
  }
}

export function saveNewChatModelMode(mode: NewChatModelMode) {
  try {
    localStorage.setItem(NEW_CHAT_MODEL_KEY, mode);
  } catch {
    // private mode / quota
  }
}

function loadStoredModelChoice(key: string): LastModelChoice | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed != null &&
      "harness" in parsed &&
      "model" in parsed &&
      typeof (parsed as LastModelChoice).harness === "string" &&
      typeof (parsed as LastModelChoice).model === "string" &&
      isHarnessId((parsed as LastModelChoice).harness)
    ) {
      return parsed as LastModelChoice;
    }
    return null;
  } catch {
    return null;
  }
}

function saveStoredModelChoice(key: string, harness: HarnessId, model: string, picked = false) {
  try {
    localStorage.setItem(key, JSON.stringify({ harness, model, ...(picked ? { picked } : {}) }));
  } catch {
    // private mode / quota
  }
}

export function loadLastModelChoice(): LastModelChoice | null {
  return loadStoredModelChoice(LAST_MODEL_KEY);
}

export function saveLastModelChoice(harness: HarnessId, model: string) {
  saveDefaultModel(harness, model);
  saveStoredModelChoice(LAST_MODEL_KEY, harness, model);
}

export function loadLastUsedModel(): LastModelChoice | null {
  const choice = loadStoredModelChoice(LAST_USED_MODEL_KEY);
  // OpenCode can be the last agent used before a model was picked for it.
  return choice?.model.trim() || choice?.harness === "opencode" ? choice : null;
}

/** Not `picked` when the app filled the model in: new chats follow it (not in OpenCode), private text doesn't. */
export function saveLastUsedModel(harness: HarnessId, model: string, picked = true) {
  saveStoredModelChoice(LAST_USED_MODEL_KEY, harness, model, picked);
}

export function loadRecentModelChoices(): LastModelChoice[] {
  try {
    const raw = localStorage.getItem(RECENT_MODELS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const choices: LastModelChoice[] = [];
    for (const item of parsed) {
      if (
        typeof item !== "object" ||
        item == null ||
        !("harness" in item) ||
        !("model" in item) ||
        typeof (item as LastModelChoice).harness !== "string" ||
        typeof (item as LastModelChoice).model !== "string" ||
        !isHarnessId((item as LastModelChoice).harness)
      ) {
        continue;
      }
      const choice = item as LastModelChoice;
      const key = `${choice.harness}\0${choice.model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      choices.push(choice);
      if (choices.length === RECENT_MODEL_LIMIT) break;
    }
    return choices;
  } catch {
    return [];
  }
}

export function saveRecentModelChoice(
  harness: HarnessId,
  model: string,
): LastModelChoice[] {
  if (!model) return loadRecentModelChoices();
  const next = [
    { harness, model },
    ...loadRecentModelChoices().filter(
      (choice) => choice.harness !== harness || choice.model !== model,
    ),
  ].slice(0, RECENT_MODEL_LIMIT);
  try {
    localStorage.setItem(RECENT_MODELS_KEY, JSON.stringify(next));
  } catch {
    // private mode / quota
  }
  return next;
}

function parseStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
}

/** Cursor CLI uses `extra-high`; Claude uses `xhigh`. */
const SETTING_VALUE_ALIASES: Record<string, string> = {
  "extra-high": "xhigh",
  xhigh: "extra-high",
};

function compatibleSettingValue(
  setting: ModelSetting,
  value: string | undefined,
): string | undefined {
  if (value == null) return undefined;
  if (setting.options.some((option) => option.value === value)) return value;
  const alias = SETTING_VALUE_ALIASES[value];
  if (alias && setting.options.some((option) => option.value === alias)) {
    return alias;
  }
  return undefined;
}

function nativeIdFrom(id: string): string {
  const trimmed = id.trim();
  const colon = trimmed.indexOf(":");
  const slug = colon >= 0 ? trimmed.slice(colon + 1) : trimmed;
  const bracket = slug.indexOf("[");
  return bracket >= 0 ? slug.slice(0, bracket) : slug;
}

/** Match Claude ids with and without the provider prefix. */
function comparableNativeId(harness: HarnessId, id: string): string {
  return harness === "claude" ? id.replace(/^claude-/, "") : id;
}

function pickDefaultId(harness: HarnessId, models: AgentModel[]): string {
  if (harness === "claude") {
    return (
      models.find((model) => model.nativeId === "claude-sonnet-5")?.id ??
      models.find((model) => model.nativeId === "sonnet")?.id ??
      models.find((model) => model.id === DEFAULT_MODEL_ID.claude)?.id ??
      models[0]?.id ??
      DEFAULT_MODEL_ID.claude
    );
  }
  if (harness === "cursor") {
    return (
      models.find((model) => model.nativeId === "composer-2.5")?.id ??
      models.find(
        (model) => model.nativeId === "default" || model.nativeId === "auto",
      )?.id ??
      models[0]?.id ??
      DEFAULT_MODEL_ID.cursor
    );
  }
  if (harness === "codex") {
    return models[0]?.id ?? "";
  }
  if (harness === "grok") {
    return (
      models.find((model) => model.nativeId === "grok-4.6")?.id ??
      models.find((model) => model.id === DEFAULT_MODEL_ID.grok)?.id ??
      models[0]?.id ??
      DEFAULT_MODEL_ID.grok
    );
  }
  if (harness === "fx") {
    const preferred = [
      "zai/glm-5.2-fast",
      "zai/glm-5.2",
      "zai/glm-4.7-flash",
      "zai/glm-4.7",
      "openai/gpt-5.2",
    ];
    for (const nativeId of preferred) {
      const hit = models.find((model) => model.nativeId === nativeId);
      if (hit) return hit.id;
    }
    return (
      models.find((model) => model.id === DEFAULT_MODEL_ID.fx)?.id ??
      models[0]?.id ??
      DEFAULT_MODEL_ID.fx
    );
  }
  return (
    models.find((model) => model.id === fallbackModelId(harness))?.id ??
    models[0]?.id ??
    fallbackModelId(harness)
  );
}

try {
  if (typeof localStorage !== "undefined") hydrateCachedCatalogs();
} catch {
  // Catalog hydration is optional when webview storage is unavailable.
}
