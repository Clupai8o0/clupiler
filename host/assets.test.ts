import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { Block } from "../src/features/sessions/model/session";
import { readHostAsset } from "./assets";

const home = vi.hoisted(() => ({ path: "" }));
vi.mock("node:os", async (original) => {
  const os = await original<typeof import("node:os")>();
  return { ...os, homedir: () => home.path || os.homedir() };
});

const missing = "This file isn't on the computer any more";
const png = Buffer.from("89504e470d0a1a0a", "hex");
const roots: string[] = [];
afterEach(() => {
  home.path = "";
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function setup() {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "monocode-assets-")));
  roots.push(directory);
  const cwd = join(directory, "project");
  mkdirSync(cwd);
  const project = { id: "p", cwd };
  const session = { projectId: project.id, blocks: [] as Pick<Block, "role" | "text">[] };
  const lookup = (id: string) => id === "s" ? session : undefined;
  const read = (path: string, params: Record<string, unknown> = {}, folder = cwd) =>
    readHostAsset(project, folder, { path, offset: 0, ...params }, lookup, () => false);
  const linked = (path: string, text = path, role: Block["role"] = "assistant") => {
    session.blocks = [{ role, text }];
    return read(path, { sessionId: "s" });
  };
  return { directory, cwd, project, session, read, linked };
}

it("joins both sizes of base64 parts and keeps the original file name", async () => {
  const { cwd, read } = setup();
  const bytes = randomBytes(700_001);
  bytes[0] = 0;
  const path = join(cwd, "two words.bin");
  writeFileSync(path, bytes);
  const small = await read(path, { limit: 128 * 1024 });
  expect(small).toMatchObject({
    path: "two words.bin", name: "two words.bin", kind: "other", mime: "application/octet-stream",
    size: bytes.length, offset: 131_070, stamp: expect.any(String),
  });
  const middle = await read(path, { offset: small.offset, stamp: small.stamp, limit: 1 });
  expect(middle.offset).toBe(small.offset + 524_286);
  const end = await read(path, { offset: middle.offset, stamp: small.stamp });
  expect(end.offset).toBe(bytes.length);
  expect(small.data + middle.data + end.data).toBe(bytes.toString("base64"));
  expect(await read(path, { offset: end.offset })).toMatchObject({ offset: end.offset, data: "" });
});

it("refuses a stale stamp before using the old offset, even after a same-size replacement", async () => {
  const { cwd, read } = setup();
  const path = join(cwd, "notes.txt");
  writeFileSync(path, "first");
  const { stamp, offset } = await read(path);
  renameSync(path, path + ".old");
  writeFileSync(path, "other");
  await expect(read(path, { offset, stamp })).rejects.toThrow("The file changed. Open it again.");
  writeFileSync(path, "x");
  await expect(read(path, { offset, stamp })).rejects.toThrow("The file changed. Open it again.");
  for (const bad of [-1, 1.5, 2, "0", null]) {
    await expect(read(path, { offset: bad })).rejects.toThrow("Invalid file offset");
  }
});

it("uses known types, and only the first 8 KB of an unknown type, even on a later part", async () => {
  const { cwd, read } = setup();
  for (const [path, kind, mime] of [
    ["photo.JPG", "image", "image/jpeg"], ["doc.pdf", "pdf", "application/pdf"],
    ["page.html", "html", "text/html"], ["drawing.svg", "html", "image/svg+xml"],
    ["movie.mp4", "video", "video/mp4"], ["voice.m4a", "audio", "audio/mp4"],
    ["main.ts", "text", "text/plain"], ["app.js", "text", "text/javascript"],
    [".env", "text", "text/plain"],
    ["style.css", "text", "text/css"], ["unknown.xyz", "other", "application/octet-stream"],
  ]) {
    writeFileSync(join(cwd, path), "\0");
    expect(await read(path)).toMatchObject({ path, kind, mime });
  }
  for (const at of [8191, 8192]) {
    writeFileSync(join(cwd, "README"), "x".repeat(at) + "\0more");
    for (const offset of [0, 8193]) {
      expect((await read("README", { offset })).kind).toBe(at === 8191 ? "other" : "text");
    }
  }
});

