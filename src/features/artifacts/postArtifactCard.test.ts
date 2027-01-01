import { describe, expect, it } from "vitest";
import { isArtifactCard } from "./postArtifactCard";

describe("isArtifactCard", () => {
  it("takes a card the saved chat keeps", () => {
    expect(isArtifactCard({ id: "doc-report_1", kind: "document", title: "Report" })).toBe(true);
    expect(isArtifactCard({ id: "page", kind: "html", title: "Page", summary: "One line" })).toBe(true);
  });

  it.each([
    ["a path for an id", { id: "../report", kind: "document", title: "Report" }],
    ["no id", { id: "", kind: "document", title: "Report" }],
    ["a title of spaces", { id: "doc", kind: "document", title: "   " }],
    ["an unknown kind", { id: "doc", kind: "sheet", title: "Report" }],
    ["a summary that is not text", { id: "doc", kind: "document", title: "Report", summary: 4 }],
  ])("refuses a card with %s, which the saved chat would drop", (_, card) => {
    expect(isArtifactCard(card)).toBe(false);
  });

  it("refuses what is not a card", () => {
    expect(isArtifactCard(null)).toBe(false);
    expect(isArtifactCard([])).toBe(false);
    expect(isArtifactCard("doc")).toBe(false);
  });
});
