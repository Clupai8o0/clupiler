import { describe, expect, it } from "vitest";
import {
  KEPT_NEEDS_CAP,
  loadedWithoutTab,
  nextKeptNeeds,
} from "./keepLoaded";
import type { NeedsKind } from "./needsYou";

function needs(entries: [string, NeedsKind][]): ReadonlyMap<string, NeedsKind> {
  return new Map(entries);
}

describe("nextKeptNeeds", () => {
  it("keeps a chat that failed, hit a limit or has a held queue", () => {
    const kept = nextKeptNeeds(
      [],
      needs([
        ["a", "failed"],
        ["b", "limit"],
        ["c", "held"],
      ]),
    );
    expect([...kept]).toEqual(["a", "b", "c"]);
  });

  it("leaves out approvals and questions: an agent is still running there", () => {
    const kept = nextKeptNeeds(
      [],
      needs([
        ["a", "approval"],
        ["b", "question"],
        ["c", "failed"],
      ]),
    );
    expect([...kept]).toEqual(["c"]);
  });

  it("keeps the order and adds new chats at the end", () => {
    const first = nextKeptNeeds([], needs([["b", "limit"]]));
    const second = nextKeptNeeds(
      first,
      needs([
        ["a", "failed"],
        ["b", "limit"],
      ]),
    );
    expect([...second]).toEqual(["b", "a"]);
  });

  it("lets a chat go once it no longer needs the user", () => {
    const kept = nextKeptNeeds(["a", "b"], needs([["b", "held"]]));
    expect([...kept]).toEqual(["b"]);
  });

  it("returns the same list when nothing changed", () => {
    const previous = nextKeptNeeds(
      [],
      needs([
        ["a", "failed"],
        ["b", "limit"],
      ]),
    );
    const again = nextKeptNeeds(
      previous,
      needs([
        ["b", "limit"],
        ["a", "failed"],
      ]),
    );
    expect(again).toBe(previous);
  });

  it("stops at the cap, and a waiting chat joins when a place frees", () => {
    const many = needs(
      Array.from({ length: 5 }, (_, i) => [`s${i}`, "failed"] as [string, NeedsKind]),
    );
    const kept = nextKeptNeeds([], many, 3);
    expect([...kept]).toEqual(["s0", "s1", "s2"]);

    // The same chats, asked again: the ones kept do not swap places.
    expect(nextKeptNeeds(kept, many, 3)).toBe(kept);

    const fewer = new Map(many);
    fewer.delete("s1");
    expect([...nextKeptNeeds(kept, fewer, 3)]).toEqual(["s0", "s2", "s3"]);
  });

  it("has a fixed cap by default", () => {
    const many = needs(
      Array.from(
        { length: KEPT_NEEDS_CAP + 4 },
        (_, i) => [`s${i}`, "limit"] as [string, NeedsKind],
      ),
    );
    expect(KEPT_NEEDS_CAP).toBeGreaterThanOrEqual(8);
    expect(KEPT_NEEDS_CAP).toBeLessThanOrEqual(32);
    expect(nextKeptNeeds([], many)).toHaveLength(KEPT_NEEDS_CAP);
  });
});

describe("loadedWithoutTab", () => {
  it("joins the finished chats nobody has opened with the kept ones", () => {
    const out = loadedWithoutTab(new Set(["done"]), ["failed"]);
    expect(out).toEqual(new Set(["done", "failed"]));
  });

  it("returns the finished set itself when nothing is added", () => {
    const finished = new Set(["done"]);
    expect(loadedWithoutTab(finished, [])).toBe(finished);
    expect(loadedWithoutTab(finished, ["done"])).toBe(finished);
  });
});