it("allows empty files and explains folders, missing files and the size limit", async () => {
  const { cwd, read } = setup();
  const path = join(cwd, "empty");
  writeFileSync(path, "");
  expect(await read(path)).toMatchObject({ kind: "text", size: 0, data: "", offset: 0 });
  truncateSync(path, 100 * 1024 * 1024);
  expect((await read(path)).size).toBe(100 * 1024 * 1024);
  truncateSync(path, 100 * 1024 * 1024 + 1);
  await expect(read(path)).rejects.toThrow("This file is too big to open on the phone");
  await expect(read(".")).rejects.toThrow("This is a folder");
  await expect(read("gone")).rejects.toThrow(missing);
});

it("keeps a workspace link in the same root and out of .git", async () => {
  const { directory, cwd, linked, read } = setup();
  mkdirSync(join(cwd, ".git"));
  writeFileSync(join(cwd, ".git", "config"), "config");
  writeFileSync(join(directory, "photo.png"), png);
  symlinkSync(directory, join(cwd, "out"), "junction");
  symlinkSync(join(cwd, ".git"), join(cwd, "meta"), "junction");
  for (const path of ["out/photo.png", ".git/config", "meta/config"]) {
    await expect(linked(path)).rejects.toThrow("Path is outside the workspace");
  }
  const git = join(cwd, ".git");
  await expect(readHostAsset({ cwd: git, id: "p" }, git, { path: "config", offset: 0 }, () => undefined, () => false))
    .rejects.toThrow("Path is outside the workspace");
  writeFileSync(join(cwd, "inside"), "fine");
  symlinkSync(cwd, join(cwd, "alias"), "junction");
  expect(await read("alias/inside")).toMatchObject({ path: "alias/inside", data: "ZmluZQ==" });
});

it("uses the selected worktree for relative paths and accepts another checkout by absolute path", async () => {
  const { directory, cwd, read } = setup();
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
  git("init", "-q");
  git("commit", "-qm", "first", "--allow-empty");
  const copy = join(directory, "copy");
  git("worktree", "add", "-q", "--detach", copy);
  const original = join(cwd, "note.txt");
  const other = join(copy, "note.txt");
  writeFileSync(original, "one");
  writeFileSync(other, "two");
  expect(await read(other)).toMatchObject({ path: other, data: "dHdv" });
  expect(await read("note.txt", {}, copy)).toMatchObject({ path: "note.txt", data: "dHdv" });
  expect(await read(original, {}, copy)).toMatchObject({ path: original, data: "b25l" });
  const mainFolder = join(cwd, "sub");
  const selected = join(copy, "sub");
  mkdirSync(mainFolder);
  mkdirSync(selected);
  writeFileSync(join(selected, "local.txt"), "inside");
  const fromSubfolder = (path: string) => readHostAsset(
    { id: "p", cwd: mainFolder }, selected, { path, offset: 0 }, () => undefined, () => false,
  );
  expect(await fromSubfolder("local.txt")).toMatchObject({ path: "local.txt", size: 6 });
  await expect(fromSubfolder("../note.txt")).rejects.toThrow(missing);
  await expect(fromSubfolder(original)).rejects.toThrow(missing);
  symlinkSync(copy, join(cwd, "link"), "junction");
  await expect(read("link/note.txt")).rejects.toThrow("Path is outside the workspace");
});

it("distinguishes nested checkouts from the main worktree that contains them", async () => {
  const { cwd } = setup();
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
  git("init", "-q");
  git("commit", "-qm", "first", "--allow-empty");
  const a = join(cwd, ".worktrees", "a");
  const b = join(cwd, ".worktrees", "b");
  for (const root of [a, b]) {
    git("worktree", "add", "-q", "--detach", root);
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "note.txt"), "private");
  }
  writeFileSync(join(cwd, "note.txt"), "main");
  const read = (root: string) => readHostAsset(
    { id: "p", cwd: join(a, "sub") }, join(b, "sub"), { path: join(root, "note.txt"), offset: 0 },
    () => undefined, () => false,
  );
  await expect(read(a)).rejects.toThrow(missing);
  await expect(read(b)).rejects.toThrow(missing);
  expect(await read(cwd)).toMatchObject({ size: 4, path: join(cwd, "note.txt") });
  const link = join(cwd, "to-a");
  symlinkSync(a, link, "junction");
  await expect(read(link)).rejects.toThrow(missing);
});

