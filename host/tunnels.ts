import { randomUUID } from "node:crypto";
import { Socket } from "node:net";
import { type PhoneAccess, real } from "./access";
import { describeSite, findListeners, projectSites, siteRoots, type Listener, type Place } from "./sites";

const WINDOW = 512 * 1024;
const FRESH = 2_000;
const QUIET = 90_000;
const MAX_CONNECTIONS = 128;

type Frame = { c: number; open?: number; data?: string; got?: number; end?: true; close?: true };
type Answer = { next: number; frames: Frame[]; ended?: true };
type Connection = {
  socket: Socket;
  cwd: string;
  verified: boolean;
  sent: number;
  received: number;
  written: number;
  inputEnded: boolean;
  outputEnded: boolean;
  toldEnd: boolean;
};
type Access = () => PhoneAccess | undefined;
type Verify = (site: Listener) => Promise<boolean>;
type Look<T> = { at: number; found: Promise<T>; pending: boolean };

/** Shares one look for a moment. A port or a checkout can change hands between showing the list and
 * opening a socket, so a new connection only shares one that is still running. */
function look<T>(last: Look<T> | undefined, connecting: boolean, find: () => Promise<T>): Look<T> {
  const at = Date.now();
  if (last && (last.pending || !connecting) && at - last.at < FRESH) return last;
  const next: Look<T> = { at, found: find(), pending: true };
  next.found = next.found.finally(() => { next.pending = false; });
  return next;
}

function valid(frame: Frame) {
  return frame && Number.isSafeInteger(frame.c) && frame.c >= 0 &&
    (frame.open === undefined || Number.isInteger(frame.open)) &&
    (frame.data === undefined || typeof frame.data === "string") &&
    (frame.end === undefined || frame.end === true) && (frame.close === undefined || frame.close === true) &&
    (frame.got === undefined || (Number.isSafeInteger(frame.got) && frame.got > 0));
}

class Tunnel {
  readonly id = randomUUID();
  readonly connections = new Map<number, Connection>();
  readonly resets = new Set<number>();
  used = Date.now();
  timer?: NodeJS.Timeout;
  ended = false;
  seq = 0;
  sending?: { seq: number; done: Promise<void> };
  private wake?: () => void;
  private from = 0;
  private answer?: Answer;

  constructor(readonly device: string, readonly place: Place, readonly sites: Listener[]) {}

  hidden(access?: PhoneAccess) {
    return access && ([this.place.cwd, ...this.place.folders].some((p) => access.hides(p)) ||
      this.sites.some((site) => access.hides(site.cwd)) ||
      [...this.connections.values()].some((link) => access.hides(link.cwd)));
  }

  stop() {
    this.ended = true;
    clearTimeout(this.timer);
    this.wake?.();
    for (const { socket } of this.connections.values()) socket.destroy();
    this.connections.clear();
    this.answer = undefined;
  }

  private drop(c: number, reset: boolean) {
    this.connections.get(c)?.socket.destroy();
    this.connections.delete(c);
    if (reset) {
      this.resets.add(c);
      this.wake?.();
    }
  }

  private connect(c: number, site: Listener, verify: Verify) {
    // Pull only what a read has room for. Node pauses the rest at its high-water mark.
    const socket = new Socket({ allowHalfOpen: true });
    const link: Connection = {
      socket, cwd: site.cwd, verified: false, sent: 0, received: 0, written: 0,
      inputEnded: false, outputEnded: false, toldEnd: false,
    };
    this.connections.set(c, link);
    socket.on("readable", () => {
      if (!socket.readableLength) socket.read(0);
      else if (link.verified && link.sent < WINDOW) this.wake?.();
    });
    socket.on("end", () => {
      link.outputEnded = true;
      if (link.verified) this.wake?.();
    });
    socket.on("error", () => {
      if (this.connections.get(c) === link) this.drop(c, true);
    });
    socket.setNoDelay(true);
    // The listener may have changed hands during connect. Hold both directions until checked.
    socket.cork();
    socket.once("connect", async () => {
      const ok = await verify(site).catch(() => false);
      if (this.connections.get(c) !== link) return;
      if (!ok) return this.drop(c, true);
      link.verified = true;
      socket.uncork();
      if (link.inputEnded) socket.end();
      if (this.ready()) this.wake?.();
    });
    socket.connect(site.port, site.host);
    return link;
  }

