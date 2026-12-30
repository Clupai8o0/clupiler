import { expect, it, vi } from "vitest";
import { handleLearnAction, mergeRoadmap, type LearnAgentDeps } from "./learnAgent";
import { checkedPack } from "./packParser";
import { loadPacks } from "./packs";
import { LEARN_SETTINGS_DEFAULT, type LearnEvent, type PacksSnapshot } from "./types";

const links = [{ url: "https://example.org/guide", label: "Guide" }];
const card = { id: "a", kind: "trace", prompt: "Which tile?", answer: "Red", why: "It fits." };
const lesson = { explanation: "Watch the tile.", example: "a a", question: "Which tile?", answer: "The same one." };
const step = { id: "s", title: "One", cards: [card] };
const unit = { id: "u", title: "Tiles", steps: [step] };
const pack = { slug: "tiles", title: "Tiles", units: [unit] };
const exercise = {
  title: "Match", dir: "start", file: "a.js", test: "node --test", tests: ["check.js"], xp: 12, custom: true,
};
const original = {
  schema: 1, ...pack, links, tutor: "private  prompt\n", extra: { key: 1 },
  units: [{ ...unit, color: "lime", steps: [
    { ...step, links, note: "notes/./one.md", exercise, xp: 5, custom: "keep" },
    { id: "b", title: "Two", xp: 1, cards: [] },
  ] }],
};
const patch = (fields: object) => ({ slug: pack.slug, units: [{ id: unit.id, steps: [{ id: step.id, ...fields }] }] });
const zero = { units: 0, steps: 0, cards: 0 };

it("merges raw fields without changing the original, moving steps or exposing commands to edits", () => {
  const before = JSON.stringify(original);
  const more = [...links, { url: "http://example.org/two" }];
  const input = { slug: pack.slug, units: [
    { id: "u", steps: [
      { id: "s", links: more, exercise: { title: "New" } },
      { id: "c", title: "Three" },
    ] },
    { id: "v", title: "Next", steps: [] },
  ] };
  const result = mergeRoadmap(original, input);
  expect(JSON.stringify(original)).toBe(before);
  const [one, two] = original.units[0].steps;
  expect(result.pack).toEqual({ ...original, units: [
    { ...original.units[0], steps: [
      { ...one, links: more, exercise: { ...exercise, title: "New" } }, two,
      { id: "c", title: "Three", cards: [], xp: 10 },
    ] }, input.units[1],
  ] });
  expect(result.added).toEqual({ ...zero, steps: 1, units: 1 });
  expect(result.updated).toEqual({ ...zero, steps: 1 });
  expect(mergeRoadmap(result.pack, input)).toMatchObject({ changed: false, added: zero, updated: zero });
});

it("replaces cards by id in place, appends new cards, clears links and counts changed fields only", () => {
  const next = { ...card, answer: "Blue" };
  const other = { ...card, kind: "plan", id: "b" };
  const input = { ...patch({ links: [], cards: [other, next] }), links: [] };
  const result = mergeRoadmap(original, input);
  expect(result.pack.links).toEqual([]);
  expect(result.pack.units[0].steps[0]).toMatchObject({ links: [], cards: [next, other] });
  expect(result.updated).toEqual({ ...zero, steps: 1, cards: 1 });
  expect(result.added).toEqual({ ...zero, cards: 1 });
  expect(mergeRoadmap(result.pack, input)).toMatchObject({ changed: false, added: zero, updated: zero });
});

it("keeps separate hand-written metadata when two references share a URL", () => {
  const refs = [...links, { ...links[0], label: "Again" }];
  const raw = { ...original, links: refs.map((link, index) => ({ ...link, local: index })) };
  expect(mergeRoadmap(raw, { slug: pack.slug, links: refs, units: [] }))
    .toMatchObject({ changed: false, pack: raw });
});

