import { statSync } from "node:fs";
import { attachmentPath, MAX_REMOTE_ATTACHMENT_BYTES } from "./attachments";
import type { HostStore } from "./store";

type ImageRequest = { sessionId: string; id: string };
type Waiting = {
  nodeId: string;
  image: ImageRequest;
  size: number;
  delivered: boolean;
  ready: Promise<void>;
  finish: (error?: string) => void;
};

/** Mac-originated images stay on that Mac until a phone asks to view one.
 * Wake the window's existing poll, and coalesce readers while it uploads. */
export class WindowImages {
  private waiting = new Map<string, Waiting>();

  async ensure(store: HostStore, nodeId: string, image: ImageRequest, size: number, wake: () => void) {
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_REMOTE_ATTACHMENT_BYTES) {
      throw new Error("This picture is too large or empty.");
    }
    if (statSync(attachmentPath(store, image.id), { throwIfNoEntry: false })?.size === size) return;
    const key = JSON.stringify([nodeId, image.sessionId, image.id]);
    const active = this.waiting.get(key);
    if (active) return active.ready;
    if (this.waiting.size >= 32) throw new Error("Please try opening this picture again.");
    let finish!: Waiting["finish"];
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish("This picture isn't available on the Mac."), 25_000);
      finish = error => {
        clearTimeout(timer);
        this.waiting.delete(key);
        if (error) reject(new Error(error));
        else resolve();
      };
    });
    this.waiting.set(key, { nodeId, image, size, ready, finish, delivered: false });
    wake();
    return ready;
  }

  has(nodeId: string) {
    return [...this.waiting.values()].some(row => row.nodeId === nodeId && !row.delivered);
  }

  take(nodeId: string): ImageRequest[] {
    const images: ImageRequest[] = [];
    for (const row of this.waiting.values()) {
      if (row.nodeId === nodeId && !row.delivered) {
        row.delivered = true;
        images.push(row.image);
      }
    }
    return images;
  }

  uploaded(id: unknown, offset: number) {
    for (const row of this.waiting.values()) {
      if (row.image.id === id && row.size === offset) row.finish();
    }
  }

  close() {
    for (const row of this.waiting.values()) row.finish("Host is stopping");
  }
}
