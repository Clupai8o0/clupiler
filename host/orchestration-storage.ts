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

const text = (value: unknown): value is string => typeof value === "string";
const count = (value: unknown) => typeof value === "number";
const flag = (value: unknown) => typeof value === "boolean";
const texts = (value: unknown) => Array.isArray(value) && value.every(text);
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const maybe = (value: unknown, check: (value: unknown) => boolean) => value === undefined || check(value);
const each = (values: unknown[], check: (value: unknown) => boolean) => values.every(check);
const workspace = (value: unknown) =>
  record(value) && each([value.id, value.projectCwd, value.checkoutCwd, value.kind], text) && maybe(value.branch, text);
const choice = (value: unknown) => record(value) && each([value.harness, value.model, value.name], text);
const note = (value: unknown) => maybe(value, text);

function isVerify(value: unknown): boolean {
  return record(value) && (text(value.skipped)
    || (each([value.command, value.output], text) && flag(value.passed) && each([value.ms, value.at], count)
      && (value.exitCode === null || count(value.exitCode))));
}

function isReview(value: unknown): boolean {
  return record(value) && (text(value.skipped) || text(value.failed)
    || (each([value.harness, value.model, value.text], text) && count(value.at) && note(value.note)));
}

function isTask(value: unknown): boolean {
  return record(value)
    && each([value.id, value.sessionId, value.title, value.harness, value.model, value.prompt, value.result, value.status], text)
    && each([value.files, value.scopes, value.dependsOn], texts)
    && flag(value.accepted) && maybe(value.delivered, flag)
    && each([value.touchedFiles, value.writeScopes], (v) => maybe(v, texts))
    && each([value.assignmentId, value.role, value.pickNote, value.scratchDir, value.error, value.recoveryPrompt,
      value.workspacePolicy, value.activeDispatchId, value.lastDispatchId, value.acceptedDispatchId], note)
    && maybe(value.modelSettings, (v) => record(v) && each(Object.values(v), text))
    && maybe(value.verify, isVerify) && maybe(value.review, isReview) && maybe(value.secondReview, isReview)
    && maybe(value.workspace, workspace);
}

function isDispatch(value: unknown): boolean {
  return record(value)
    && each([value.id, value.taskId, value.sessionId, value.state, value.stage], text)
    && each([value.startedAt, value.updatedAt], count)
    && each([value.result, value.error, value.cleanupError], note)
    && workspace(value.workspace);
}

/**
 * Every field has the kind of value the engine expects. A file that parses
 * but fails here is not a run: loading it would only fail later, half way
 * through. Values of the right kind are not judged (an unknown status loads).
 */
function isRun(value: unknown, id: string): value is OrchestrationRun {
  return record(value)
    && (value.version === 1 || value.version === 2)
    && value.leadId === id
    && each([value.cwd, value.cli], text)
    && ["active", "paused", "stopped", "finished"].includes(value.status as string)
    && texts(value.allowedHarnesses)
    && each([value.maxWorkers, value.continuations], count)
    && record(value.requests) && each(Object.values(value.requests), (v) => record(v) && text(v.signature))
    && Array.isArray(value.tasks) && value.tasks.every(isTask)
    && maybe(value.dispatches, (v) => Array.isArray(v) && v.every(isDispatch))
    && maybe(value.allowedModels, (v) => Array.isArray(v) && v.every(choice))
    && each([value.canonicalRoot, value.proposalId, value.error, value.lastPauseReason], note)
    && maybe(value.workspace, workspace);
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
      let run: unknown;
      try {
        run = JSON.parse(raw);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return setAside(id, path);
      }
      if (!isRun(run, id)) {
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