it.skipIf(process.platform !== "darwin")("keeps the parent of a subfolder project private under either Mac name", async () => {
  const { directory, cwd } = setup();
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
  git("init", "-q");
  git("commit", "-qm", "first", "--allow-empty");
  const copy = join(directory, "copy");
  const alias = "/System/Volumes/Data" + copy;
  git("worktree", "add", "-q", "--detach", alias);
  const folder = join(copy, "subfolder");
  mkdirSync(folder);
  writeFileSync(join(copy, "private.txt"), "private");
  writeFileSync(join(folder, "mine.txt"), "shared");
  for (const root of [copy, alias]) {
    const params = { path: join(root, "private.txt"), offset: 0 };
    await expect(readHostAsset({ id: "p", cwd: folder }, folder, params, () => undefined, () => false))
      .rejects.toThrow(missing);
    const inside = { path: join(root, "subfolder", "mine.txt"), offset: 0 };
    expect(await readHostAsset({ id: "p", cwd: folder }, folder, inside, () => undefined, () => false))
      .toMatchObject({ path: "mine.txt", kind: "text" });
  }
});

it("requires an assistant mention of the whole outside path in this project", async () => {
  const { directory, read, session, linked } = setup();
  const path = join(directory, "shot.png");
  writeFileSync(path, png);
  await expect(read(path)).rejects.toThrow(missing);
  await expect(read(path, { sessionId: "gone" })).rejects.toThrow(missing);
  for (const role of ["user", "tool", "reasoning"] as const) {
    await expect(linked(path, path, role)).rejects.toThrow(missing);
  }
  for (const text of [
    "", path + ".old", path + "2", path + "/more", "/longer" + path, "https://example.com" + path,
    `[a](<${path} preview.png>)`, `![a](${path} preview.png)`, `\`${path} preview.png\``,
    path + "%20more.png", `[a](${path}%2fmore.png)`, `<${path})extra.png>`,
  ]) {
    await expect(linked(path, text)).rejects.toThrow(missing);
  }
  expect(await linked(path, "Here is " + path + ".")).toMatchObject({ path, name: "shot.png", kind: "image" });
  session.projectId = "another";
  await expect(linked(path)).rejects.toThrow(missing);
});

it("reads headings, queries, line numbers and localhost in a link like the phone does", async () => {
  const { directory, linked } = setup();
  const path = join(directory, "shot.png");
  writeFileSync(path, png);
  for (const end of ["#page=2", "?v=2", "?v=2#top", ":15", ":15:2", "#L4", "#L4-L9"]) {
    for (const start of ["", "file://", "file://localhost"]) {
      expect((await linked(path, `[view](${start}${path}${end})`)).path).toBe(path);
      expect((await linked(path, `See ${start}${path}${end}.`)).path).toBe(path);
    }
  }
  for (const text of [`[a](file://elsewhere${path})`, `[a](${path}.old#page=2)`, `[a](/x?file=${path})`]) {
    await expect(linked(path, text)).rejects.toThrow(missing);
  }
});

it.skipIf(process.platform === "win32")("knows a file in the home folder by both its names", async () => {
  const { directory, linked } = setup();
  const path = join(directory, "shot.png");
  writeFileSync(path, png);
  home.path = directory;
  for (const text of ["[view](~/shot.png)", "Saved `~/shot.png`", "See ~/shot.png."]) {
    expect((await linked(path, text)).path).toBe(path);
    expect((await linked("~/shot.png", text)).path).toBe(path);
  }
  expect((await linked("~/shot.png", path)).path).toBe(path);
  await expect(linked(path, "~/other/shot.png")).rejects.toThrow(missing);
});

