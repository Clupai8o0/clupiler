import { describe, expect, it } from "vitest";
import { launch, type Provider } from "./fakeAgent.testkit";
import { buildControlRequest } from "../../src/integrations/harness/providers/claude/claudeProtocol";

type Agent = Awaited<ReturnType<typeof launch>>;

describe.each<Provider>(["claude", "codex"])("fake %s compaction", (provider) => {
  /** Ask for a manual compaction the way the app does. */
  async function compact(a: Agent) {
    if (provider === "claude") {
      await a.start("/compact");
      return;
    }
    const reply = await a.rpc("thread/compact/start", { threadId: a.threadId });
    expect(reply.error).toBeUndefined();
  }

  async function interrupt(a: Agent) {
    if (provider === "claude") {
      a.send(buildControlRequest("stop-compact", { subtype: "interrupt" }));
      return;
    }
    const started = await a.wait(() =>
      a.frames.filter((f) => f.method === "turn/started").at(-1),
    );
    await a.rpc("turn/interrupt", {
      threadId: a.threadId,
      turnId: started.params.turn.id,
    });
  }

  it("compacts at once by default and says so", async () => {
    const a = await launch(provider);
    await compact(a);
    await a.wait(() => a.ends().length === 1);
    expect(a.ends()[0].status).toBe("completed");
    if (provider === "claude") {
      expect(
        a.frames.some(
          (f) => f.type === "system" && String(f.subtype).startsWith("compact"),
        ),
      ).toBe(true);
      // A compaction is not a chat turn: nothing is echoed back.
      expect(a.text()).not.toContain("You said: /compact");
    } else {
      expect(a.frames.some((f) => f.method === "turn/started")).toBe(true);
    }
  });

  it("an earlier token makes the next compaction slow, and an interrupt ends it", async () => {
    const a = await launch(provider);
    await a.start("[[fake:compact secs=600]] arm");
    await a.wait(() => a.ends().length === 1);
    // The arming turn itself is a plain reply.
    expect(a.text()).toContain("You said: arm");
    await compact(a);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(a.ends()).toHaveLength(1);
    await interrupt(a);
    await a.wait(() => a.ends().length === 2);
    expect(a.ends()[1].status).toBe("interrupted");
    expect(a.child.exitCode).toBeNull();
  });

  it("the token arms one compaction only", async () => {
    const a = await launch(provider);
    await a.start("[[fake:compact secs=10]] arm");
    await a.wait(() => a.ends().length === 1);
    await compact(a);
    await a.wait(() => a.ends().length === 2);
    const before = Date.now();
    await compact(a);
    await a.wait(() => a.ends().length === 3);
    // secs=10 at the test speed is 500 ms; an unarmed one is far quicker.
    expect(Date.now() - before).toBeLessThan(250);
    expect(a.ends().map((end) => end.status)).toEqual([
      "completed",
      "completed",
      "completed",
    ]);
  });

  it("a deaf compaction ignores the interrupt and keeps going", async () => {
    const a = await launch(provider);
    await a.start("[[fake:compact deaf]] arm");
    await a.wait(() => a.ends().length === 1);
    await compact(a);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await interrupt(a);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(a.ends()).toHaveLength(1);
    expect(a.child.exitCode).toBeNull();
  });
});