it("takes the video's label as sent, keeping only its hand-written extras", () => {
  const video = { url: "https://example.org/old", label: "Lecture", start: 90 };
  const raw = { ...original, units: [{ ...unit, steps: [{ ...original.units[0].steps[0], video }] }] };
  const next = mergeRoadmap(raw, patch({ video: { url: "https://example.org/new" } })).pack.units[0].steps[0].video;
  // An old label would describe the wrong video, so it goes, as it does for a link.
  expect(JSON.parse(JSON.stringify(next))).toEqual({ url: "https://example.org/new", start: 90 });
  expect(mergeRoadmap(raw, patch({ video: { url: video.url, label: "Lecture" } }))).toMatchObject({ changed: false });
});

it("parses both levels of links, dropping extra metadata on read", () => {
  const link = { url: "https://example.org/".padEnd(2000, "x"), label: "x".repeat(80) };
  const pack = checkedPack({ ...original, links: Array(12).fill({ ...link, hidden: "private" }) });
  expect(pack.links).toEqual(Array(12).fill(link));
  expect(pack.units[0].steps[0].links).toEqual(links);
});

it("parses lessons within their limits, drops extra metadata and requires question with answer", () => {
  const withLesson = (value: unknown) => checkedPack({
    ...original, units: [{ ...unit, steps: [{ ...step, xp: 1, lesson: value }] }],
  }).units[0].steps[0].lesson;
  expect(withLesson({ ...lesson, hidden: "private" })).toEqual(lesson);
  const question = "x".repeat(499) + "🌐";
  expect(withLesson({ ...lesson, question })?.question).toBe(question);
  expect(withLesson({ explanation: "Only the explanation." })).toEqual({ explanation: "Only the explanation." });
  const full = {
    explanation: "e".repeat(4000), example: "x".repeat(1600), question: "q".repeat(500), answer: "a".repeat(1200),
  };
  expect(withLesson(full)).toEqual(full);
  for (const [sample, pattern] of [
    [{ ...lesson, explanation: "   " }, /explanation/i],
    [{ ...lesson, example: "" }, /example/i],
    [{ ...lesson, question: " " }, /question/i],
    [{ ...lesson, answer: "\n" }, /answer/i],
    [{ ...lesson, question: undefined }, /question|answer/i],
    [{ ...lesson, answer: undefined }, /question|answer/i],
    [{ ...lesson, explanation: "x".repeat(4001) }, /explanation/i],
    [{ ...lesson, example: "x".repeat(1601) }, /example/i],
    [{ ...lesson, answer: "x".repeat(1201) }, /answer/i],
    [{ ...lesson, question: "x".repeat(501) }, /question/i],
    [null, /lesson/i],
  ] as const) {
    expect(() => withLesson(sample)).toThrow(pattern);
  }
});

it.each([
  Array(13).fill(links[0]), [{ url: "file:///bad" }], [{ url: "https://example.org/".padEnd(2001, "x") }],
  [{ ...links[0], label: "x".repeat(81) }], [{ url: "http://" }], [null],
].map(links => ({ links })))("rejects invalid links on packs and steps %#", ({ links }) => {
  expect(() => checkedPack({ ...original, links })).toThrow(/link/i);
  expect(() => checkedPack({ ...original, units: [{ ...unit, steps: [{ ...step, xp: 1, links }] }] })).toThrow(/link/i);
});

const folder = "/courses";
const file = "/courses/tiles/pack.json";
const now = new Date(2026, 11, 21, 10).getTime();

