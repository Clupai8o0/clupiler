/** Splits a typed command the way a terminal would, for one program and its
 * arguments. No shell ever sees it, so anything only a shell can do is refused. */
export function readCommandLine(
  line: string,
  windows = false,
): { command: string; args: string[] } {
  const words: string[] = [];
  let word = "";
  let started = false;
  let quote = "";
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at]!;
    if (quote) {
      if (char === quote) {
        quote = "";
      } else if (char === "\\" && quote === '"' && !windows && /["\\]/.test(line[at + 1] ?? "")) {
        word += line[(at += 1)];
      } else {
        word += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started || word) {
        words.push(word);
      }
      word = "";
      started = false;
    } else if (char === "\\" && !windows && at + 1 < line.length) {
      word += line[(at += 1)];
    } else if (/[|&;<>`]/.test(char)) {
      throw new Error("One program only: |, &, ; and > don't work here");
    } else {
      word += char;
    }
  }
  if (quote) {
    throw new Error("A quote in the command is never closed");
  }
  if (started || word) {
    words.push(word);
  }
  const [command, ...args] = words;
  if (!command) {
    throw new Error("Type the command that starts the agent");
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(command)) {
    throw new Error("Start with the program. Variables go in the box below, by name");
  }
  return { command, args };
}

/** The same command as one line to read, or to change and read back. */
export function showCommandLine(command: string, args: readonly string[]): string {
  return [command, ...args]
    .map((word) => {
      if (word && !/[\s"'\\|&;<>`]/.test(word)) {
        return word;
      }
      return word.includes("'") ? `"${word.replace(/(["\\])/g, "\\$1")}"` : `'${word}'`;
    })
    .join(" ");
}

/** Variable names from a box, split by spaces, commas or lines. */
export const readNames = (text: string): string[] => [
  ...new Set(text.split(/[\s,]+/).filter(Boolean)),
];
