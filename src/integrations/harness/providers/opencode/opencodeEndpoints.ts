import type { OpenCodeConfigFiles } from "../../core/child";
import { asRecord, stringField } from "./opencodeProtocol";

/** The user's own OpenAI-compatible servers, kept as entries in OpenCode's
 * global settings file so the terminal, the window and the engine all see
 * them. OpenCode 2 reads the version 1 shape, so there is one shape to write. */

export type OwnEndpoint = {
  id: string;
  name: string;
  url: string;
  models: string[];
  limits?: Record<string, { context: number; output: number }>;
  /** Only when it is known whether a model can see pictures; what the file says stays otherwise. */
  images?: Record<string, boolean>;
};

export type ConfigEdit = {
  file: keyof OpenCodeConfigFiles;
  expected: string | null;
  text: string;
};

const COMPATIBLE = "@ai-sdk/openai-compatible";
const SCHEMA = "https://opencode.ai/config.json";

export const HAS_COMMENTS =
  "Your OpenCode settings file has comments in it, so Clupiler won't rewrite it. Change this one in ~/.config/opencode by hand.";
export const NOT_JSON =
  "Your OpenCode settings file in ~/.config/opencode has a mistake in it. Fix that first, then try again.";

/** JSON with comments and trailing commas, or null when it isn't an object. */
export function parseJsonc(text: string): Record<string, unknown> | null {
  let plain = "";
  for (let i = 0; i < text.length; ) {
    const char = text[i]!;
    if (char === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') {
        end += text[end] === "\\" ? 2 : 1;
      }
      plain += text.slice(i, end + 1);
      i = end + 1;
    } else if (char === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") {
        i += 1;
      }
    } else if (char === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      if (char === "}" || char === "]") {
        plain = plain.replace(/,\s*$/, "");
      }
      plain += char;
      i += 1;
    }
  }
  try {
    return asRecord(JSON.parse(plain)) ?? null;
  } catch {
    return null;
  }
}

function parseStrict(text: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(text)) ?? null;
  } catch {
    return null;
  }
}

function endpointFrom(id: string, value: unknown): OwnEndpoint | null {
  const entry = asRecord(value);
  // `package` and `settings` are OpenCode 2's own names for the same things.
  const url =
    stringField(asRecord(entry?.options), "baseURL") ??
    stringField(asRecord(entry?.settings), "baseURL");
  const kind = stringField(entry, "npm") ?? stringField(entry, "package");
  if (!entry || !url || !kind?.includes(COMPATIBLE)) {
    return null;
  }
  const models = asRecord(entry.models) ?? {};
  const limits: Record<string, { context: number; output: number }> = {};
  for (const [model, value] of Object.entries(models)) {
    const limit = asRecord(asRecord(value)?.limit);
    if (
      typeof limit?.context === "number" &&
      Number.isFinite(limit.context) &&
      typeof limit.output === "number" &&
      Number.isFinite(limit.output)
    ) {
      limits[model] = { context: limit.context, output: limit.output };
    }
  }
  return {
    id,
    name: stringField(entry, "name") ?? id,
    url,
    models: Object.keys(models),
    ...(Object.keys(limits).length ? { limits } : {}),
  };
}