function fixture(raw?: unknown)
{
  let disk = raw === undefined ? null : JSON.stringify(raw);
  const snapshot: PacksSnapshot = {
    folder, status: "cached", readAt: 1, problems: [{ file: "bad", message: "Invalid" }],
    packs: raw === original ? [{ pack: checkedPack(raw), dir: "/courses/tiles" }] : [],
  };
  const events: LearnEvent[] = [
    { id: "1", at: now - 86_400_000, type: "card", pack: "tiles", card: "a", result: "missed" },
    { id: "2", at: now, type: "step-done", pack: "tiles", step: "s" },
    { id: "3", at: now, type: "exercise", pack: "tiles", step: "s", result: "passed" },
  ];
  const settings = { ...LEARN_SETTINGS_DEFAULT, folder, hub: "hub-id", notionDatabase: "db" };
  const readText = vi.fn(async (path: string) => {
    expect(path).toBe(file);
    return disk;
  });
  const write = vi.fn<LearnAgentDeps["write"]>(async args => {
    expect(args).toMatchObject({ folder, slug: "tiles", expected: disk });
    disk = args.text;
    return { backup: args.expected === null ? null : "copy" };
  });
  const refresh = vi.fn(async () => {
    Object.assign(snapshot, await loadPacks(folder, {
      listDir: async () => [{ name: "tiles", isDir: true, path: "/courses/tiles" }],
      readText: async () => disk!,
    }), { status: "ready" });
  });
  const deps: LearnAgentDeps = {
    settings: () => settings, snapshot: () => snapshot, events: () => events, now: () => now,
    notion: () => ({ databaseId: "db", readAt: now, rows: [
      { key: "tiles/s", pageId: "p", title: "One", week: "2026-12-21", status: "Done", editedAt: now },
    ] }),
    hubName: id => id === "hub-id" ? "Desk" : undefined,
    readText, write, refresh,
  };
  const call = (action: string, input = {}) => handleLearnAction(action, input, deps);
  const save = (pack: unknown, mode?: string) => call("learn.roadmap.save", { pack, mode });
  return { snapshot, settings, readText, write, refresh, call, save, disk: () => disk };
}

it("serves status from cache with progress, due reviews and this week's steps, falling back to Today", async () => {
  const { call, readText, refresh, settings } = fixture(original);
  expect(await call("learn.status")).toEqual({
    folder, notion: true, hub: "Desk", xp: 17, streak: 2,
    date: "2026-12-21", today: [],
    packs: [{ slug: "tiles", title: "Tiles", units: 1, steps: 2, stepsDone: 1, percent: 50, cardsDue: 1 }],
    thisWeek: [{ pack: "tiles", step: "s", title: "One", done: true }],
    problems: [{ file: "bad", message: "Invalid" }],
  });
  settings.notionDatabase = "";
  expect(await call("learn.status")).toMatchObject({ notion: false, thisWeek: [{ step: "b", done: false }] });
  expect(readText).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
});

it("only reads disk for a cold snapshot and returns a safe step projection with optional cards", async () => {
  const { call, snapshot, refresh } = fixture(original);
  snapshot.status = "loading";
  snapshot.packs = [];
  const read = await call("learn.pack.read", { pack: "tiles" });
  expect(read).toMatchObject({ title: "Tiles", links, units: [{ id: "u", title: "Tiles", steps: [
    { id: "s", xp: 5, links, note: "notes/one.md", cards: 1, misses: 1, done: true,
      exercise: { title: "Match", runnable: true, result: "passed" } },
    { id: "b", cards: 0, done: false, misses: 0 },
  ] }] });
  expect(JSON.stringify(read)).not.toMatch(/private|tutor|"dir"|"test"|"tests"|"file"|prompt|custom/);
  expect(await call("learn.pack.read", { pack: "tiles", cards: true })).toMatchObject({
    units: [{ steps: [{ cards: [card] }, { cards: [] }] }],
  });
  await expect(call("learn.pack.read", { pack: "tiles", cards: "true" })).rejects.toThrow(/cards/);
  expect(refresh).toHaveBeenCalledOnce();
});

it("hides stale data and refuses writes until a folder is set", async () => {
  const { settings, call, save, write } = fixture(original);
  settings.folder = "";
  expect(await call("learn.status")).toMatchObject({ folder: null, packs: [], thisWeek: [], problems: [] });
  await expect(save(pack)).rejects.toThrow("Pick a Courses folder in Settings > Learn first.");
  expect(write).not.toHaveBeenCalled();
});

it("keeps a Mac-only edit out of the deck and publishes a schedule-only edit", async () => {
  const { save, refresh } = fixture(original);
  await save(patch({ id: "b", xp: 6 }));
  expect(refresh).toHaveBeenLastCalledWith(true, undefined);
  await save({ slug: "tiles", days: [{ date: "2026-12-30", steps: ["s"] }] });
  expect(refresh).toHaveBeenLastCalledWith(true, "tiles");
});

