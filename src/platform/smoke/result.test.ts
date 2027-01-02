import { describe, expect, it } from "vitest";
import { createSmokeResult, serializeSmokeResult } from "./result";

describe("smoke result", () => {
  it("saves processMemory even when the sample name is __proto__", () => {
    const tracker = createSmokeResult("labels", 1000);
    const sample = { a: { pids: [11], appBytes: 1000, psBytes: 1024 } };
    tracker.processMemory("__proto__", sample);
    const saved = JSON.parse(serializeSmokeResult(tracker.result));
    expect(saved.processMemory["__proto__"]).toEqual(sample);
  });

  it("builds the contract shape", () => {
    const tracker = createSmokeResult("hello", 1000);
    tracker.mark("ready", 120);
    tracker.rss("idle", 42);
    tracker.addSnapshot("01-start.png");
    tracker.addStep({ i: 0, do: "waitFor", ok: true, ms: 100 });
    const json = JSON.parse(serializeSmokeResult(tracker.result));
    expect(json).toMatchObject({
      name: "hello",
      ok: true,
      launchedAtMs: 1000,
      marks: { ready: 120 },
      rss: { idle: 42 },
      timings: {},
      snapshots: ["01-start.png"],
      steps: [{ i: 0, do: "waitFor", ok: true, ms: 100 }],
    });
  });
});
