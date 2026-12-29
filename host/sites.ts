import { execFile } from "node:child_process";
import { readdir, readFile, readlink, stat } from "node:fs/promises";
import { endianness } from "node:os";
import { basename, isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import { checkout, fromHome, inFolder, type PhoneAccess, real } from "./access";
import { hostWorktrees } from "./git-worktrees";

export type Listener = { port: number; host: "127.0.0.1" | "::1"; cwd: string; name: string };
export type Place = { cwd: string; folders: string[]; worktrees?: string[]; changed?: () => boolean };
const exec = promisify(execFile);
const uid = process.getuid?.();

async function lsof(args: string[], signal: AbortSignal) {
  try {
    return (await exec("lsof", ["-nP", "-a", "-u", String(uid), ...args], { signal, maxBuffer: 4 << 20 })).stdout;
  } catch (error) {
    // A process may have gone away between calls.
    if ((error as { code?: number }).code === 1) return (error as { stdout: string }).stdout;
    throw error;
  }
}

async function mac(signal: AbortSignal): Promise<Listener[]> {
  const ports: (Omit<Listener, "cwd"> & { pid: string })[] = [];
  let pid = "", name = "", v6 = false;
  const lines = await lsof(["-iTCP", "-sTCP:LISTEN", "-Fpcnt"], signal);
  for (const line of lines.split("\n")) {
    const value = line.slice(1);
    if (line[0] === "p") pid = value;
    if (line[0] === "c") name = value;
    if (line[0] === "t") v6 = value === "IPv6";
    if (line[0] !== "n" || Number(pid) === process.pid) continue;
    const match = /^(\*|127\.0\.0\.1|\[::1\]):(\d+)$/.exec(value);
    if (!match || Number(match[2]) < 1024) continue;
    ports.push({ pid, name, port: Number(match[2]), host: v6 ? "::1" : "127.0.0.1" });
  }
  if (!ports.length) return [];
  const pids = [...new Set(ports.map((p) => p.pid))].join(",");
  const folders = new Map<string, string>();
  for (const line of (await lsof(["-d", "cwd", "-p", pids, "-Fpn"], signal)).split("\n")) {
    if (line[0] === "p") pid = line.slice(1);
    if (line.startsWith("n/")) folders.set(pid, line.slice(1));
  }
  return ports.flatMap(({ pid, ...site }) => {
    const cwd = folders.get(pid);
    return cwd ? [{ ...site, cwd }] : [];
  });
}

/** Linux prints addresses as native-endian 32-bit words, including IPv6. */
export function tcpListeners(text: string, user: number, little = endianness() === "LE") {
  const ports = new Map<string, Pick<Listener, "port" | "host">>();
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields[3] !== "0A" || Number(fields[7]) !== user || !fields[9]) continue;
    const [address, hex] = fields[1].split(":");
    const port = parseInt(hex, 16);
    if (!(port >= 1024 && port <= 65535)) continue;
    const bytes = Buffer.from(address, "hex");
    if (little) bytes.swap32();
    const ip = bytes.toString("hex");
    if (/^(00000000|7f000001|0{20}ffff7f000001)$/.test(ip)) {
      ports.set(fields[9], { port, host: "127.0.0.1" });
    } else if (/^0{31}[01]$/.test(ip)) {
      ports.set(fields[9], { port, host: "::1" });
    }
  }
  return ports;
}

async function linux(signal: AbortSignal): Promise<Listener[]> {
  const tables = await Promise.all(["tcp", "tcp6"].map((file) =>
    readFile("/proc/net/" + file, { encoding: "utf8", signal }).catch(() => "")));
  const ports = tcpListeners(tables.join("\n"), uid!);
  const found: Listener[] = [];
  const pids = (await readdir("/proc")).filter((pid) => /^\d+$/.test(pid) && Number(pid) !== process.pid);
  async function scan() {
    while (ports.size && !signal.aborted) {
      const pid = pids.pop();
      if (!pid) return;
      const base = "/proc/" + pid;
      try {
        if ((await stat(base)).uid !== uid) continue;
        for (const fd of await readdir(base + "/fd")) {
          if (signal.aborted) return;
          const link = await readlink(base + "/fd/" + fd).catch(() => "");
          const inode = /^socket:\[(\d+)\]$/.exec(link)?.[1];
          const site = inode && ports.get(inode);
          if (!site) continue;
          const cwd = await readlink(base + "/cwd");
          const name = (await readFile(base + "/comm", "utf8")).trim();
          found.push({ ...site, cwd, name });
        }
      } catch {
        // Gone or inaccessible.
      }
    }
  }
  await Promise.all(Array.from({ length: 12 }, scan));
  return found;
}

export async function findListeners(): Promise<Listener[]> {
  const signal = AbortSignal.timeout(5_000);
  try {
    const rows = await (process.platform === "darwin" ? mac(signal) : linux(signal));
    signal.throwIfAborted();
    return rows;
  } catch {
    throw new Error("Couldn't check running sites on this computer");
  }
}

export async function siteRoots({ cwd, folders, worktrees = [] }: Place) {
  const roots = [real(cwd)];
  // A chat remembers its checkout even after git moves it. Only git can authorize it again.
  const saved = worktrees.map(fromHome).filter(isAbsolute).map(real);
  const stale = [...saved];
  const listed = await hostWorktrees(cwd, 5_000).catch(() => null);
  const trees = listed?.worktrees.filter((tree) => !tree.missing).map((tree) => real(tree.path)) ?? [];
  const owner = checkout(roots[0]);
  if (owner?.shared) {
    const part = relative(owner.root, roots[0]);
    for (const tree of trees) {
      // Git can still list a deleted checkout after its directory has been reused.
      const copyOf = checkout(tree);
      if (copyOf?.root !== tree || copyOf.shared !== owner.shared) {
        stale.push(tree);
        continue;
      }
      const copy = real(join(tree, part));
      if (saved.includes(tree)) roots.push(tree);
      if (inFolder(copy, tree)) roots.push(copy);
    }
  }
  for (const folder of folders.map(fromHome).filter(isAbsolute).map(real)) {
    if (!stale.some((tree) => inFolder(folder, tree))) roots.push(folder);
  }
  return roots;
}

export function projectSites(rows: Listener[], roots: string[], access?: PhoneAccess) {
  const sites = new Map<number, Listener>();
  const outside = new Set<string>();
  const allowed: Listener[] = [];
  for (const row of rows) {
    if (!Number.isInteger(row.port) || row.port < 1024 || row.port > 65535 || !isAbsolute(row.cwd)) continue;
    const cwd = real(row.cwd);
    if (!roots.some((root) => inFolder(cwd, root)) || access?.hides(cwd)) {
      outside.add(row.host + ":" + row.port);
    } else {
      allowed.push({ ...row, cwd });
    }
  }
  for (const row of allowed) {
    // Several processes can share one listening address.
    if (outside.has(row.host + ":" + row.port)) continue;
    if (row.host === "127.0.0.1" || !sites.has(row.port)) sites.set(row.port, row);
  }
  return [...sites.values()].sort((a, b) => a.port - b.port).slice(0, 32);
}

export function describeSite({ port, name, cwd }: Listener) {
  return { port, name: basename(name), folder: basename(cwd) };
}