it("creates and refreshes, skips repeats, and backs up the second real edit", async () => {
  const { save, write, disk, snapshot, refresh } = fixture();
  expect(await save(pack, "create")).toEqual({
    slug: "tiles", created: true, changed: true, added: { units: 1, steps: 1, cards: 1 }, updated: zero, file, backup: null,
  });
  expect(snapshot.packs[0].pack.units[0].steps[0].xp).toBe(10);
  expect(disk()).toBe(JSON.stringify(JSON.parse(disk()!), null, 2) + "\n");
  await expect(save(pack, "create")).rejects.toThrow(/already/);
  expect(await save(pack)).toMatchObject({ created: false, backup: null, added: zero, updated: zero });
  expect(write).toHaveBeenCalledOnce();
  expect(refresh).toHaveBeenCalledOnce();
  expect(await save({ ...pack, links })).toMatchObject({ created: false, backup: "copy" });
  expect(write).toHaveBeenCalledTimes(2);
  expect(refresh).toHaveBeenCalledTimes(2);
});

it.each([
  ["tutor", { ...pack, tutor: "no" }], ["note", patch({ note: "no" })], ["extra", patch({ extra: 1 })],
  ...["dir", "file", "test", "tests", "xp"].map(key => [key, patch({ exercise: { title: "x", [key]: "no" } })]),
  ["extra", patch({ cards: [{ ...card, extra: "no" }] })], ["extra", patch({ video: { ...links[0], extra: 0 } })],
  ["extra", { ...pack, links: [{ ...links[0], extra: "no" }] }], ["url", patch({ links: [{ url: "data:x" }] })],
  ["lesson", patch({ lesson: { ...lesson, extra: "no" } })],
  ["explanation", patch({ lesson: { ...lesson, explanation: " " } })],
  ["example", patch({ lesson: { ...lesson, example: "" } })],
  ["question", patch({ lesson: { ...lesson, question: " ", answer: "a" } })],
  ["answer", patch({ lesson: { ...lesson, answer: "   " } })],
  ["question", patch({ lesson: { ...lesson, answer: undefined } })],
  ["answer", patch({ lesson: { ...lesson, question: undefined } })],
  ["explanation", patch({ lesson: { ...lesson, explanation: undefined } })],
  ["explanation", patch({ lesson: { ...lesson, explanation: "x".repeat(4001) } })],
  ["example", patch({ lesson: { ...lesson, example: "x".repeat(1601) } })],
  ["question", patch({ lesson: { ...lesson, question: "x".repeat(501) } })],
  ["answer", patch({ lesson: { ...lesson, answer: "x".repeat(1201) } })],
  ["lesson", patch({ lesson: null })],
  ["duplicate", patch({ cards: [{ ...card, id: "other" }] })], ["duplicate", { ...pack, units: [unit, unit] }],
  ["title", { ...pack, title: "x".repeat(121) }], ["title", { ...pack, units: [{ id: "other", steps: [] }] }],
  ["title", { ...pack, units: [{ id: "u", steps: [{ id: "new" }] }] }], ["minutes", patch({ minutes: -1 })],
  ["units", { ...pack, units: Array(61).fill(unit) }], ["steps", { ...pack, units: [{ ...unit, steps: Array(401).fill(step) }] }],
  ["256", { ...pack, title: "😂".repeat(70000) }],
  ...Object.entries({ prompt: 400, answer: 600, why: 300, example: 600 }).map(([key, max]) =>
    [key, patch({ cards: [{ ...card, [key]: "x".repeat(max + 1) }] })]),
] as const)("names invalid %s and writes nothing", async (field, input) => {
  const { save, write } = fixture(original);
  await expect(save(input)).rejects.toThrow(new RegExp(String(field), "i"));
  expect(write).not.toHaveBeenCalled();
});

