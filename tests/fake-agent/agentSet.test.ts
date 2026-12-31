import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CASES,
  CASE_PARTS,
  expandTemplate,
  planRuns,
  verdict,
} from "../../scripts/lib/agentSet.mjs";

const SET = fileURLToPath(new URL("../smoke/agent-set/", import.meta.url));
const json = (name: string) => JSON.parse(readFileSync(`${SET}${name}`, "utf8"));

const agent = {
  id: "paper",
  name: "Paper",
  vars: { label: "Fake Paper", stopBudgetMs: 500 },
  seed: { localStorage: { "monocode.lastModel": "paper", shared: "from agent" } },
  pick: [{ do: "click", text: "{{agent.label}}" }, { do: "wait", ms: 300 }],
};
const template = {
  name: "stop",
  timeoutMs: 60000,
  seed: { localStorage: { shared: "from template", other: "{{repo}}/x" } },
  steps: [
    { do: "press", key: "Meta+t" },
    { use: "pick" },
    { do: "expect", text: "{{agent.label}} is ready in {{project}}" },
    { do: "measure", name: "stop-to-idle", timeout: "{{agent.stopBudgetMs}}" },
    { do: "quit" },
  ],
};

describe("one smoke template, filled in for an agent", () => {
  it("names the script after the agent and the case", () => {
    expect(expandTemplate(template, agent).name).toBe("agent-paper-stop");
  });

  it("fills the agent's values into text and leaves other placeholders alone", () => {
    const script = expandTemplate(template, agent);
    expect(script.steps[3]).toEqual({ do: "expect", text: "Fake Paper is ready in {{project}}" });
    expect(script.seed.localStorage.other).toBe("{{repo}}/x");
  });

  it("keeps a number a number when the whole value is one placeholder", () => {
    expect(expandTemplate(template, agent).steps[4].timeout).toBe(500);
  });

  it("puts the agent's own steps where the template asks for them, filled in", () => {
    const script = expandTemplate(template, agent);
    expect(script.steps.slice(0, 3)).toEqual([
      { do: "press", key: "Meta+t" },
      { do: "click", text: "Fake Paper" },
      { do: "wait", ms: 300 },
    ]);
    expect(script.steps).toHaveLength(6);
  });

  it("drops the marker when the agent has no steps of its own", () => {
    const script = expandTemplate(template, { ...agent, pick: [] });
    expect(script.steps.map((step: { do: string }) => step.do)).toEqual([
      "press",
      "expect",
      "measure",
      "quit",
    ]);
  });

  it("merges the saved settings, and the agent's win", () => {
    expect(expandTemplate(template, agent).seed.localStorage).toEqual({
      "monocode.lastModel": "paper",
      shared: "from agent",
      other: "{{repo}}/x",
    });
  });

  it("names the missing value and the agent when a placeholder has none", () => {
    const broken = { ...template, steps: [{ do: "expect", text: "{{agent.hangText}}" }] };
    expect(() => expandTemplate(broken, agent)).toThrow(/hangText.*paper|paper.*hangText/);
  });

  it("refuses a marker it does not know", () => {
    const broken = { ...template, steps: [{ use: "teardown" }] };
    expect(() => expandTemplate(broken, agent)).toThrow(/teardown/);
  });

  it("changes neither the template nor the agent", () => {
    const before = JSON.stringify([template, agent]);
    expandTemplate(template, agent);
    expect(JSON.stringify([template, agent])).toBe(before);
  });
});

describe("the runs the set plans", () => {
  const agents = [{ ...agent, id: "one" }, { ...agent, id: "two" }];

  it("runs every case for every agent, agents in the listed order", () => {
    const plan = planRuns(agents);
    expect(plan.map((run: { agent: string; case: string }) => `${run.agent}:${run.case}`)).toEqual([
      "one:stop",
      "one:queue",
      "one:quit",
      "one:hung",
      "two:stop",
      "two:queue",
      "two:quit",
      "two:hung",
    ]);
  });

  it("runs quit as two parts, and only the second keeps the first one's data", () => {
    const quit = planRuns(agents, { agent: "two", case: "quit" });
    expect(quit).toEqual([
      {
        agent: "two",
        case: "quit",
        parts: [
          { template: "quit-a", name: "agent-two-quit-a", keepData: false },
          { template: "quit-b", name: "agent-two-quit-b", keepData: true },
        ],
      },
    ]);
  });

  it("can be narrowed to one agent or one case", () => {
    expect(planRuns(agents, { agent: "one" })).toHaveLength(4);
    expect(planRuns(agents, { case: "hung" })).toHaveLength(2);
  });

  it("refuses an agent or a case it does not know, by name", () => {
    expect(() => planRuns(agents, { agent: "three" })).toThrow(/three/);
    expect(() => planRuns(agents, { case: "steer" })).toThrow(/steer/);
  });
});

