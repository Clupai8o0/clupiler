import { afterEach, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Attachment, Block } from "../src/features/sessions/model/session";
import { HostStore } from "./store";
import { attachmentPath, keepUploads, parseRemoteAttachments, protectSession, readUpload, resolveAttachments, sweepUploads, writeAttachmentChunk } from "./attachments";

const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

it("accepts ordered chunks and an identical retry while rejecting changes", () => {
  const directory = mkdtempSync(join(tmpdir(), "remote-upload-test-"));
  const store = new HostStore(join(directory, "host.db"));
  cleanups.push(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const chunk = (offset: number, data: string) =>
    writeAttachmentChunk(store, {
      id,
      offset,
      size: 6,
      data: Buffer.from(data).toString("base64"),
    });
  expect(chunk(0, "abc")).toEqual({ offset: 3 });
  expect(writeAttachmentChunk(store, { id, size: 6, offset: 0, data: "", probe: true })).toEqual({ offset: 3 });
  expect(() => resolveAttachments(store, [{ id, kind: "file", name: "x", mimeType: "text/plain", size: 3 }]))
    .toThrow("incomplete");
  expect(chunk(0, "abc")).toEqual({ offset: 3 });
  expect(() => chunk(0, "xyz")).toThrow("does not match");
  expect(() => chunk(4, "ef")).toThrow("out of order");
  expect(chunk(3, "def")).toEqual({ offset: 6 });
  expect(writeAttachmentChunk(store, { id, size: 6, offset: 0, data: "", probe: true })).toEqual({ offset: 6 });
  expect(() => writeAttachmentChunk(store, { id, size: 7, offset: 6, data: "YQ==" })).toThrow("size changed");
  expect(() =>
    writeAttachmentChunk(store, {
      id: "../escape",
      offset: 0,
      size: 1,
      data: "YQ==",
    }),
  ).toThrow("Invalid attachment ID");
});

it("enforces file, byte and chunk limits and bounds relay image reads", () => {
  const directory = mkdtempSync(join(tmpdir(), "remote-limits-"));
  const store = new HostStore(join(directory, "host.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true }); });
  const file = { id: randomUUID(), size: 20 * 1024 * 1024, name: "x", mimeType: "image/jpeg", kind: "image" as const };
  expect(parseRemoteAttachments(Array(20).fill(file))).toHaveLength(20);
  expect(() => parseRemoteAttachments(Array(21).fill(file))).toThrow();
  expect(() => parseRemoteAttachments([{ ...file, size: file.size + 1 }])).toThrow();
  const bytes = Buffer.alloc(512 * 1024);
  expect(() => writeAttachmentChunk(store, { ...file, offset: 0, data: Buffer.alloc(bytes.length + 1).toString("base64") })).toThrow();
  file.size = bytes.length;
  writeAttachmentChunk(store, { ...file, offset: 0, data: bytes.toString("base64") });
  const first = readUpload(store, file, 0, 128 * 1024);
  expect(first.offset).toBeLessThanOrEqual(128 * 1024);
  expect(Buffer.from(first.data, "base64").length).toBe(first.offset);
});

it("removes only abandoned uploads at 24 hours, retaining drafts, queues, messages and offline window sends", () => {
  const directory = mkdtempSync(join(tmpdir(), "remote-expiry-"));
  const store = new HostStore(join(directory, "host.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true }); });
  const now = Date.now();
  const files = Array.from({ length: 7 }, (_, index) => {
    const file = { id: randomUUID(), name: "n", kind: "file" as const, mimeType: "text/plain", size: 1 };
    writeAttachmentChunk(store, { ...file, offset: 0, data: index ? "YQ==" : "" });
    const date = new Date(now - 86_400_000 + (index === 5 ? 1000 : 0));
    utimesSync(attachmentPath(store, file.id), date, date);
    return file;
  });
  keepUploads(store, [files[4]]);
  const project = store.addProject(directory, "Project");
  store.save({
    projectId: project.id, revision: 1, updatedAt: now, status: "idle", runId: null,
    session: {
      id: "chat", title: "Chat", harness: "claude", model: "test", cwd: directory, modelSettings: {}, runtimeMode: "supervised",
      blocks: [{ id: "u", role: "user", text: "", attachments: [files[1]] },
        { id: "d", role: "user", text: "", draft: true, attachments: [files[2]] }],
      queuedMessages: [{ id: "q", text: "", attachments: [files[3]] }],
    },
  }, {});
  const chat = store.session("chat");
  const image = { name: "shot.png", mimeType: "image/png", size: 1, path: "/mac/shot.png" };
  store.save({ ...chat, session: { ...chat.session, id: "pictures", queuedMessages: [],
    blocks: [{ role: "image", id: files[6].id, text: "", image }],
  } }, {});
  const malformed = { ...chat.session, blocks: [
    null as unknown as Block, "text" as unknown as Block,
    { role: "image" as const, image, text: "", id: null as unknown as string },
    { role: "user" as const, id: "u", text: "", attachments: [{}, null] as unknown as Attachment[] },
    { role: "user" as const, id: "v", text: "", attachments: {} as Attachment[] },
  ] };
  sweepUploads(store, expired => protectSession(malformed, expired), now);
  expect(files.map(file => existsSync(attachmentPath(store, file.id)))).toEqual([false, true, true, true, true, true, true]);
});