export function readEndpoints(files: OpenCodeConfigFiles): OwnEndpoint[] {
  const found = new Map<string, OwnEndpoint>();
  for (const text of [files.json, files.jsonc]) {
    const config = text ? parseJsonc(text) : null;
    for (const entries of [config?.provider, config?.providers]) {
      for (const [id, value] of Object.entries(asRecord(entries) ?? {})) {
        const endpoint = endpointFrom(id, value);
        if (endpoint) {
          found.set(id, endpoint);
        }
      }
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function sameLimits(
  left: OwnEndpoint["limits"],
  right: OwnEndpoint["limits"],
): boolean {
  const from = Object.entries(left ?? {});
  const to = new Map(Object.entries(right ?? {}));
  return (
    from.length === to.size &&
    from.every(([id, limit]) => {
      const other = to.get(id);
      return other?.context === limit.context && other.output === limit.output;
    })
  );
}

export function sameEndpoint(a: OwnEndpoint, b: OwnEndpoint | undefined): boolean {
  return (
    !!b &&
    a.name === b.name &&
    a.url === b.url &&
    a.models.join("\n") === b.models.join("\n") &&
    sameLimits(a.limits, b.limits)
  );
}

/** A short id from the name, never one that is already in use. */
export function endpointId(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/, "") || "my-server";
  let id = base;
  for (let n = 2; used.has(id); n += 1) {
    id = `${base}-${n}`;
  }
  return id;
}

function serialize(config: Record<string, unknown>, before: string | null): string {
  const indent = /\n([ \t]+)"/.exec(before ?? "")?.[1] ?? "  ";
  return `${JSON.stringify(config, null, indent)}\n`;
}

function holds(text: string | null, id: string): boolean {
  const config = text ? parseJsonc(text) : null;
  return [config?.provider, config?.providers].some((entries) =>
    Object.keys(asRecord(entries) ?? {}).includes(id),
  );
}

/** Whether either file has an entry by this name, also one `readEndpoints` leaves out. */
export function holdsEntry(files: OpenCodeConfigFiles, id: string): boolean {
  return holds(files.json, id) || holds(files.jsonc, id);
}

function refuse(text: string): never {
  throw new Error(parseJsonc(text) ? HAS_COMMENTS : NOT_JSON);
}

/** The file to change: the one already holding the entry, else one that can
 * be rewritten without losing a comment, else one that doesn't exist yet.
 * When both hold it, opencode.jsonc is the one OpenCode goes by. */
function fileFor(files: OpenCodeConfigFiles, id: string): keyof OpenCodeConfigFiles {
  const order = ["json", "jsonc"] as const;
  const owner = (["jsonc", "json"] as const).find((file) => holds(files[file], id));
  if (owner) {
    if (!parseStrict(files[owner]!)) {
      refuse(files[owner]!);
    }
    return owner;
  }
  const strict = order.find((file) => files[file] !== null && parseStrict(files[file]!));
  return strict ?? order.find((file) => !files[file]?.trim()) ?? refuse(files.json!);
}

/** OpenCode sends pictures only to a model whose entry says it takes them. */
function withImages(model: unknown, images: boolean | undefined): unknown {
  if (images === undefined) {
    return model;
  }
  const { attachment: _attachment, modalities: _modalities, ...rest } = asRecord(model) ?? {};
  return images
    ? { ...rest, attachment: true, modalities: { input: ["text", "image"], output: ["text"] } }
    : rest;
}

/** Add or change an endpoint, keeping everything else in the file. */
export function saveEndpointEdit(
  files: OpenCodeConfigFiles,
  endpoint: OwnEndpoint,
): ConfigEdit {
  const file = fileFor(files, endpoint.id);
  const before = files[file];
  const config = (before ? parseStrict(before) : null) ?? { $schema: SCHEMA };
  const v2Entry = asRecord(asRecord(config.providers)?.[endpoint.id]);
  const section = v2Entry ? "providers" : "provider";
  const entries = asRecord(config[section]) ?? {};
  const old = asRecord(entries[endpoint.id]) ?? {};
  const oldModels = asRecord(old.models) ?? {};
  const place = v2Entry ? "settings" : "options";
  const next = {
    ...old,
    name: endpoint.name,
    ...(v2Entry ? {} : { npm: COMPATIBLE }),
    [place]: { ...asRecord(old[place]), baseURL: endpoint.url },
    models: Object.fromEntries(
      endpoint.models.map((id) => {
        const oldModel = withImages(oldModels[id] ?? { name: id }, endpoint.images?.[id]);
        const limit = endpoint.limits?.[id];
        if (!limit) {
          return [id, oldModel];
        }
        return [
          id,
          {
            ...(asRecord(oldModel) ?? { name: id }),
            limit: { context: limit.context, output: limit.output },
          },
        ];
      }),
    ),
  };
  return {
    file,
    expected: before,
    text: serialize(
      { ...config, [section]: { ...entries, [endpoint.id]: next } },
      before,
    ),
  };
}

/** Take an endpoint out again, or null when no file holds it. */
export function removeEndpointEdit(
  files: OpenCodeConfigFiles,
  id: string,
): ConfigEdit | null {
  if (!holdsEntry(files, id)) {
    return null;
  }
  const file = fileFor(files, id);
  const before = files[file]!;
  const config = { ...parseStrict(before)! };
  for (const section of ["provider", "providers"]) {
    const entries = asRecord(config[section]);
    if (!entries || !(id in entries)) {
      continue;
    }
    const { [id]: _gone, ...rest } = entries;
    if (Object.keys(rest).length > 0) {
      config[section] = rest;
    } else {
      delete config[section];
    }
  }
  return { file, expected: before, text: serialize(config, before) };
}

/** What the user typed, as a base address OpenCode can use. */
export function endpointUrl(typed: string): string {
  const text = typed.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
  } catch {
    throw new Error("That doesn't look like an address. Try http://127.0.0.1:8000/v1");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Use an address that starts with http:// or https://");
  }
  if (url.username || url.password) {
    throw new Error("Leave the password out of the address and put it in the key box.");
  }
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "").replace(/\/(?:chat\/completions|models)$/, "");
}

/** Plain http is fine on this computer and on private networks (home, office,
 * Tailscale). Anywhere else a key could be read on the way. */
export function sendsKeyInTheOpen(url: string): boolean {
  const { protocol, hostname } = new URL(url);
  if (protocol !== "http:") {
    return false;
  }
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    host === "localhost" ||
    host === "::1" ||
    /\.(?:localhost|local|internal|lan|home\.arpa|ts\.net)$/.test(host)
  ) {
    return false;
  }
  if (/^f[cd][0-9a-f]{2}:|^fe[89ab][0-9a-f]:/.test(host)) {
    return false;
  }
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) {
    // A bare name ("gpu-box") only resolves on the user's own network.
    return host.includes(".") || host.includes(":");
  }
  const [a, b] = parts as [number, number, number, number];
  return !(
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}
