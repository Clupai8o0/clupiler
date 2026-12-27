import type { ShellPlace } from "../../../platform/tauri/pty";

type TerminalInput = {
  /** A shell is waiting at an empty prompt. */
  atPrompt: () => boolean;
  /**
   * Types text at the prompt if the shell is in this folder. Resolves false
   * when it could not.
   */
  insert: (text: string, cwd: string) => Promise<boolean>;
};

const terminals = new Map<string, TerminalInput>();
const waiting = new Map<string, Set<(terminal: TerminalInput) => void>>();

/** How long a terminal that was just opened has to start. */
const START_WAIT_MS = 10_000;

/** A terminal view offers itself here while its shell is running. */
export function registerTerminalInput(
  id: string,
  terminal: TerminalInput,
): () => void {
  terminals.set(id, terminal);
  for (const ready of waiting.get(id) ?? []) ready(terminal);
  waiting.delete(id);
  return () => {
    if (terminals.get(id) === terminal) terminals.delete(id);
  };
}

export function terminalAtPrompt(id: string): boolean {
  return terminals.get(id)?.atPrompt() ?? false;
}

/**
 * Put text at a terminal's prompt without running it. The terminal may still
 * be opening.
 */
export async function insertIntoTerminal(
  id: string,
  text: string,
  cwd: string,
): Promise<boolean> {
  const terminal = terminals.get(id) ?? (await terminalStarted(id));
  return terminal ? terminal.insert(text, cwd) : false;
}

function terminalStarted(id: string): Promise<TerminalInput | null> {
  return new Promise((resolve) => {
    const queue = waiting.get(id) ?? new Set();
    waiting.set(id, queue);
    const ready = (terminal: TerminalInput) => {
      window.clearTimeout(timer);
      resolve(terminal);
    };
    const timer = window.setTimeout(() => {
      queue.delete(ready);
      if (!queue.size && waiting.get(id) === queue) waiting.delete(id);
      resolve(null);
    }, START_WAIT_MS);
    queue.add(ready);
  });
}

// What xterm answers by itself: focus, cursor, device and colour reports.
const AUTO_REPLY = /^\x1b(?:\[(?:[IO]|[?>=]?[\d;]*\$?[Rcnty])$|[\]P][\s\S])/;
const LINE_SENT = /[\r\n\x03\x04\x1a]$/;

/**
 * Whether the prompt still holds what someone typed: a half-typed line, or a
 * chord left open. Keys typed ahead of a prompt stay on its line, so only a
 * line that was sent (or cancelled) leaves the next prompt empty.
 */
export function trackTyping() {
  let typed = false;
  let sent = false;
  return {
    typed: () => typed,
    data(data: string) {
      if (AUTO_REPLY.test(data)) return;
      typed = true;
      sent = LINE_SENT.test(data);
    },
    prompt() {
      if (sent) typed = false;
    },
  };
}

/** Shells with many plugins can take many seconds on a busy computer. */
const PROMPT_WAIT_MS = 60_000;
const BLIND_WAIT_MS = 1_500;
const POLL_MS = 40;

type PromptTerminal = {
  paste: (text: string) => void;
  input: (text: string) => void;
};

/**
 * A shell turns bracketed paste on when its prompt is ready, and inside one a
 * newline is text. Before that, a key could answer a question its startup
 * asks. Where shells have no such mode (`blind`), one line is typed after a
 * moment, but never several: there a newline runs the line.
 */
export async function typeAtPrompt(
  term: PromptTerminal,
  text: string,
  { closed, atPrompt, blind, place }: {
    closed: () => boolean;
    atPrompt: () => boolean;
    blind: boolean;
    place: () => Promise<ShellPlace>;
  },
): Promise<boolean> {
  const typesBlind = blind && !text.includes("\n");
  const deadline = Date.now() + (typesBlind ? BLIND_WAIT_MS : PROMPT_WAIT_MS);
  while (!closed() && Date.now() < deadline) {
    if (atPrompt()) {
      const now = await place();
      if (now === "elsewhere") return false;
      // Read again: the prompt may have gone meanwhile.
      if (now === "ready" && !closed() && atPrompt()) {
        term.paste(text);
        return true;
      }
    }
    await new Promise((resolve) => window.setTimeout(resolve, POLL_MS));
  }
  if (!typesBlind || closed()) return false;
  if ((await place()) !== "ready" || closed()) return false;
  // A bare tab would ask the shell to complete.
  term.input(text.replace(/\t/g, " "));
  return true;
}