  send(frames: Frame[], sites: Listener[], verify: Verify) {
    for (const { c, open, data, got, end, close } of frames) {
      let link = this.connections.get(c);
      if (close) {
        this.drop(c, false);
        continue;
      }
      if (open !== undefined) {
        const site = sites.find((s) => s.port === open);
        if (!site || link || this.resets.has(c) || this.connections.size >= MAX_CONNECTIONS) {
          this.drop(c, true);
          continue;
        }
        link = this.connect(c, site, verify);
      }
      if (!link) continue;
      if (got) {
        if (got > link.sent) {
          this.drop(c, true);
          continue;
        }
        link.sent -= got;
        if (link.socket.readableLength) this.wake?.();
      }
      if (data) {
        const size = Buffer.byteLength(data, "base64");
        if (link.inputEnded || size > WINDOW - link.received || size <= 0) {
          this.drop(c, true);
          continue;
        }
        const bytes = Buffer.from(data, "base64");
        if (bytes.toString("base64") !== data) {
          this.drop(c, true);
          continue;
        }
        link.received += size;
        const target = link;
        link.socket.write(bytes, (error) => {
          if (!error) {
            target.written += size;
            this.wake?.();
          }
        });
      }
      if (end && !link.inputEnded) {
        link.inputEnded = true;
        if (link.verified) link.socket.end();
      }
      this.finished(c, link);
    }
  }

  private finished(c: number, link: Connection) {
    if (link.inputEnded && link.toldEnd && !link.received && !link.sent) this.connections.delete(c);
  }

  private ready() {
    if (this.resets.size) return true;
    for (const link of this.connections.values()) {
      if (!link.verified) continue;
      if (link.written || (link.outputEnded && !link.toldEnd) ||
        (link.sent < WINDOW && link.socket.readableLength)) return true;
    }
    return false;
  }

  async read(from: number, wait: number, signal?: AbortSignal): Promise<Answer> {
    if (this.answer && from === this.answer.next) {
      this.from = from;
      this.answer = undefined;
    }
    if (from !== this.from) throw new Error("Invalid tunnel position");
    if (this.answer) return this.answer;
    this.wake?.();
    if (!this.ready() && wait) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          this.wake = undefined;
          resolve();
        };
        const timer = setTimeout(done, wait);
        this.wake = done;
        signal?.addEventListener("abort", done);
        if (signal?.aborted) done();
      });
    }
    if (!this.ended && !signal?.aborted && this.ready()) await new Promise((done) => setTimeout(done, 5));
    if (this.ended) return { next: from, frames: [], ended: true };
    if (this.from !== from || signal?.aborted) return { next: from, frames: [] };
    if (this.answer) return this.answer;
    const frames: Frame[] = [...this.resets].map((c) => ({ c, close: true }));
    this.resets.clear();
    let room = WINDOW;
    for (const [c, link] of [...this.connections]) {
      if (!link.verified) continue;
      const frame: Frame = { c };
      if (link.written) {
        frame.got = link.written;
        link.received -= link.written;
        link.written = 0;
      }
      const size = Math.min(room, WINDOW - link.sent, link.socket.readableLength);
      if (size) {
        const data = link.socket.read(size) as Buffer;
        if (!link.socket.readableLength) link.socket.read(0);
        frame.data = data.toString("base64");
        link.sent += data.length;
        room -= data.length;
        // Start the next answer with the connections that waited.
        this.connections.delete(c);
        this.connections.set(c, link);
      }
      if (link.outputEnded && !link.toldEnd) {
        frame.end = true;
        link.toldEnd = true;
      }
      if (frame.got || frame.data || frame.end) frames.push(frame);
      this.finished(c, link);
    }
    const answer = { next: from + frames.length, frames };
    if (frames.length) this.answer = answer;
    return answer;
  }
}

export class Tunnels {
  private all = new Map<string, Tunnel>();
  private cached?: Look<Listener[]>;
  private roots = new WeakMap<Place, Look<string[]>>();
  private stopped = false;

  constructor(readonly find = findListeners) {}

  private async scan(place: Place, current: Access, connecting = false) {
    this.cached = look(this.cached, connecting, this.find);
    const saved = look(this.roots.get(place), connecting, () => siteRoots(place));
    this.roots.set(place, saved);
    const [rows, roots] = await Promise.all([this.cached.found, saved.found]);
    const sites = place.changed?.() ? [] : projectSites(rows, roots, current());
    return { rows, sites };
  }

  async list(place: Place, current: Access) {
    return { sites: (await this.scan(place, current)).sites.slice(0, 32).map(describeSite) };
  }

