import { createHash, type Hash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { get, type IncomingMessage } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";

export function openCodeAuthPath(env: NodeJS.ProcessEnv): string {
  const data = env.XDG_DATA_HOME || join(env.HOME ?? homedir(), ".local", "share");
  return join(data, "opencode", "auth.json");
}

async function readOptional(path: string): Promise<Buffer> {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return Buffer.alloc(0);
    }
    throw new Error("Could not read OpenCode settings");
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

function parseObject(bytes: Buffer): Record<string, unknown> | undefined {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return record(JSON.parse(text));
  } catch {
    return undefined;
  }
}

// Match opencode_store.rs. Length-prefix raw files, sort object keys by UTF-8
// bytes and encode numbers as doubles so JSON formatting never changes a login.
function hashBytes(hash: Hash, bytes: Buffer): void {
  hash.update(`${bytes.length}:`).update(bytes);
}

function hashValue(hash: Hash, value: unknown): void {
  if (Array.isArray(value)) {
    hash.update("[");
    for (const item of value) {
      hashValue(hash, item);
    }
    hash.update("]");
  } else if (value && typeof value === "object") {
    hash.update("{");
    const entries = Object.entries(value);
    entries.sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    for (const [key, item] of entries) {
      hash.update(JSON.stringify(key));
      hashValue(hash, item);
    }
    hash.update("}");
  } else if (typeof value === "number") {
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleBE(value);
    hash.update("d").update(bytes);
  } else {
    hash.update(JSON.stringify(value ?? null));
  }
}

function loginFields(value: unknown): unknown[] {
  const entry = record(value) ?? {};
  switch (entry.type) {
    case "api":
      return [entry.type, entry.key, entry.metadata];
    case "wellknown":
      return [entry.type, entry.key, entry.token];
    case "oauth":
      return [entry.type, entry.accountId];
    default:
      return [entry.type];
  }
}

export async function openCodeState(env: NodeJS.ProcessEnv, remember?: (secrets: string[]) => void): Promise<{
  stamp: string;
  names: Record<string, string>;
}> {
  const config = env.XDG_CONFIG_HOME || join(env.HOME ?? homedir(), ".config");
  const hash = createHash("sha256");
  const auth = await readOptional(openCodeAuthPath(env));
  const entries = parseObject(auth);
  if (entries) {
    remember?.(fileSecrets(entries));
    const logins = Object.entries(entries).map(([id, value]) => [id, loginFields(value)]);
    hashValue(hash, Object.fromEntries(logins));
  } else {
    hashBytes(hash, auth);
  }

  const names = new Map<string, string>();
  for (const file of ["config.json", "opencode.json", "opencode.jsonc"]) {
    const bytes = await readOptional(join(config, "opencode", file));
    hashBytes(hash, bytes);
    if (file === "config.json") {
      continue;
    }
    const settings = parseObject(bytes);
    for (const group of [settings?.provider, settings?.providers]) {
      for (const [id, value] of Object.entries(record(group) ?? {})) {
        const name = record(value)?.name;
        if (typeof name === "string") {
          names.set(id, name);
        }
      }
    }
  }
  return { stamp: hash.digest("hex"), names: Object.fromEntries(names) };
}

async function credentialSecrets(
  url: URL,
  headers: Record<string, string> | undefined,
  remember?: (secrets: string[]) => void,
): Promise<string[] | undefined> {
  // A direct request to the validated loopback origin never follows redirects.
  const endpoint = new URL("/api/credential", url);
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(endpoint, { headers, agent: false, signal: AbortSignal.timeout(2_000) }, resolve)
      .on("error", reject);
  });
  if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
    response.destroy();
    return undefined;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > 1024 * 1024) {
      return undefined;
    }
    chunks.push(chunk);
  }
  const items = parseObject(Buffer.concat(chunks))?.data;
  if (!Array.isArray(items)) {
    return undefined;
  }
  const secrets: string[] = [];
  let complete = true;
  for (const item of items) {
    const value = record(record(item)?.value);
    const before = secrets.length;
    for (const field of [value?.key, value?.access, value?.refresh]) {
      if (typeof field === "string" && field.length) {
        secrets.push(field);
      } else if (field !== undefined) {
        complete = false;
      }
    }
    if (secrets.length === before) {
      complete = false;
    }
  }
  remember?.(secrets);
  return complete ? secrets : undefined;
}

export async function openCodeSecrets(
  env: NodeJS.ProcessEnv,
  url?: URL,
  headers?: Record<string, string>,
  remember?: (secrets: string[]) => void,
): Promise<string[] | undefined> {
  if (url?.pathname.startsWith("/api/")) {
    return credentialSecrets(url, headers, remember).catch(() => undefined);
  }
  let auth;
  try {
    auth = parseObject(await readFile(openCodeAuthPath(env)));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
  }
  if (!auth) {
    return undefined;
  }
  const secrets = fileSecrets(auth);
  remember?.(secrets);
  return secrets;
}

function fileSecrets(auth: Record<string, unknown>): string[] {
  const secrets: string[] = [];
  for (const value of Object.values(auth)) {
    const entry = record(value);
    if (!entry) {
      continue;
    }
    const fields = entry.type === "api" ? [entry.key]
      : entry.type === "wellknown" ? [entry.key, entry.token]
      : entry.type === "oauth" ? [entry.access, entry.refresh] : [];
    for (const field of fields) {
      if (typeof field === "string" && field.length > 0) {
        secrets.push(field);
      }
    }
  }
  return secrets;
}
