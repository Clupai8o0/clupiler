import { describe, expect, it } from "vitest";
import { groupStartedSessions, startedNavigationIds, type StartedNode } from "./sessionListHelpers";

const rows = (...ids: string[]) => ids.map((id) => ({ id }));

type Shape = [string, Shape[]];
const shape = (node: StartedNode<{ id: string }>): Shape => [node.session.id, node.children.map(shape)];

const one = "app-top-a";
const two = `app-${one}-b`;
const three = `app-${two}-c`;
const four = `app-${three}-d`;

describe("groupStartedSessions depth", () => {
  it("keeps three levels at their own depth", () => {
    const { roots, childIds } = groupStartedSessions(rows("top", one, two));
    expect([...roots.keys()]).toEqual(["top"]);
    expect(shape(roots.get("top")!)).toEqual(["top", [[one, [[two, []]]]]]);
    expect([...childIds]).toEqual([one, two]);
  });

  it("attaches a fifth level to the fourth", () => {
    const { roots } = groupStartedSessions(rows("top", one, two, three, four));
    expect(shape(roots.get("top")!)).toEqual([
      "top",
      [[one, [[two, [[three, []], [four, []]]]]]],
    ]);
  });

  it("sends a cycle back to the top level", () => {
    const callers: Record<string, string> = { a: "b", b: "a", c: "a" };
    const { roots, childIds } = groupStartedSessions(rows("a", "b", "c"), (id) => callers[id]);
    expect([...childIds]).toEqual(["c"]);
    expect([...roots.keys()]).toEqual(["a"]);
    expect(shape(roots.get("a")!)).toEqual(["a", [["c", []]]]);
  });

  it("leaves a chat whose parent is not listed at the top, with its own children", () => {
    const { roots, childIds } = groupStartedSessions(rows(two, three));
    expect([...roots.keys()]).toEqual([two]);
    expect([...childIds]).toEqual([three]);
  });

  it("keeps the listed order inside a parent", () => {
    const { roots } = groupStartedSessions(
      rows("app-top-z", "top", "app-top-a", "app-top-m"),
    );
    expect(roots.get("top")!.children.map((node) => node.session.id)).toEqual([
      "app-top-z",
      "app-top-a",
      "app-top-m",
    ]);
  });
});

describe("chats that keep their own place", () => {
  const chats = [
    { id: "top" },
    { id: "app-top-1", pinned: true },
    { id: "app-app-top-1-1" },
    { id: "app-top-2" },
  ];

  it("never nests a pinned chat, and hangs its own launches under it", () => {
    const { roots, childIds } = groupStartedSessions(chats, undefined, (chat) => !!chat.pinned);
    expect([...childIds].sort()).toEqual(["app-app-top-1-1", "app-top-2"]);
    expect(roots.get("top")?.children.map((node) => node.session.id)).toEqual(["app-top-2"]);
    expect(roots.get("app-top-1")?.children.map((node) => node.session.id)).toEqual(["app-app-top-1-1"]);
  });

  it("walks started chats in the order they are drawn", () => {
    const { roots } = groupStartedSessions(chats);
    expect(startedNavigationIds(["other", "top"], roots)).toEqual([
      "other",
      "top",
      "app-top-1",
      "app-app-top-1-1",
      "app-top-2",
    ]);
    expect(startedNavigationIds(["other"], roots)).toEqual(["other"]);
  });
});