  async open(device: string, place: Place, port: unknown, current: Access) {
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error("Invalid port");
    }
    const { rows, sites } = await this.scan(place, current, true);
    if (this.stopped) throw new Error("Host is stopping");
    const wanted = sites.find((s) => s.port === port);
    if (!wanted) {
      // One in a hidden folder looks like nothing at all.
      const access = current();
      if (rows.some((s) => s.port === port && !access?.hides(real(s.cwd)))) throw new Error(`Port ${port} belongs to something outside this project`);
      throw new Error(`Nothing is running on port ${port}`);
    }
    const mine = [...this.all.values()].filter((one) => one.device === device);
    if (mine.length >= 3) this.close(device, mine.sort((a, b) => a.used - b.used)[0].id);
    const selected = [wanted, ...sites.filter((s) => s !== wanted).slice(0, 15)];
    const tunnel = new Tunnel(device, place, selected);
    this.all.set(tunnel.id, tunnel);
    this.touch(tunnel);
    return { id: tunnel.id, ports: selected.map((s) => s.port) };
  }

  private touch(one: Tunnel) {
    one.used = Date.now();
    if (one.timer) one.timer.refresh();
    else one.timer = setTimeout(() => this.close(one.device, one.id), QUIET).unref();
  }

  private get(device: string, id: unknown, access?: PhoneAccess) {
    const one = typeof id === "string" && this.all.get(id);
    if (!one || one.device !== device) return;
    if (one.place.changed?.() || one.hidden(access)) {
      this.close(device, id);
      return;
    }
    this.touch(one);
    return one;
  }

  async send(device: string, id: unknown, seq: unknown, frames: unknown, current: Access) {
    const one = this.get(device, id, current());
    if (!one) return { ended: true };
    if (seq === one.seq && one.seq > 0) return {};
    if (seq !== one.seq + 1) throw new Error("Invalid tunnel sequence");
    if (!Array.isArray(frames) || frames.length > 1024 || !frames.every(valid)) throw new Error("Invalid frames");
    if (one.sending && one.sending.seq !== seq) throw new Error("A tunnel send is still running");
    if (!one.sending) {
      const done = this.write(one, frames, current).finally(() => { one.sending = undefined; });
      one.sending = { seq, done };
    }
    await one.sending.done;
    return one.ended ? { ended: true } : {};
  }

  private async write(one: Tunnel, frames: Frame[], current: Access) {
    let allowed: Listener[] = [];
    if (frames.some((frame) => frame.open !== undefined)) {
      // A slow or failed look refuses only the new connections. The others go on.
      const sites = await this.scan(one.place, current, true).then((found) => found.sites, () => []);
      if (!this.get(one.device, one.id, current())) return;
      allowed = sites.filter((site) => one.sites.some((s) => s.port === site.port));
    }
    // A peer that only sends invalid opens must not grow a queue of resets without reading it.
    if (one.resets.size + frames.length > 2048) {
      this.close(one.device, one.id);
      return;
    }
    one.send(frames, allowed, async (site) => {
      const { sites } = await this.scan(one.place, current, true);
      return sites.some((s) => s.port === site.port && s.host === site.host && s.cwd === site.cwd);
    });
    one.seq++;
  }

  async read(device: string, id: unknown, from: unknown, wait: unknown, current: Access, signal?: AbortSignal) {
    if (typeof from !== "number" || !Number.isSafeInteger(from) || from < 0 ||
      typeof wait !== "number" || !Number.isInteger(wait) || wait < 0 || wait > 25_000) {
      throw new Error("Invalid tunnel read");
    }
    const one = this.get(device, id, current());
    const answer = await one?.read(from, wait, signal);
    if (!answer || !this.get(device, id, current())) return { next: from, frames: [], ended: true };
    return answer;
  }

  close(device: string, id: unknown) {
    const one = typeof id === "string" && this.all.get(id);
    if (one && one.device === device) {
      this.all.delete(one.id);
      one.stop();
    }
    return {};
  }

  devices() {
    return [...this.all.values()].map((one) => one.device);
  }

  closeMoved() {
    for (const one of this.all.values()) if (one.place.changed?.()) this.close(one.device, one.id);
  }

  closeHidden(device: string, access: PhoneAccess) {
    for (const one of this.all.values()) if (one.device === device && one.hidden(access)) this.close(device, one.id);
  }

  closeAll(device?: string) {
    if (!device) this.stopped = true;
    for (const one of this.all.values()) if (!device || one.device === device) this.close(one.device, one.id);
  }
}
