const SCRIPT_LANGUAGES = new Set(["bash", "sh", "shell", "zsh", "fish"]);
const WINDOWS_LANGUAGES = new Set([
  "powershell",
  "pwsh",
  "ps1",
  "bat",
  "batch",
  "cmd",
]);
/** Fences that show a terminal: prompts, commands and what they printed. */
const TRANSCRIPT_LANGUAGES = new Set([
  "console",
  "shellsession",
  "shell-session",
  "terminal",
]);

/** "$ ", "% ", "user@host:~/app$ " or "(venv) user@host app % ". */
const PROMPT = /^\s*(?:\([\w.-]+\) )?(?:[\w.-]+@[\w.-]+[: ]\S* ?)?[$%] /;

/** A here-document, or a line that ends where more has to follow. */
const UNFINISHED = /<<-?\s*["'\w]|(?:[|({]|&&|\b(?:do|then|else))[^\S\n]*$/m;

/**
 * What "Add to terminal" types for a code fence, or null when the fence holds
 * no shell command. Prompt marks go, and so does output under a prompt.
 */
export function terminalCommand(
  code: string,
  language: string,
  windows = false,
): string | null {
  const lang = language.toLowerCase();
  const transcript = TRANSCRIPT_LANGUAGES.has(lang);
  if (
    !transcript &&
    !SCRIPT_LANGUAGES.has(lang) &&
    !(windows && WINDOWS_LANGUAGES.has(lang))
  ) {
    return null;
  }
  // An escape sequence in the text could end the paste early and run the rest.
  const lines = code
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
    .split("\n");
  const filled = lines.filter((line) => line.trim());
  const prompted = transcript
    ? filled.some((line) => PROMPT.test(line))
    : filled.length > 0 && PROMPT.test(filled[0]);
  // Yarn prints the script it runs with a "$ " of its own.
  if (prompted && /^yarn run v\d/m.test(code)) return null;
  // Without a prompt there is no telling a command from what it printed.
  if (transcript && !prompted && filled.length > 1) return null;
  if (transcript && !prompted && /^\s*PS\b[^>]*>/.test(filled[0] ?? "")) return null;
  const commands = prompted ? promptedCommands(lines) : lines;
  if (prompted && commands.some(unfinished)) return null;
  const command = commands
    .join("\n")
    .replace(/^(?:[^\S\n]*\n)+/, "")
    .trimEnd();
  return command.trim() ? command : null;
}

/**
 * What "Add to terminal" types for text selected in a reply: the words as they
 * are, without prompt marks. Null when a prompt's command can't be told from
 * what it printed.
 */
export function selectedCommand(text: string): string | null {
  // A page's no-break spaces look like spaces, but a shell reads a letter.
  return terminalCommand(text.replace(/\u00a0/g, " "), "sh");
}

/** The "> " lines that finish a command look the same as printed ones. */
function unfinished(command: string): boolean {
  return (
    UNFINISHED.test(command) ||
    ["'", '"', "`"].some((quote) => command.split(quote).length % 2 === 0)
  );
}

/** The commands typed at a prompt, with the lines a trailing "\" continues. */
function promptedCommands(lines: string[]): string[] {
  const commands: string[] = [];
  let continues = false;
  for (const line of lines) {
    const prompt = PROMPT.test(line);
    if (!prompt && !continues) continue;
    const text = prompt
      ? line.replace(PROMPT, "")
      : line.replace(/^\s*> /, "");
    if (prompt) {
      commands.push(text);
    } else {
      commands[commands.length - 1] += `\n${text}`;
    }
    continues = text.endsWith("\\");
  }
  return commands;
}
