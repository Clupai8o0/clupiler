// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentMarkdown } from "../../sessions/ui/AgentMarkdown";
import { AddToTerminalContext, type AddToTerminal } from "./AddToTerminalButton";

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function render(text: string, add: AddToTerminal | null) {
  await act(async () => {
    root.render(
      createElement(
        AddToTerminalContext.Provider,
        { value: add },
        createElement(AgentMarkdown, { text, streaming: false }),
      ),
    );
  });
}

const buttons = () =>
  host.querySelectorAll<HTMLButtonElement>(".markdown-code-terminal");

it("adds a shell block's command and says so", async () => {
  const add = vi.fn(async () => true);
  await render("```bash\n$ npm test\n```\n\n```ts\nlet a = 1;\n```", add);
  expect(buttons()).toHaveLength(1);
  expect(buttons()[0].getAttribute("aria-label")).toBe("Add to terminal");
  await act(async () => buttons()[0].click());
  expect(add).toHaveBeenCalledWith("npm test");
  expect(buttons()[0].getAttribute("aria-label")).toBe("Added to terminal");
});

it("says when the command could not be added", async () => {
  await render("```sh\nls\n```", async () => false);
  await act(async () => buttons()[0].click());
  expect(buttons()[0].getAttribute("aria-label")).toBe(
    "Couldn't add to terminal",
  );
});

it("is absent where there is no terminal to add to", async () => {
  await render("```bash\nls\n```", null);
  expect(buttons()).toHaveLength(0);
});
