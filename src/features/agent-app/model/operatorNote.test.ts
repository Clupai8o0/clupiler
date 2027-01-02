import { describe, expect, it } from "vitest";
import { operatorNote } from "./operatorNote";

describe("operatorNote", () => {
  const cli = "'/Applications/Clupiler.app/Contents/MacOS/monocode' app";

  it("advertises project Mono setup only in ordinary sessions", () => {
    for (const reason of ["default", "command"] as const) {
      const note = operatorNote({ cli, reason });
      expect(note).toContain("monos.list");
      expect(note).toContain("monos.configure");
    }
    expect(operatorNote({ cli, reason: "mono" })).not.toContain("monos.configure");
  });

  it("tells a default session it needs no command and can reach other projects", () => {
    const note = operatorNote({ cli, reason: "default" });
    expect(note).toMatch(/^<monocode_app>\nApp access is on in this thread\./);
    expect(note).toContain(`Run \`${cli} --help\``);
    expect(note).toContain('pass `"project"`');
    expect(note).toContain("Client projects are walled off");
    expect(note).toContain(`${cli} sessions.list --json '{"workingOnly":true}'`);
    expect(note).not.toContain("/operator");
    expect(note.endsWith("</monocode_app>")).toBe(true);
    expect(note).toContain("Project home, shown under every new chat");
    expect(note).toContain("`.claude/handoff.md`");
  });

  it("tells a client session it is walled in", () => {
    const note = operatorNote({ cli, reason: "default", client: true });
    expect(note).toContain("This is a client project");
    expect(note).toContain("run on Claude Code, Codex or Antigravity only.");
    expect(note).not.toContain('pass `"project"`');
  });

  it("tells every session how to report a Clupiler bug, and client ones what to leave out", () => {
    expect(operatorNote({ cli, reason: "default" })).toContain("`bugs.report`");
    expect(operatorNote({ cli, reason: "mono" })).toContain("`bugs.report`");
    const client = operatorNote({ cli, reason: "default", client: true });
    expect(client).toContain("`bugs.report`");
    expect(client).toContain("no client names");
    expect(operatorNote({ cli, reason: "default" })).not.toContain("no client names");
  });

  it("tells every agent how to split a long task into progress goals", () => {
    for (const reason of ["default", "command", "mono"] as const) {
      const note = operatorNote({ cli, reason });
      expect(note).toContain("split it into 3 to 7 goals first");
      expect(note).toContain("call `progress` with");
      expect(note).toContain('`{"action":"set","goals":[{"text","minutes","steps"}]}`');
      expect(note).toContain("Estimate your own working time, not a person's.");
      expect(note).toContain('Call `{"action":"next"}`');
      expect(note).toContain('`{"action":"update"}`');
      expect(note).toContain('`{"action":"clear"}`');
      expect(note).toContain("Skip it for short tasks.");
      expect(note.indexOf("`progress`")).toBeGreaterThan(
        note.indexOf("use `checklist`"),
      );
    }
  });

  it("tells every agent to give each decision its own clickable choices", () => {
    for (const reason of ["default", "command", "mono"] as const) {
      const note = operatorNote({ cli, reason });
      expect(note).toContain("one `- [ ]` sub-item per choice");
      expect(note).toContain("One choice per box");
    }
  });

  it("sends GPU requests to the Runpod guide, except in client projects", () => {
    for (const reason of ["default", "command", "mono"] as const) {
      expect(operatorNote({ cli, reason })).toContain("read `runpod.guide` first");
    }
    expect(operatorNote({ cli, reason: "default", client: true })).not.toContain("runpod");
  });

  it("keeps the Mono and command openings", () => {
    expect(operatorNote({ cli, reason: "mono" })).toContain(
      "App access is always enabled in this thread.",
    );
    expect(operatorNote({ cli, reason: "mono" })).not.toContain("Client projects");
    expect(operatorNote({ cli, reason: "command" })).toContain(
      "The user's Operator command enables app access",
    );
  });
});
