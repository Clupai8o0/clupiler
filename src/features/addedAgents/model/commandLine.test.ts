import { describe, expect, it } from "vitest";
import { readCommandLine, readNames, showCommandLine } from "./commandLine";

describe("a typed command", () => {
  it.each<[string, string, string[]]>([
    ["kimi acp", "kimi", ["acp"]],
    ["  my-agent   --acp  ", "my-agent", ["--acp"]],
    ['"/Apps/My Agent/bin/run" --name "two words"', "/Apps/My Agent/bin/run", ["--name", "two words"]],
    ["agent 'it''s' \"\"", "agent", ["its", ""]],
    [String.raw`agent a\ b "say \"hi\""`, "agent", ["a b", 'say "hi"']],
    ["agent --url=http://localhost:1/$HOME", "agent", ["--url=http://localhost:1/$HOME"]],
  ])("reads %s", (line, command, args) => {
    expect(readCommandLine(line)).toEqual({ command, args });
  });

  it("keeps backslashes on Windows", () => {
    expect(readCommandLine(String.raw`C:\Tools\agent.exe "D:\My files\x"`, true)).toEqual({
      command: String.raw`C:\Tools\agent.exe`,
      args: [String.raw`D:\My files\x`],
    });
  });

  it.each(["a | b", "a; b", "a && b", "a > file", "a `b`"])("refuses %s, which needs a shell", (line) => {
    expect(() => readCommandLine(line)).toThrow("One program only");
  });

  it("refuses an open quote, nothing, and a variable first", () => {
    expect(() => readCommandLine('agent "open')).toThrow("never closed");
    expect(() => readCommandLine("   ")).toThrow("Type the command");
    expect(() => readCommandLine("KEY=1 agent")).toThrow("Start with the program");
  });

  it("reads back what it shows", () => {
    const args = ["--acp", "two words", "", "it's", 'say "hi"', String.raw`back\slash`, "a|b", `both ' and "`];
    expect(readCommandLine(showCommandLine("/My Apps/agent", args))).toEqual({
      command: "/My Apps/agent",
      args,
    });
  });

  it("splits variable names however they are typed", () => {
    expect(readNames(" A_KEY, B_KEY\nA_KEY  C ")).toEqual(["A_KEY", "B_KEY", "C"]);
    expect(readNames(" ")).toEqual([]);
  });
});
