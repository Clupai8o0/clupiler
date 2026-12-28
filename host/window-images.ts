import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { attachmentPath, MAX_REMOTE_ATTACHMENT_BYTES } from "./attachments";
import type { HostStore } from "./store";

const MISSING = "This file isn't available on the Mac.";

type ImageRequest = { sessionId: string; id: string };
type Waiting = {
  /** Names this wait, so a late answer to an earlier one can't end it. */
  request: string;
  nodeId: string;
  image: ImageRequest;
  size: number;
  delivered: boolean;
  ready: Promise<void>;
  finish: (error?: string) => void;
};

/** Files from the Mac stay there until a phone asks to view one.
 * Wake the window's existing poll, and coalesce readers while it uploads. */
export class WindowImages {
  private waiting = new Map<string, Waiting>();

  async ensure(store: HostStore, nodeId: string, image: ImageRequest, size: number, wake: () => void) {
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_REMOTE_ATTACHMENT_BYTES) {
      throw new Error("This file is too large or has an invalid size.");
    }
    if (statSync(attachmentPath(store, image.id), { throwIfNoEntry: false })?.size === size) return;
    const key = JSON.stringify([nodeId, image.sessionId, image.id]);
    const active = this.waiting.get(key);
    if (active) return active.ready;
    if (this.waiting.size >= 32) throw new Error("Please try opening this file again.");
    let finish!: Waiting["finish"];
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(MISSING), 25_000);
      finish = error => {
        clearTimeout(timer);
        this.waiting.delete(key);
        if (error) reject(new Error(error));
        else resolve();
      };
    });
    this.waiting.set(key, { request: randomUUID(), nodeId, image, size, ready, finish, delivered: false });
    wake();
    return ready;
  }

  has(nodeId: string) {
    return [...this.waiting.values()].some(row => row.nodeId === nodeId && !row.delivered);
  }

  take(nodeId: string): (ImageRequest & { request: string })[] {
    const images: (ImageRequest & { request: string })[] = [];
    for (const row of this.waiting.values()) {
      if (row.nodeId === nodeId && !row.delivered) {
        row.delivered = true;
        images.push({ ...row.image, request: row.request });
      }
    }
    return images;
  }

  uploaded(id: unknown, offset: number) {
    for (const row of this.waiting.values()) {
      if (row.image.id === id && row.size === offset) row.finish();
    }
  }

  /** The window can't send this file. Say so now, not after the whole wait. */
  missing(nodeId: string, request: unknown) {
    for (const row of this.waiting.values()) {
      if (row.nodeId === nodeId && row.request === request) row.finish(MISSING);
    }
  }

  close() {
    for (const row of this.waiting.values()) row.finish("Host is stopping");
  }
}
