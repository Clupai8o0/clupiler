import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (path: string) =>
  readFileSync(new URL(path, import.meta.url), "utf8");

// App spreads these into PaneTree, so TypeScript does not object when PaneTree
// has no such prop, and the pane simply never gets it. "Switch account" at a
// usage limit was missing from every tab that way.
it("passes every pane prop App builds on to the pane", () => {
  const app = read("../../../app/App.tsx");
  const tree = read("./PaneTree.tsx");
  const start = app.indexOf("const sessionPaneProps = {");
  const body = app.slice(start, app.indexOf("\n  };", start));
  const props = [...body.matchAll(/^ {4}(\w+)[,:]/gm)].map((match) => match[1]);
  expect(props.length).toBeGreaterThan(50);
  const pane = tree.slice(tree.indexOf("<SessionPane\n"));
  const dropped = props.filter(
    (name) => !new RegExp(`^\\s+${name}(=|$)`, "m").test(pane.slice(0, pane.indexOf("/>\n"))),
  );
  expect(dropped).toEqual([]);
});
