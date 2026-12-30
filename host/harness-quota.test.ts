import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { engineQuotaUntil, engineModelUsage } from "./orchestration";
import { parseRoutingSettings } from "../src/features/orchestration/model/routingPolicy";
import { windowRouting } from "../src/features/providers/model/routingMeters";
import { accountStartError, autoAccountPick, clientSeatCwd, setClientSeatConfig } from "../src/features/providers/model/autoAccount";
import { buildQuotaSnapshot, resetQuotaSnapshotSync } from "../src/features/providers/model/harnessQuotaWriter";
import { clearCursorUsageCache, loadCursorUsage } from "../src/features/providers/model/cursorUsage";

describe("slot 11c: engine quota skips", () => {
  it("keeps an allowed inherited seat without a current reading but never promotes a legacy row", () => {
    const dir = mkdtempSync(join(tmpdir(), "monocode-seat-"));
    const policy = join(dir, "operator-policy.json");
    const config = '{"folder":"sample"}';
    const now = Date.now();
    try {
      setClientSeatConfig(config);
      const cwd = clientSeatCwd()!;
      writeFileSync(join(dir, "client-seat.json"), config);
      writeFileSync(join(dir, "accounts.json"), JSON.stringify([
        { provider: "codex", id: "seat", label: "codex-3", home: dir },
      ]));
      const inherited = { codex: "seat" };
      const usage = () => engineModelUsage(policy, cwd, undefined, dir, { inherited });
      expect(usage().accountFor("codex", "seat")).toBe("seat");
      const reading = { updatedAt: now, usedPercent: 40, headroom: 60, windowMinutes: 10_080, resetsAt: null };
      const main = { ...reading, id: "default" };
      const seat = { ...reading, id: "seat", label: "codex-3", blocked: true };
      for (const fields of [
        { savedAt: now - 2 * 3_600_000, clientSeatUntil: {} },
        { meters: { codex: [main, seat] } },
        { clientSeatUntil: {}, meters: { codex: [main] } },
      ]) {
        writeFileSync(join(dir, "harness-quota.json"), JSON.stringify({
          v: 1, savedAt: now, auto: { codex: true }, ...fields,
        }));
        const engine = usage();
        expect(engine.accountFor("codex", "seat")).toBe("seat");
        expect(engine.accountFor("codex", "default")).toBe("default");
      }
    } finally {
      setClientSeatConfig(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses a renamed host login even when an expired snapshot still calls it a seat", () => {
    const dir = mkdtempSync(join(tmpdir(), "monocode-seat-"));
    const savedAt = Date.now() - 2 * 3_600_000;
    try {
      writeFileSync(join(dir, "accounts.json"), JSON.stringify([
        { provider: "codex", id: "profile", label: "Work", home: dir },
      ]));
      writeFileSync(join(dir, "harness-quota.json"), JSON.stringify({
        v: 1, savedAt, meters: { codex: [{
          id: "profile", label: "codex-3", updatedAt: savedAt, blocked: true,
          usedPercent: null, headroom: null, windowMinutes: null, resetsAt: null,
        }] },
      }));
      const engine = engineModelUsage(join(dir, "operator-policy.json"), "/other", undefined, dir);
      expect(engine.accountFor("codex", "profile")).toBe("profile");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("agrees with the window on the client seat and requires a new table for Auto promotion", () => {
    const dir = mkdtempSync(join(tmpdir(), "monocode-seat-"));
    const policy = join(dir, "operator-policy.json");
    const file = join(dir, "harness-quota.json");
    const config = join(dir, "client-seat.json");
    const cwd = "/Users/test/Documents/projects/upwork/Ac.me+-app";
    const text = '{"folder":"ac.me+"}';
    const storage: Record<string, string> = {
      "monocode.providerAccounts.v1": JSON.stringify({ codex: [{ id: "client", label: "codex-3" }] }),
      "monocode.smoke.accounts": JSON.stringify({
        "codex:default": { headroom: 0 },
        "codex:client": { usedPercent: 20, windowMinutes: 10_080, resetsAt: "+2h" },
      }),
    };
    vi.stubGlobal("localStorage", { getItem: (key: string) => storage[key] ?? null });
    try {
      setClientSeatConfig(text);
      const snapshot = buildQuotaSnapshot();
      writeFileSync(file, JSON.stringify(snapshot));
      for (const raw of [null, "{", '{"folder":"../bad"}', text]) {
        if (raw) writeFileSync(config, raw);
        setClientSeatConfig(raw);
        for (const project of [cwd, cwd.replace("Ac.me+", "Ac.me+other")]) {
          const allowed = raw === text && project === cwd;
          const live = windowRouting(project);
          const engine = engineModelUsage(policy, project);
          const pick = autoAccountPick("codex", "worker", [], project)?.id;
          expect(pick).toBe(allowed ? "client" : "default");
          expect(!accountStartError("codex", "client", project)).toBe(allowed);
          expect(engine.accountFor("codex", "default")).toBe(pick);
          expect(engine.accountFor("codex", "client")).toBe(pick);
          expect(engine.quotaUntil?.("codex")).toBe(live.quotaUntil("codex"));
          expect(engine.routing.stateOf("codex").burn).toBe(allowed);
        }
      }
      storage["monocode.providerAccounts.v1"] = JSON.stringify({ codex: [
        { id: "client", label: "codex-3" }, { id: "work", label: "Work" },
      ] });
      storage["monocode.smoke.accounts"] = JSON.stringify({
        "codex:default": { headroom: 60 }, "codex:work": { headroom: 80 }, "codex:client": { headroom: 99 },
      });
      writeFileSync(file, JSON.stringify(buildQuotaSnapshot()));
      expect(autoAccountPick("codex", "worker", [], "/other")?.id).toBe("work");
      expect(engineModelUsage(policy, "/other").accountFor("codex", "client")).toBe("work");
      writeFileSync(file, JSON.stringify(snapshot));
      writeFileSync(config, Buffer.concat([Buffer.from('{"folder":"'), Buffer.from([0xff]), Buffer.from('"}')]));
      expect(engineModelUsage(policy, cwd.replace("Ac.me+", "\uFFFD")).accountFor("codex", "default")).toBe("default");
      writeFileSync(config, text);
      delete snapshot.clientSeatUntil;
      writeFileSync(file, JSON.stringify(snapshot));
      expect(engineModelUsage(policy, cwd).accountFor("codex", "default")).toBe("default");
      // A host may know a meter-only login by its label even if an old window did not.
      writeFileSync(join(dir, "accounts.json"), JSON.stringify([
        { provider: "codex", id: "client", label: "codex-3", home: dir },
      ]));
      const row = snapshot.meters!.codex!.find((m) => m.id === "client")!;
      delete row.clientSeatOnly;
      delete row.blocked;
      row.label = "Work";
      writeFileSync(file, JSON.stringify(snapshot));
      const other = engineModelUsage(policy, "/other", undefined, dir);
      expect(other.accountFor("codex", "default")).toBe("default");
      expect(other.accountFor("codex", "client")).toBe("default");
      snapshot.auto = { codex: false };
      writeFileSync(file, JSON.stringify(snapshot));
      expect(() => engineModelUsage(policy, "/other", undefined, dir).accountFor("codex", "client"))
        .toThrow("treated as a client seat");
    } finally {
      vi.unstubAllGlobals();
      resetQuotaSnapshotSync();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never treats a partial weekly window as an exhausted session's reset", () => {
    const dir = mkdtempSync(join(tmpdir(), "monocode-routing-"));
    try {
      const now = Date.now();
      const old = now - 2 * 3_600_000;
      writeFileSync(join(dir, "harness-quota.json"), JSON.stringify({
        v: 1, savedAt: now, until: { claude: null }, untilAt: { claude: old },
        meters: { claude: [{ id: "default", headroom: 0, usedPercent: 40, updatedAt: old,
          resetsAt: now + 3_600_000, windowMinutes: 10_080 }] },
      }));
      expect(engineModelUsage(join(dir, "operator-policy.json")).quotaUntil?.("claude")).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows only Auto to move a healthy review or worker login for burn", () => {
    const dir = mkdtempSync(join(tmpdir(), "monocode-routing-"));
    const now = Date.now();
    const work = { id: "work", headroom: 60, usedPercent: 40, updatedAt: now,
      resetsAt: now + 3_600_000, windowMinutes: 10_080 };
    const main = { ...work, id: "default", resetsAt: null };
    try {
      for (const auto of [undefined, false, true]) {
        const usage = (changes = {}) => {
          writeFileSync(join(dir, "harness-quota.json"), JSON.stringify({
            v: 1, savedAt: now, auto: { claude: auto }, meters: { claude: [{ ...main, ...changes }, work] },
          }));
          return engineModelUsage(join(dir, "operator-policy.json"));
        };
        const healthy = usage();
        expect(healthy.accountFor("claude")).toBe(auto ? "work" : undefined);
        expect(healthy.accountFor("claude", "default")).toBe(auto ? "work" : "default");
        expect(healthy.routing.stateOf("claude").burn).toBe(!!auto);
        // Off a login that is out: only Auto may do that too. Off, the run stays where it was put.
        expect(usage({ blocked: true }).accountFor("claude", "default")).toBe(auto ? "work" : "default");
        expect(usage({ headroom: 0 }).accountFor("claude", "default")).toBe(auto ? "work" : "default");
        expect(usage({ headroom: 0, updatedAt: now - 2 * 3_600_000 }).accountFor("claude"))
          .toBe(auto ? "work" : undefined);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("agrees with the window on stale Cursor exhaustion through reset", async () => {
    const dir = mkdtempSync(join(tmpdir(), "monocode-routing-"));
    const now = Date.now();
    const reset = now + 3 * 3_600_000;
    vi.useFakeTimers();
    vi.setSystemTime(now);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => key === "monocode.smoke.cursorUsage"
        ? JSON.stringify({ planUsage: { autoPercentUsed: 100 }, billingCycleEnd: reset }) : null,
    });
    try {
      await loadCursorUsage();
      vi.setSystemTime(now + 2 * 3_600_000);
      writeFileSync(join(dir, "harness-quota.json"), JSON.stringify(buildQuotaSnapshot()));
      for (const at of [Date.now(), reset]) {
        vi.setSystemTime(at);
        const live = windowRouting("/p");
        const engine = engineModelUsage(join(dir, "operator-policy.json"), "/p");
        expect(engine.routing.stateOf("cursor")).toEqual(live.stateOf("cursor"));
        expect(engine.quotaUntil?.("cursor")).toBe(at < reset ? reset : undefined);
        expect(live.quotaUntil("cursor")).toBe(engine.quotaUntil?.("cursor"));
      }
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      clearCursorUsageCache();
      resetQuotaSnapshotSync();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps Cursor in reserve from a snapshot the window stopped writing, until the reset", () => {
    const dir = mkdtempSync(join(tmpdir(), "monocode-routing-"));
    try {
      const now = Date.now();
      const hour = 3_600_000;
      const write = (usedPercent: number, resetsAt: number) => writeFileSync(join(dir, "harness-quota.json"), JSON.stringify({
        v: 1, savedAt: now - 3 * hour, until: { claude: now + hour },
        meters: {
          cursor: [{ id: "cursor", usedPercent, headroom: 100 - usedPercent, updatedAt: now - 4 * hour,
            resetsAt, windowMinutes: 43_200 }],
          claude: [{ id: "default", usedPercent: 40, headroom: 60, updatedAt: now - 4 * hour,
            resetsAt: now + 5 * hour, windowMinutes: 10_080 }],
        },
      }));
      const policy = join(dir, "operator-policy.json");
      write(80, now + 240 * hour);
      const held = parseRoutingSettings({ reserve: { cursor: { keep: 50 } } });
      const usage = engineModelUsage(policy, undefined, held);
      expect(usage.routing.stateOf("cursor")).toMatchObject({ reserve: true, unknown: false, left: 20 });
      // Everything else in an old snapshot still says nothing.
      expect(usage.routing.stateOf("claude")).toMatchObject({ unknown: true, burn: false });
      expect(usage.quotaUntil?.("claude")).toBeUndefined();
      write(30, now + 240 * hour);
      expect(engineModelUsage(policy, undefined, held).routing.stateOf("cursor")).toMatchObject({ reserve: false, unknown: true });
      write(80, now - 1);
      expect(engineModelUsage(policy, undefined, held).routing.stateOf("cursor")).toMatchObject({ reserve: false, unknown: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("takes the reserve from the saved rules, never from a snapshot", () => {
    const dir = mkdtempSync(join(tmpdir(), "monocode-routing-"));
    try {
      const now = Date.now();
      writeFileSync(join(dir, "harness-quota.json"), JSON.stringify({
        v: 1, savedAt: now, routing: { reserve: {} },
        meters: { cursor: [{ id: "cursor", usedPercent: 60, headroom: 40, updatedAt: now,
          resetsAt: now + 3_600_000, windowMinutes: 43_200 }] },
      }));
      const policy = join(dir, "operator-policy.json");
      const held = parseRoutingSettings({ reserve: { cursor: { keep: 50 } } });
      expect(engineModelUsage(policy, "/p", held).routing.stateOf("cursor").reserve).toBe(true);
      // Nothing is held back until a person asks for it.
      expect(engineModelUsage(policy, "/p").routing.stateOf("cursor").reserve).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads routing and meters together with the quota table", () => {
    const dir = mkdtempSync(join(tmpdir(), "monocode-routing-"));
    try {
      const now = Date.now();
      writeFileSync(join(dir, "harness-quota.json"), JSON.stringify({
        v: 1, savedAt: now, routing: { reserve: { cursor: { keep: 70 } } },
        meters: { cursor: [{ id: "cursor", usedPercent: 35, headroom: 65, updatedAt: now,
          resetsAt: now + 3_600_000, windowMinutes: 43_200 }] },
      }));
      const usage = engineModelUsage(join(dir, "operator-policy.json"), "/p",
        parseRoutingSettings({ reserve: { cursor: { keep: 70 } } }));
      expect(usage.routing.stateOf("cursor")).toMatchObject({ reserve: true, burn: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the window's snapshot beside the Operator policy", () => {
    const dir = mkdtempSync(join(tmpdir(), "monocode-quota-"));
    try {
      const policy = join(dir, "operator-policy.json");
      expect(engineQuotaUntil(policy)).toBeUndefined();
      const until = Date.now() + 60_000;
      writeFileSync(join(dir, "harness-quota.json"), JSON.stringify({
        v: 1, savedAt: Date.now(), until: { codex: until },
        pools: { antigravity: [{ group: "Claude and GPT", usedPercent: 100, resetsAt: until }, { group: "Gemini", usedPercent: 20, resetsAt: null }] },
      }));
      const quota = engineQuotaUntil(policy)!;
      expect(quota("codex")).toBe(until);
      expect(quota("claude")).toBeUndefined();
      expect(quota("antigravity", "antigravity:claude-opus-5-5-high")).toBe(until);
      expect(quota("antigravity", "antigravity:gemini-4-neon-high")).toBeUndefined();
      expect(engineQuotaUntil(undefined)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