it("recognizes raw and encoded links, and authorizes the spelling that was sent", async () => {
  const { directory, linked } = setup();
  const path = join(directory, "two words.png");
  writeFileSync(path, png);
  for (const form of [path, encodeURI(path), encodeURIComponent(path)]) {
    for (const prefix of ["", "file://"]) {
      expect((await linked(path, "![view](" + prefix + form + ")")).data).toBe(png.toString("base64"));
      expect((await linked(path, "Here's " + prefix + form + ".")).path).toBe(path);
    }
  }
  const sent = "../two words.png";
  await expect(linked(path, `Saved ${path} draft.png today`)).rejects.toThrow(missing);
  expect((await linked(path, `Saved ${path}\nMore details`)).path).toBe(path);
  expect((await linked(sent, "\x60" + sent + "\x60")).path).toBe(path);
  expect((await linked(path, `See (${path}).`)).path).toBe(path);
  await expect(linked(sent, path)).rejects.toThrow(missing);
  await expect(linked(path, sent)).rejects.toThrow(missing);
  const special = join(directory, "café(1).png");
  writeFileSync(special, png);
  const encoded = special.replace("é(1)", "%c3%a9%281%29");
  for (const form of [special, encoded, `[view](file://${encoded})`, `<${encoded}>`]) {
    expect((await linked(special, form)).path).toBe(special);
  }
  const nested = join(directory, "plot(draft(2)).png");
  writeFileSync(nested, png);
  expect((await linked(nested, `[plot](${nested})`)).path).toBe(nested);
  const literal = join(directory, "plot (draft.png");
  writeFileSync(literal, png);
  const pair = `[plot](<${literal}>) and [second](${nested})`;
  expect((await linked(literal, pair)).path).toBe(literal);
  expect((await linked(nested, pair)).path).toBe(nested);
  expect((await linked(nested, `[unfinished]( and [second](${nested})`)).path).toBe(nested);
  const brackets = join(directory, "chart[1](draft).png");
  writeFileSync(brackets, png);
  for (const text of [
    brackets, `"See [plot](${brackets}) for details"`, `"See ${brackets} for details"`, `"See ${brackets}"`,
    `"/tmp/other.png and [plot](${brackets})"`,
    `[plot](${brackets} "Today's chart")`, `![plot](${brackets} "Smile :)")`, `[plot](${brackets} 'Smile :)')`, `[plot](${brackets} "A \\"b)\\" c")`,
    `(see "[plot](${brackets})")`,
  ]) {
    expect((await linked(brackets, text)).path).toBe(brackets);
  }
});

it("checks outside media headers before reporting a stamp, offset or size", async () => {
  const { directory, read, linked } = setup();
  for (const [name, valid] of [
    ["a.png", png], ["a.pdf", "%PDF-1.7"], ["a.mov", "\0\0\0\x18ftypqt  "], ["a.mp3", "ID3"],
  ] as const) {
    const path = join(directory, name);
    writeFileSync(path, valid);
    const { stamp } = await linked(path);
    expect((await read(path, { sessionId: "s", offset: 1, stamp })).offset).toBe(valid.length);
    writeFileSync(path, "text");
    await expect(read(path, { sessionId: "s", offset: 99, stamp })).rejects.toThrow(missing);
    await expect(linked(path)).rejects.toThrow(missing);
  }
  for (const name of ["web.html", "picture.svg"]) {
    const path = join(directory, name);
    writeFileSync(path, "<some markup>");
    expect((await linked(path)).kind).toBe("html");
  }
  for (const [name, content] of [
    ["audio.mp4", "\0\0\0\x18ftypM4A "], ["bad.mp3", Buffer.from([255, 224, 0, 0])],
  ] as const) {
    const path = join(directory, name);
    writeFileSync(path, content);
    await expect(linked(path)).rejects.toThrow(missing);
  }
  const text = join(directory, "note.txt");
  writeFileSync(text, png);
  await expect(linked(text)).rejects.toThrow(missing);
  await expect(linked(join(directory, "missing.png"))).rejects.toThrow(missing);
  mkdirSync(join(directory, "folder.png"));
  await expect(linked(join(directory, "folder.png"))).rejects.toThrow(missing);
});

it.skipIf(process.platform === "win32")("checks both names of a mentioned link", async () => {
  const { directory, linked } = setup();
  const target = join(directory, "note.txt");
  writeFileSync(target, png);
  for (const name of ["image.png", "page.html"]) {
    const path = join(directory, name);
    symlinkSync(target, path);
    await expect(linked(path)).rejects.toThrow(missing);
  }
  const actual = join(directory, "fake.png");
  const page = join(directory, "also.html");
  writeFileSync(actual, "unrelated");
  symlinkSync(actual, page);
  await expect(linked(page)).rejects.toThrow(missing);
});

it.skipIf(process.platform === "win32")("does not follow a link substituted after resolving the file", async () => {
  const { directory, cwd, project } = setup();
  const path = join(cwd, "pic.png");
  const target = join(directory, "out.png");
  writeFileSync(path, png);
  writeFileSync(target, png);
  await expect(readHostAsset(project, cwd, { path, offset: 0 }, () => undefined, () => {
    renameSync(path, path + ".old");
    symlinkSync(target, path);
    return false;
  })).rejects.toThrow(missing);
});
