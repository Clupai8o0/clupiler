import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Storage, OrchestrationRun } from "../src/features/orchestration/model/orchestration";
import { normalizeOrchestrationRun } from "../src/features/orchestration/model/orchestrationState";

export async function atomicPrivateWrite(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function safeId(id: string): string {
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(id)) {
    throw new Error("Invalid orchestration ID");
  }
  return id;
}

/** Canonicalize an existing ancestor and retain the suffix of a new path. */
export async function resolveWritePath(path: string): Promise<string> {
  if (!isAbsolute(path)) {
    throw new Error("Reported write paths must be absolute");
  }
  try {
    await lstat(path); // An existing dangling link must fail realpath, not become a new file.
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    return join(await resolveWritePath(dirname(path)), basename(path));
  }
  return realpath(path);
}

export async function resolveScopes(cwd: string, files: string[]): Promise<string[]> {
  if (files.length > 64) {
    throw new Error("At most 64 write scopes per task");
  }
  const root = await realpath(cwd);
  return Promise.all(files.map(async (file) => {
    if (!file || file.includes("\0") || isAbsolute(file) || /^[a-z]:/i.test(file) ||
      file.replace(/\\/g, "/").split("/").some((part) => part === ".." || part === ".git")) {
      throw new Error(`Invalid write scope "${file}": use a project-relative path`);
    }
    const path = await resolveWritePath(resolve(root, file));
    const suffix = relative(root, path);
    if (suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) {
      throw new Error(`Invalid write scope "${file}": path escapes the checkout`);
    }
    return path;
  }));
}

export class DamagedRunFile extends Error {
  readonly keptAs: string;

  constructor(readonly leadId: string, readonly keptAt: string) {
    super(`Damaged run for ${leadId} kept at ${keptAt}`);
    this.keptAs = basename(keptAt);
  }
}

async function setAside(id: string, path: string): Promise<never> {
  const stamp = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "");
  const base = `${path}.damaged-${stamp}`;
  let keptAt = base;
  // Reserve the name first: rename alone would replace an earlier damaged file.
  for (;;) {
    try {
      await writeFile(keptAt, "", { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      keptAt = `${base}-${randomUUID().slice(0, 8)}`;
    }
  }
  try {
    await rename(path, keptAt);
  } catch (error) {
    await rm(keptAt, { force: true }); // Only the empty reservation.
    throw error;
  }
  throw new DamagedRunFile(id, keptAt);
}

export function orchestrationStorage(directory: string, cliPath?: string): Storage {
  return {
    save: (run) => atomicPrivateWrite(join(directory, "orchestration", `${safeId(run.leadId)}.json`), `${JSON.stringify(run)}\n`),
    async load(id) {
      const path = resolve(directory, "orchestration", `${safeId(id)}.json`);
      let raw: string;
      try {
        raw = await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return null;
        }
        throw error;
      }
      let run: OrchestrationRun;
      try {
        run = JSON.parse(raw);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return setAside(id, path);
      }
      if (!run || (run.version !== 1 && run.version !== 2) || run.leadId !== id || !Array.isArray(run.tasks)
        || !run.tasks.every((task) => typeof task?.id === "string" && typeof task.sessionId === "string" && typeof task.status === "string")) {
        return setAside(id, path);
      }
      let normal: OrchestrationRun;
      try {
        normal = normalizeOrchestrationRun(run);
      } catch {
        // The bytes were read: what they hold is not a run, so waiting will not help.
        return setAside(id, path);
      }
      return normal;
    },
    async enable() {
      if (!cliPath) {
        throw new Error("Background orchestration requires serve --cli-path <path>");
      }
      return cliPath;
    },
    async disable() { /* Authorization also checks that the run still exists. */ },
    scopes: resolveScopes,
    resolvePath: resolveWritePath,
  };
}
