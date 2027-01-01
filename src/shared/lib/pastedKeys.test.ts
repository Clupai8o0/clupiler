import { describe, expect, it } from "vitest";
import { findKeys, hideKeys } from "./pastedKeys";

// Built at run time, so no scanner takes a test string for a real credential.
const body = (length: number) => "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0".slice(0, length);
const openai = `sk-${body(32)}`;
const github = `ghp_${body(36)}`;
const google = `AIza${body(35)}`;
const groq = `gsk_${body(40)}`;
const xai = `xai-${body(40)}`;
const hugging = `hf_${body(34)}`;
const npm = `npm_${body(36)}`;
const stripe = `sk_${"live"}_${body(24)}`;
const aws = `AKIA${"ABCDEFGHIJKLMNOP"}`;
const pem = `-----BEGIN RSA ${"PRIVATE"} KEY-----\n${body(40)}\n-----END RSA ${"PRIVATE"} KEY-----`;

describe("findKeys", () => {
  it.each([openai, github, google, groq, xai, hugging, npm, stripe, aws, pem])(
    "finds a key by its shape: %#",
    (key) => {
      const text = `use ${key} for this`;
      const hits = findKeys(text);
      expect(hits).toHaveLength(1);
      expect(text.slice(hits[0].start, hits[0].end)).toBe(key);
      expect(hits[0].kind).toMatch(/\S/);
    },
  );

  it("finds a named value that is long and random", () => {
    const text = `OPENROUTER_API_KEY=${body(40)}`;
    const [hit] = findKeys(text);
    expect(text.slice(hit.start, hit.end)).toBe(body(40));
  });

  it("finds the password in a database address", () => {
    const text = `postgres://app:${body(20)}@db.internal:5432/main`;
    expect(findKeys(text)).toHaveLength(1);
  });

  it.each([
    "const token: string = input.value;",
    "password = getPassword()",
    "api_key: process.env.API_KEY",
    "set the secret=changeme in staging",
    "postgres://localhost:5432/main",
    "the sk-learn library and a pk-12 school",
    "Authorization: Bearer <token>",
  ])("leaves ordinary text alone: %s", (text) => {
    expect(findKeys(text)).toEqual([]);
  });

  it("reports several keys in order", () => {
    const hits = findKeys(`${openai}\n${github}`);
    expect(hits.map((hit) => hit.start)).toEqual([0, openai.length + 1]);
  });

  it("scans a 32 KB paste in a few milliseconds", () => {
    const text = `${"const value = compute(input, 42);\n".repeat(960)}${openai}`;
    const started = performance.now();
    expect(findKeys(text)).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(50);
  });
});

describe("hideKeys", () => {
  it("swaps each key for a marker that shows its last four characters", () => {
    const result = hideKeys(`first ${openai} then ${github}.`);
    expect(result.hidden).toBe(2);
    expect(result.text).toBe(
      `first [key hidden ····${openai.slice(-4)}] then [key hidden ····${github.slice(-4)}].`,
    );
  });

  it("hides a private key whole", () => {
    const result = hideKeys(pem);
    expect(result.text).not.toContain(body(40));
    expect(result.hidden).toBe(1);
  });

  it("returns the same text when there is no key", () => {
    expect(hideKeys("nothing here")).toEqual({ text: "nothing here", hidden: 0 });
  });

  it("does not take its own marker for a key", () => {
    const once = hideKeys(`a ${openai}`).text;
    expect(hideKeys(once)).toEqual({ text: once, hidden: 0 });
  });
});
