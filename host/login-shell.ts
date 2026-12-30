import { spawn } from "node:child_process";

const WAIT_MS = 5_000;
const KEEP_MS = 60_000;
const LIMIT = 4 * 1024 * 1024;

let read: { at: number; env: Promise<Record<string, string>> } | undefined;

/** The engine's own settings and keys. The person's start-up files and what they run never need them. */
const PRIVATE = /^(?:MONOCODE_|CLUPILER_|OP_SERVICE_ACCOUNT_TOKEN$|DEEPSEEK_API_KEY$)/i;

/**
 * What the person's own terminal sets. An engine started by the system has only
 * a bare environment, so a key exported in `.zshrc` is missing from it.
 * `-lic` because zsh reads `.zshrc` only for an interactive shell.
 */
function readShell(): Promise<Record<string, string>> {
  const shell = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  return new Promise((resolve) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !PRIVATE.test(name)));
    const child = spawn(shell, ["-lic", "printenv"], { env, stdio: ["ignore", "pipe", "ignore"], detached: true });
    const chunks: Buffer[] = [];
    let size = 0;
    const stop = () => {
      try {
        // The whole group: a start-up file may be waiting on a program of its own.
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => {
      stop();
      resolve({});
    }, WAIT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > LIMIT) {
        stop();
      } else {
        chunks.push(chunk);
      }
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({});
    });
    child.on("close", () => {
      clearTimeout(timer);
      const env: Record<string, string> = {};
      for (const line of Buffer.concat(chunks).toString("utf8").split("\n")) {
        const at = line.indexOf("=");
        if (at > 0 && at < line.length - 1) {
          env[line.slice(0, at)] = line.slice(at + 1);
        }
      }
      resolve(env);
    });
  });
}

/** Looks up only these names, and starts the shell only when there are some. */
export async function loginShellEnv(names: string[]): Promise<Record<string, string>> {
  if (!names.length || process.platform === "win32") {
    return {};
  }
  if (!read || Date.now() - read.at > KEEP_MS) {
    read = { at: Date.now(), env: readShell() };
  }
  const env = await read.env;
  return Object.fromEntries(names.filter((name) => Object.hasOwn(env, name)).map((name) => [name, env[name]]));
}
