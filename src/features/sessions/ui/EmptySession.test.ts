import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EmptySession } from "./EmptySession";

describe("empty session background", () => {
  it.each(["~", "/work/demo"])("keeps the ordinary composer visible in %s", (cwd) => {
    const markup = renderToStaticMarkup(createElement(EmptySession, { cwd, composer: createElement("textarea") }));
    expect(markup).toContain("<textarea");
    expect(markup).toContain("What should we work on");
    expect(markup).not.toContain("data-setup-sentence");
  });

  it("renders the arcade when no chat background is selected", () => {
    const markup = renderToStaticMarkup(
      createElement(EmptySession, { cwd: "/work/demo" }),
    );

    expect(markup).toContain("<canvas");
  });

  it("does not render the arcade over a selected chat background", () => {
    const markup = renderToStaticMarkup(
      createElement(EmptySession, {
        cwd: "/work/demo",
        hasChatBackground: true,
      }),
    );

    expect(markup).not.toContain("<canvas");
  });
});
