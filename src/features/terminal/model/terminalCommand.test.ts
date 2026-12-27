import { describe, expect, it } from "vitest";
import { selectedCommand, terminalCommand } from "./terminalCommand";

describe("terminalCommand", () => {
  it("offers shell fences only", () => {
    expect(terminalCommand("npm test\n", "bash")).toBe("npm test");
    expect(terminalCommand("npm test\n", "ZSH")).toBe("npm test");
    for (const language of ["", "text", "ts", "json", "powershell"]) {
      expect(terminalCommand("npm test\n", language)).toBeNull();
    }
    expect(terminalCommand("dir\n", "powershell", true)).toBe("dir");
    expect(terminalCommand("\n  \n", "bash")).toBeNull();
  });

  it("keeps several lines and their indentation, without a last newline", () => {
    expect(terminalCommand("\nfor f in *; do\n  echo $f\ndone\n\n", "sh")).toBe(
      "for f in *; do\n  echo $f\ndone",
    );
  });

  it("drops prompts and the output under them", () => {
    expect(
      terminalCommand(
        "$ git status\nOn branch main\n$ npm i \\\n>   react\nadded 1 package\n",
        "console",
      ),
    ).toBe("git status\nnpm i \\\n  react");
    expect(terminalCommand("$ npm i\n", "bash")).toBe("npm i");
    expect(
      terminalCommand("sam@mac:~/app$ ls\nREADME.md\n", "console"),
    ).toBe("ls");
    expect(terminalCommand("(venv) sam@mac app % ls\n", "console")).toBe("ls");
  });

  it("refuses a transcript whose commands it cannot tell from the output", () => {
    expect(terminalCommand("PS> dir\nREADME.md\n", "console")).toBeNull();
    expect(terminalCommand("PS C:\\app> dir\n", "console")).toBeNull();
    expect(terminalCommand("npm i\n", "console")).toBe("npm i");
    expect(
      terminalCommand("$ cat <<EOF\n> hello\n> EOF\n", "console"),
    ).toBeNull();
    expect(
      terminalCommand("$ yarn build\nyarn run v1.22.0\n$ vite build\n", "console"),
    ).toBeNull();
    expect(
      terminalCommand("$ yarn build\nyarn run v1.22.0\n$ vite build\n", "bash"),
    ).toBeNull();
    for (const unfinished of [
      "$ echo 'a\n> b'\n$ echo 'c\n> d'\n",
      "$ git status |\n> head -1\n$ echo done\n",
      "$ for f in *; do\n> echo $f\n> done\n",
      "$ echo 'a\n> b'\n",
    ]) {
      expect(terminalCommand(unfinished, "console")).toBeNull();
    }
    expect(
      terminalCommand("$ npm run build\n> vite build\n", "console"),
    ).toBe("npm run build");
  });

  it("takes any selected words, without prompt marks", () => {
    expect(selectedCommand("npm\u00a0run dev ")).toBe("npm run dev");
    expect(selectedCommand("src/app/App.tsx")).toBe("src/app/App.tsx");
    expect(selectedCommand("$ npm i\nadded 1 package")).toBe("npm i");
    expect(selectedCommand("$ cat <<EOF\n> a\n> EOF")).toBeNull();
    expect(selectedCommand("ls\u001b[201~\u0003")).toBe("ls[201~");
  });

  it("keeps a script that only mentions a dollar later on", () => {
    expect(terminalCommand("echo a\n$ b\n", "bash")).toBe("echo a\n$ b");
  });

  it("removes control characters that could end a paste and run the rest", () => {
    expect(terminalCommand("echo a\u001b[201~\u0003\rrm x\n", "bash")).toBe(
      "echo a[201~\nrm x",
    );
  });
});
