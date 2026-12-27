// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ShellPlace } from "../../../platform/tauri/pty";
import {
  insertIntoTerminal,
  registerTerminalInput,
  terminalAtPrompt,
  trackTyping,
  typeAtPrompt,
} from "./terminalInsert";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const at = (term: { ready: boolean }) => ({
  closed: () => false,
  atPrompt: () => term.ready,
  blind: false,
  place: async () => "ready" as ShellPlace,
});

function terminal(ready: boolean) {
  return {
    ready,
    paste: vi.fn(),
    input: vi.fn(),
  };
}

it("waits for a terminal that is still opening", async () => {
  const insert = vi.fn(async () => true);
  const inserted = insertIntoTerminal("late", "ls", "/app");
  expect(terminalAtPrompt("late")).toBe(false);
  const stop = registerTerminalInput("late", { atPrompt: () => true, insert });
  expect(await inserted).toBe(true);
  expect(insert).toHaveBeenCalledWith("ls", "/app");
  expect(terminalAtPrompt("late")).toBe(true);
  stop();
  expect(terminalAtPrompt("late")).toBe(false);
});

it("gives up on a terminal that never opens", async () => {
  const inserted = insertIntoTerminal("never", "ls", "/app");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await inserted).toBe(false);
});

it("pastes once the shell's prompt is ready", async () => {
  const term = terminal(false);
  const typed = typeAtPrompt(term, "a\nb", at(term));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(term.paste).not.toHaveBeenCalled();
  term.ready = true;
  await vi.advanceTimersByTimeAsync(40);
  expect(await typed).toBe(true);
  expect(term.paste).toHaveBeenCalledWith("a\nb");
});

it("types one line, and never several, where shells have no paste mode", async () => {
  const one = terminal(false);
  const typed = typeAtPrompt(one, "echo\ta", { ...at(one), blind: true });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await typed).toBe(true);
  expect(one.input).toHaveBeenCalledWith("echo a");

  const many = terminal(false);
  const refused = typeAtPrompt(many, "a\nb", { ...at(many), blind: true });
  await vi.advanceTimersByTimeAsync(61_000);
  expect(await refused).toBe(false);
  expect(many.input).not.toHaveBeenCalled();
  expect(many.paste).not.toHaveBeenCalled();
});

it("types nothing into a terminal closed while waiting", async () => {
  const term = terminal(false);
  let closed = false;
  const typed = typeAtPrompt(term, "ls", { ...at(term), closed: () => closed });
  closed = true;
  await vi.advanceTimersByTimeAsync(40);
  expect(await typed).toBe(false);
  expect(term.input).not.toHaveBeenCalled();
});

it("waits while a drawn prompt is not reading keys yet", async () => {
  const term = terminal(true);
  let place: ShellPlace = "busy";
  const typed = typeAtPrompt(term, "ls", { ...at(term), place: async () => place });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(term.paste).not.toHaveBeenCalled();
  place = "ready";
  await vi.advanceTimersByTimeAsync(40);
  expect(await typed).toBe(true);
  expect(term.paste).toHaveBeenCalledTimes(1);
});

it("types nothing when the shell is in another folder", async () => {
  const term = terminal(true);
  const elsewhere = { ...at(term), place: async () => "elsewhere" as ShellPlace };
  expect(await typeAtPrompt(term, "ls", elsewhere)).toBe(false);
  expect(term.paste).not.toHaveBeenCalled();
});

it("does not send several lines if the prompt goes away at the last moment", async () => {
  const term = terminal(true);
  const typed = typeAtPrompt(term, "a\nb", {
    ...at(term),
    place: async () => {
      term.ready = false;
      return "ready";
    },
  });
  await vi.advanceTimersByTimeAsync(61_000);
  expect(await typed).toBe(false);
  expect(term.paste).not.toHaveBeenCalled();
});

it("does not answer a question the shell's startup asks", async () => {
  const term = terminal(false);
  const typed = typeAtPrompt(term, "yarn", at(term));
  await vi.advanceTimersByTimeAsync(61_000);
  expect(await typed).toBe(false);
  expect(term.input).not.toHaveBeenCalled();
});

it("knows when a prompt holds something typed", () => {
  const typing = trackTyping();
  for (const reply of ["\x1b[I", "\x1b[3;1R", "\x1b[?1;2c", "\x1b]11;rgb:0/0/0\x07"]) {
    typing.data(reply);
  }
  expect(typing.typed()).toBe(false);

  // Typed ahead of the first prompt: it is still on the line.
  typing.data("ls");
  typing.prompt();
  expect(typing.typed()).toBe(true);
  typing.data("\r");
  expect(typing.typed()).toBe(true);
  typing.prompt();
  expect(typing.typed()).toBe(false);

  // Alt+Shift+P, which brings back the last command.
  typing.data("\x1bP");
  expect(typing.typed()).toBe(true);
  typing.data("\r");
  typing.prompt();

  typing.data("\x1b[A");
  typing.prompt();
  expect(typing.typed()).toBe(true);
  typing.data("\x03");
  typing.prompt();
  expect(typing.typed()).toBe(false);
});
