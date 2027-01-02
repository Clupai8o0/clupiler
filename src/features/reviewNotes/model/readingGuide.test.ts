import { describe, expect, it } from "vitest";
import {
  GUIDE_MIN_FILES, GUIDE_WHY_CHARS, buildGuidePrompt, canOfferGuide, guideOrder, parseGuide,
} from "./readingGuide";

const files = [
  { path: "src/store.ts", additions: 40, deletions: 3 },
  { path: "src/view.tsx", additions: 12, deletions: 0 },
  { path: "src/store.test.ts", additions: 80, deletions: 0 },
];
const paths = files.map((file) => file.path);

describe("offering a reading guide", () => {
  it("is for diffs of eight files or more", () => {
    expect(GUIDE_MIN_FILES).toBe(8);
    expect(canOfferGuide(7)).toBe(false);
    expect(canOfferGuide(8)).toBe(true);
  });
});

describe("the question to the agent", () => {
  it("names every file with its line counts and asks for JSON only", () => {
    const prompt = buildGuidePrompt(files);
    for (const file of files) {
      expect(prompt).toContain(`${file.path} (+${file.additions} -${file.deletions})`);
    }
    expect(prompt).toContain("[{\"path\": \"...\", \"why\": \"...\"}]");
    expect(prompt).toMatch(/every file exactly once/i);
    expect(prompt).toMatch(/do not change any file/i);
  });
});

describe("reading the agent's answer", () => {
  const answer = JSON.stringify([
    { path: "src/store.ts", why: "The new state lives here; read it first." },
    { path: "src/view.tsx", why: "Shows the state." },
    { path: "src/store.test.ts", why: "Proves the rules." },
  ]);

  it("takes plain JSON", () => {
    expect(parseGuide(answer, paths)).toEqual({
      rows: [
        { path: "src/store.ts", why: "The new state lives here; read it first." },
        { path: "src/view.tsx", why: "Shows the state." },
        { path: "src/store.test.ts", why: "Proves the rules." },
      ],
      missed: [],
    });
  });

  it("takes JSON inside a code fence with words around it", () => {
    const wrapped = `Here is the guide:\n\n\`\`\`json\n${answer}\n\`\`\`\nHope that helps.`;
    expect(parseGuide(wrapped, paths)?.rows).toHaveLength(3);
  });

  it("drops files the diff does not have and repeats, and lists missed files last in diff order", () => {
    const guide = parseGuide(JSON.stringify([
      { path: "src/view.tsx", why: "Start here." },
      { path: "src/made-up.ts", why: "Not in the diff." },
      { path: "src/view.tsx", why: "Again." },
      { path: "./src/store.ts", why: "  Then the state.  " },
    ]), paths);
    expect(guide).toEqual({
      rows: [
        { path: "src/view.tsx", why: "Start here." },
        { path: "src/store.ts", why: "Then the state." },
      ],
      missed: ["src/store.test.ts"],
    });
  });

  it("cuts a long reason and skips rows without a usable path", () => {
    const guide = parseGuide(JSON.stringify([
      { path: "src/store.ts", why: "x".repeat(GUIDE_WHY_CHARS + 40) },
      { path: 3, why: "bad" },
      { why: "no path" },
      "text",
      { path: "src/view.tsx" },
    ]), paths);
    expect(guide?.rows[0].why).toHaveLength(GUIDE_WHY_CHARS);
    expect(guide?.rows.map((row) => row.path)).toEqual(["src/store.ts", "src/view.tsx"]);
    expect(guide?.rows[1].why).toBe("");
  });

  it("is nothing when there is no list, or no file from the diff in it", () => {
    expect(parseGuide("I could not read the diff.", paths)).toBeNull();
    expect(parseGuide("{\"path\": \"src/store.ts\"}", paths)).toBeNull();
    expect(parseGuide(JSON.stringify([{ path: "other.ts", why: "x" }]), paths)).toBeNull();
    expect(parseGuide("", paths)).toBeNull();
  });
});

describe("the order to show files in", () => {
  it("follows the guide, then the files it missed", () => {
    const guide = { rows: [{ path: "src/view.tsx", why: "" }], missed: ["src/store.ts", "src/store.test.ts"] };
    expect(guideOrder(guide, paths)).toEqual(["src/view.tsx", "src/store.ts", "src/store.test.ts"]);
  });

  it("keeps files that joined the diff after the guide was written, at the end", () => {
    const guide = { rows: [{ path: "src/view.tsx", why: "" }], missed: [] };
    expect(guideOrder(guide, [...paths, "new.ts"])).toEqual(["src/view.tsx", "src/store.ts", "src/store.test.ts", "new.ts"]);
  });

  it("leaves out files that left the diff", () => {
    const guide = { rows: [{ path: "gone.ts", why: "" }, { path: "src/view.tsx", why: "" }], missed: [] };
    expect(guideOrder(guide, ["src/view.tsx"])).toEqual(["src/view.tsx"]);
  });
});