it.each(["", "a/b", "..", "-x", "A", "a_b", "a".repeat(65)])("checks slug %j before disk access", async slug => {
  const { save, readText } = fixture();
  await expect(save({ ...pack, slug })).rejects.toThrow(/slug/);
  expect(readText).not.toHaveBeenCalled();
});

it.each(["create", "merge"])("refuses to %s a duplicate slug under a second folder", async mode => {
  const { snapshot, write, save } = fixture();
  snapshot.packs = [{ dir: "/courses/other", pack: checkedPack(original) }];
  await expect(save(pack, mode)).rejects.toThrow(/slug.*folder/);
  expect(write).not.toHaveBeenCalled();
});

it("keeps earned XP intact while allowing XP for unfinished steps", async () => {
  const { save, write, disk } = fixture(original);
  await expect(save(patch({ xp: 200 }))).rejects.toThrow(/xp/i);
  expect(write).not.toHaveBeenCalled();
  await save({ slug: "tiles", units: [{ id: "u", steps: [{ id: "s", xp: 5 }, { id: "b", xp: 30 }] }] });
  expect(JSON.parse(disk()!).units[0].steps[1].xp).toBe(30);
});

it("keeps earned XP when a completed step id is added back", () => {
  const again = (xp?: number) => ({ slug: "tiles", units: [{ id: "u", steps: [{ id: "gone", title: "Back", xp }] }] });
  const done = new Set(["tiles/gone"]);
  expect(() => mergeRoadmap(original, again(100000), done)).toThrow(/xp/i);
  expect(mergeRoadmap(original, again(10), done).added.steps).toBe(1);
  expect(mergeRoadmap(original, again(100000)).added.steps).toBe(1);
});

it("never overwrites a malformed or mismatched file", async () => {
  const { save, write, readText } = fixture({ ...original, slug: "other" });
  await expect(save(pack)).rejects.toThrow(/slug/);
  readText.mockResolvedValueOnce("bad");
  await expect(save(pack)).rejects.toThrow(/pack.json/);
  expect(write).not.toHaveBeenCalled();
});

it("re-reads after a conflict and merges the winning writer's changes", async () => {
  const { save, write, readText, disk } = fixture(original);
  readText.mockResolvedValueOnce(JSON.stringify({ ...original, extra: "old" }));
  write.mockRejectedValueOnce("Pack changed on disk. Try again.");
  await save(patch({ minutes: 8 }));
  expect(JSON.parse(disk()!).extra).toEqual(original.extra);
  expect(write).toHaveBeenCalledTimes(2);
});

it("stops after three conflicts and never retries other errors", async () => {
  const { save, write, refresh } = fixture(original);
  write.mockRejectedValueOnce("No space");
  await expect(save(patch({ minutes: 8 }))).rejects.toBe("No space");
  write.mockRejectedValue("Pack changed on disk. Try again.");
  await expect(save(patch({ minutes: 8 }))).rejects.toMatch(/changed/);
  expect(write).toHaveBeenCalledTimes(4);
  expect(refresh).not.toHaveBeenCalled();
});

it("roundtrips saved days through pack.read and status today, and repeats without writing", async () => {
  const { call, save, write } = fixture(original);
  const days = [
    { date: "2026-12-21", steps: ["b", "s", "fresh"] },
    { date: "2026-12-22", steps: ["b"] },
  ];
  const input = {
    slug: "tiles",
    units: [{ id: "u", steps: [
      { id: "s", minutes: 10 }, { id: "b", minutes: 20 }, { id: "fresh", title: "Fresh", minutes: 30 },
    ] }],
    days,
  };
  await save(input);
  expect(await call("learn.pack.read", { pack: "tiles" })).toMatchObject({ days });
  expect(await call("learn.status")).toMatchObject({
    date: "2026-12-21",
    today: [
      { pack: "tiles", step: "b", title: "Two", minutes: 20, done: false },
      { pack: "tiles", step: "s", title: "One", minutes: 10, done: true },
      { pack: "tiles", step: "fresh", title: "Fresh", minutes: 30, done: false },
    ],
  });
  await save(input);
  expect(write).toHaveBeenCalledOnce();
});