describe("the verdict on a finished set", () => {
  const agents = [
    { ...agent, id: "one" },
    { ...agent, id: "two", knownGaps: { hung: "14c step 4" } },
  ];

  it("passes when every run passed", () => {
    const result = verdict(agents, [
      { agent: "one", case: "stop", passed: true },
      { agent: "two", case: "stop", passed: true },
    ]);
    expect(result.ok).toBe(true);
    expect(result.rows.map((row: { state: string }) => row.state)).toEqual(["pass", "pass"]);
    expect(result.problems).toEqual([]);
  });

  it("fails on a failure nobody listed", () => {
    const result = verdict(agents, [{ agent: "one", case: "hung", passed: false }]);
    expect(result.ok).toBe(false);
    expect(result.rows[0].state).toBe("fail");
    expect(result.problems[0]).toMatch(/one.*hung/);
  });

  it("lets a listed gap fail, and says why it is listed", () => {
    const result = verdict(agents, [{ agent: "two", case: "hung", passed: false }]);
    expect(result.ok).toBe(true);
    expect(result.rows[0]).toMatchObject({ state: "known gap", note: "14c step 4" });
  });

  it("fails when a listed gap now passes, so the list is cleaned up", () => {
    const result = verdict(agents, [{ agent: "two", case: "hung", passed: true }]);
    expect(result.ok).toBe(false);
    expect(result.rows[0].state).toBe("gap closed");
    expect(result.problems[0]).toMatch(/two.*hung/);
  });
});

describe("the checked-in set", () => {
  const agents = json("agents.json") as Array<{
    id: string;
    knownGaps?: Record<string, string>;
  }>;
  const templates = Object.values(CASE_PARTS).flat() as string[];

  it("has the four cases, quit in two parts", () => {
    expect(CASES).toEqual(["stop", "queue", "quit", "hung"]);
    expect(CASE_PARTS).toEqual({
      stop: ["stop"],
      queue: ["queue"],
      quit: ["quit-a", "quit-b"],
      hung: ["hung"],
    });
  });

  it("covers every agent with a fake, and the generic one no code names", () => {
    expect(agents.map((entry) => entry.id)).toEqual(
      expect.arrayContaining(["claude", "codex", "cursor", "grok", "antigravity", "opencode", "fx", "hermes", "deepseek", "devin", "pi", "omp", "added"]),
    );
    expect(new Set(agents.map((entry) => entry.id)).size).toBe(agents.length);
  });

  it("lists no gap for Claude or Codex, which are on the runtime already", () => {
    for (const id of ["claude", "codex"]) {
      expect(agents.find((entry) => entry.id === id)?.knownGaps ?? {}).toEqual({});
    }
  });

  it("lists gaps only for cases that exist, each with a reason", () => {
    for (const entry of agents) {
      for (const [name, reason] of Object.entries(entry.knownGaps ?? {})) {
        expect(CASES).toContain(name);
        expect(reason.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("fills in every template for every agent, with nothing left blank", () => {
    for (const entry of agents) {
      for (const name of templates) {
        const script = expandTemplate(json(`${name}.json`), entry);
        expect(script.name).toBe(`agent-${entry.id}-${name}`);
        expect(JSON.stringify(script)).not.toContain("{{agent.");
        expect(JSON.stringify(script)).not.toContain('"use"');
        expect(script.steps.at(-1)).toEqual({ do: "quit" });
      }
    }
  });

  it("leaves seconds, not a fraction of one, to queue a message while the turn runs", () => {
    const { steps } = json("queue.json") as { steps: Array<Record<string, unknown>> };
    const sent = steps.filter((step) => step.do === "type" && /\[\[fake:long/.test(String(step.text)));
    expect(sent).toHaveLength(2);
    for (const step of sent) {
      expect(Number(/secs=(\d+)/.exec(String(step.text))?.[1])).toBeGreaterThanOrEqual(4);
    }
    // The long stream prints four steps a second: wait for one in its first second.
    const waits = steps.filter((step) => /^Streaming step \d+\.$/.test(String(step.text)));
    expect(waits).toHaveLength(2);
    for (const step of waits) {
      expect(Number(/\d+/.exec(String(step.text))?.[0])).toBeLessThanOrEqual(4);
    }
  });

  it("times the queued message leaving the queue, apart from the agent's own answer", () => {
    const { steps } = json("queue.json") as { steps: Array<Record<string, unknown>> };
    const measures = steps.filter((step) => step.do === "measure");
    expect(measures.map((step) => step.name)).toEqual([
      "queued-leave-1",
      "queued-answer-1",
      "queued-leave-2",
      "queued-answer-2",
    ]);
    for (const step of measures.filter((entry) => String(entry.name).startsWith("queued-leave"))) {
      expect(step).toMatchObject({ in: "[data-message-queue]", gone: true });
    }
  });

  it("measures how long Stop takes, in the stop and hung cases", () => {
    for (const entry of agents) {
      for (const name of ["stop", "hung"]) {
        const script = expandTemplate(json(`${name}.json`), entry);
        expect(script.steps.some((step: { do: string }) => step.do === "measure")).toBe(true);
      }
    }
  });
});
