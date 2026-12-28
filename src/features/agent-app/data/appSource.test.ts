// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

const files = vi.hoisted(() => new Map<string, string>());
vi.mock("../../../platform/tauri/fs", () => ({
  readTextFile: async (path: string) => {
    const text = files.get(path);
    if (text === undefined) throw new Error("No such file");
    return text;
  },
}));

import { findAppSource } from "./appSource";

it("finds Clupiler's source by its identifier, main checkout first", async () => {
  files.set("/w/other/src-tauri/tauri.conf.json", '{"identifier": "com.example.app"}');
  files.set("/w/tempo/src-tauri/tauri.conf.json", '{"identifier": "com.monocode.helper"}');
  expect(await findAppSource(["/w/other", "/w/tempo"])).toBeUndefined();
  files.set("/w/tree/src-tauri/tauri.conf.json", '{"identifier": "com.monocode.next.dev"}');
  files.set("/w/tree/.git", "gitdir: /w/app/.git/worktrees/tree");
  expect(await findAppSource(["/w/other", "/w/tree"])).toBe("/w/tree");
  files.set("/w/app/src-tauri/tauri.conf.json", '{"identifier": "com.monocode.desktop"}');
  expect(await findAppSource(["/w/tree", "/w/other", "/w/app", "/w/app"])).toBe("/w/app");
  expect(await findAppSource(["remote://m/w/app"])).toBeUndefined();
});