it("replaces one date, clears an emptied date and keeps omitted dates", async () => {
  const { call, save } = fixture(original);
  await save({ slug: "tiles", days: [
    { date: "2026-12-21", steps: ["s"] }, { date: "2026-12-22", steps: ["b"] },
  ] });
  await save({ slug: "tiles", days: [{ date: "2026-12-21", steps: ["b", "s"] }] });
  expect(await call("learn.pack.read", { pack: "tiles" })).toMatchObject({ days: [
    { date: "2026-12-21", steps: ["b", "s"] }, { date: "2026-12-22", steps: ["b"] },
  ] });
  await save({ slug: "tiles", days: [{ date: "2026-12-22", steps: [] }] });
  expect(await call("learn.pack.read", { pack: "tiles" }))
    .toMatchObject({ days: [{ date: "2026-12-21", steps: ["b", "s"] }] });
});

it.each([
  ["date|day", [{ date: "2026-12-21", steps: ["s"] }, { date: "2026-12-21", steps: ["b"] }]],
  ["date|day", [{ date: "2026-02-30", steps: ["s"] }]],
  ["date|day", [{ date: "2026-13-01", steps: ["s"] }]],
  ["date|day", [{ date: "21-12-2026", steps: ["s"] }]],
  ["missing|step|unknown", [{ date: "2026-12-21", steps: ["missing"] }]],
  ["duplicate|step", [{ date: "2026-12-21", steps: ["s", "s"] }]],
  ["extra", [{ date: "2026-12-21", steps: ["s"], extra: 1 }]],
] as const)("rejects invalid days (%s) and writes nothing", async (field, days) => {
  const { save, write } = fixture(original);
  await expect(save({ slug: "tiles", days })).rejects.toThrow(new RegExp(field, "i"));
  expect(write).not.toHaveBeenCalled();
});

it("rejects more than 40 steps scheduled for one date and writes nothing", async () => {
  const { save, write } = fixture();
  const steps = Array.from({ length: 41 }, (_, index) => ({ id: `s${index}`, title: `S${index}` }));
  await expect(save({
    slug: "tiles", title: "Tiles", units: [{ id: "u", title: "Unit", steps }],
    days: [{ date: "2026-12-21", steps: steps.map(step => step.id) }],
  })).rejects.toThrow(/40/);
  expect(write).not.toHaveBeenCalled();
});

it("saves a lesson as a unit, keeps it when omitted and projects it strictly on read", async () => {
  const { call, save, write, disk, snapshot } = fixture(original);
  expect(await save(patch({ lesson }))).toMatchObject({ added: zero, updated: { ...zero, steps: 1 } });
  expect(JSON.parse(disk()!).units[0].steps[0].lesson).toEqual(lesson);
  expect(await call("learn.pack.read", { pack: "tiles" }))
    .toMatchObject({ units: [{ steps: [{ lesson }, { id: "b" }] }] });
  expect(await save(patch({ lesson }))).toMatchObject({ changed: false, backup: null });
  expect(write).toHaveBeenCalledOnce();

  await save(patch({ lesson: { explanation: "A shorter lesson." } }));
  expect(JSON.parse(disk()!).units[0].steps[0].lesson).toEqual({ explanation: "A shorter lesson." });
  expect(await call("learn.pack.read", { pack: "tiles" }))
    .toMatchObject({ units: [{ steps: [{ lesson: { explanation: "A shorter lesson." } }, { id: "b" }] }] });

  await save(patch({ minutes: 9 }));
  expect(JSON.parse(disk()!).units[0].steps[0].lesson).toEqual({ explanation: "A shorter lesson." });
  expect(JSON.parse(disk()!).units[0].steps[0].minutes).toBe(9);

  Object.assign(snapshot.packs[0].pack.units[0].steps[0].lesson!, { hidden: "private" });
  const read = await call("learn.pack.read", { pack: "tiles" });
  expect(read).toMatchObject({ units: [{ steps: [{ lesson: { explanation: "A shorter lesson." } }, { id: "b" }] }] });
  expect(JSON.stringify(read)).not.toMatch(/private|hidden/);
});
