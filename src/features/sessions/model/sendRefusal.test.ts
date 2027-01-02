import { afterEach, describe, expect, it, vi } from "vitest";
import { refreshHarnessCatalogs } from "../../../integrations/harness/core/registry";
import { rememberLegacyProvider, runpodMarks } from "../../runpod/model/runpodEntries";
import { clearHarnessModels, dropHarnessModels, nativeModelId, resetHarnessModelOverlays, resolveModel, setHarnessModels } from "./models";
import { newSession, type Session } from "./session";
import { sendRefusal } from "./sendRefusal";

vi.mock("../../../integrations/harness/core/registry", async (original) => ({
  ...(await original<typeof import("../../../integrations/harness/core/registry")>()),
  refreshHarnessCatalogs: vi.fn(async () => {}),
}));

function chat(extra: Partial<Session> = {}): Session
{
  return { ...newSession("codex", "/work/project"), ...extra };
}

const base = { intent: "default" as const, orchestrating: false, operatorOn: true };

describe("sendRefusal", () => {
  it("lets a plain message through", () => {
    expect(sendRefusal({ ...base, session: chat(), text: "hello" })).toBeUndefined();
  });

  it("refuses with the login's own reason first", () => {
    expect(
      sendRefusal({ ...base, session: chat(), text: "/operator go", accountError: "Wrong login here" }),
    ).toEqual({ type: "session.error", message: "Wrong login here" });
  });

  describe("when an OpenCode chat's model has gone", () => {
    const listed = [{ id: "opencode:paid/first", harness: "opencode" as const, name: "First" }];
    const gone = () => chat({ harness: "opencode", model: "opencode:clupiler-runpod/Qwen" });
    afterEach(() => {
      resetHarnessModelOverlays();
      vi.unstubAllGlobals();
      vi.clearAllMocks();
    });
    const storage = () => {
      const kept = new Map<string, string>();
      vi.stubGlobal("localStorage", {
        getItem: (key: string) => kept.get(key) ?? null,
        setItem: (key: string, value: string) => void kept.set(key, value),
        removeItem: (key: string) => void kept.delete(key),
      });
    };

    it("asks for another one, and looks again in case it is back", () => {
      storage();
      setHarnessModels("opencode", listed);
      expect(sendRefusal({ ...base, session: gone(), text: "hello" })).toEqual({
        type: "session.error",
        message: "Qwen is no longer in OpenCode's list of models. Pick another model, then send again.",
      });
      expect(refreshHarnessCatalogs).toHaveBeenCalledWith(["opencode"], { force: true });
      setHarnessModels("opencode", [...listed, { ...listed[0], id: "opencode:clupiler-runpod/Qwen" }]);
      expect(sendRefusal({ ...base, session: gone(), text: "hello" })).toBeUndefined();
    });

    it("keeps other rented chats usable, and the same saved id works when rented again", () => {
      storage();
      const provider = "clupiler-runpod-lab-qwen-a123";
      const writer = "clupiler-runpod-lab-writer-b234";
      const qwen = { ...listed[0], id: `opencode:${provider}/Qwen`, nativeId: `${provider}/Qwen` };
      const other = { ...listed[0], id: `opencode:${writer}/Writer`, nativeId: `${writer}/Writer` };
      const refusal = (model: string) => sendRefusal({ ...base, session: chat({ harness: "opencode", model }), text: "hi" });
      runpodMarks.set(provider, "run1");
      runpodMarks.set(writer, "run2");
      const old = { id: "old", readyAt: 10, quote: { setup: { model: "lab/Qwen" } }, legacyModelKey: true };
      const run = { ...old, id: "run1", legacyModelKey: false };
      const different = { ...run, id: "run2", quote: { setup: { model: "other/Qwen" } } };
      const namesake = { ...other, id: `opencode:${writer}/Qwen`, nativeId: `${writer}/Qwen` };
      setHarnessModels("opencode", [namesake]);
      const previous = { ...old, legacyModelKey: false };
      const last = { ...different, id: "last", legacyModelKey: true };
      // A later attempt with the same served name failed before it was available.
      rememberLegacyProvider(writer, different, [{ ...last, readyAt: null }, previous]);
      expect(refusal(gone().model)).toMatchObject({ type: "session.error" });
      // Both owners served that name before migration. There is no safe guess.
      rememberLegacyProvider(writer, different, [last, previous]);
      expect(refusal(gone().model)).toMatchObject({ type: "session.error" });
      rememberLegacyProvider(writer, different, [old]);
      expect(refusal(gone().model)).toMatchObject({ type: "session.error" });
      // Twenty past runs: the one this chat used may have been dropped.
      const failed = { ...old, readyAt: null, legacyModelKey: false };
      rememberLegacyProvider(provider, run, [...Array(19).fill(failed), old]);
      expect(refusal(gone().model)).toMatchObject({ type: "session.error" });
      rememberLegacyProvider(provider, run, [old]);
      setHarnessModels("opencode", [qwen, other]);
      expect(resolveModel("opencode", gone().model).id).toBe(qwen.id);
      expect(nativeModelId(gone().model)).toBe(qwen.nativeId);
      expect(refusal(gone().model)).toBeUndefined();
      dropHarnessModels("opencode", (entry) => entry.id === qwen.id);
      runpodMarks.set(provider, null);
      setHarnessModels("opencode", [namesake, other]);
      expect(refusal(qwen.id)).toMatchObject({ type: "session.error" });
      expect(refusal(gone().model)).toMatchObject({ type: "session.error" });
      expect(refusal(other.id)).toBeUndefined();
      expect(resolveModel("opencode", qwen.id).id).toBe(qwen.id);
      runpodMarks.set(provider, "run3");
      setHarnessModels("opencode", [qwen, other]);
      expect(refusal(qwen.id)).toBeUndefined();
      expect(refusal(gone().model)).toBeUndefined();
      expect(refusal(other.id)).toBeUndefined();
    });

    it("knows the list is complete when it can't be saved", () => {
      vi.stubGlobal("localStorage", {
        getItem: () => null,
        setItem: () => { throw new Error("full"); },
        removeItem: () => {},
      });
      setHarnessModels("opencode", listed);
      expect(sendRefusal({ ...base, session: gone(), text: "hello" })).toMatchObject({ type: "session.error" });
    });

    it("also asks when the last model is gone", () => {
      storage();
      clearHarnessModels("opencode");
      expect(sendRefusal({ ...base, session: gone(), text: "hello" })).toMatchObject({ type: "session.error" });
    });

    it("asks for a first one when none was picked", () => {
      storage();
      const session = chat({ harness: "opencode", model: "" });
      const message = "Pick a model for OpenCode first, then send again.";
      expect(sendRefusal({ ...base, session, text: "hello" })).toEqual({ type: "session.error", message });
      setHarnessModels("opencode", listed);
      expect(sendRefusal({ ...base, session, text: "hello" })).toEqual({ type: "session.error", message });
      expect(sendRefusal({ ...base, session: chat({ model: "" }), text: "hello" })).toBeUndefined();
    });

    it("sends while the list isn't known yet", () => {
      storage();
      expect(sendRefusal({ ...base, session: gone(), text: "hello" })).toBeUndefined();
    });
  });

  it("lets /operator through from a regular turn", () => {
    expect(sendRefusal({ ...base, session: chat(), text: "/operator list chats" })).toBeUndefined();
  });

  it("refuses /operator inside an orchestration run or a plan", () => {
    const outside = "Use /operator from a regular session turn, outside an orchestration run.";
    expect(
      sendRefusal({ ...base, session: chat(), text: "/operator x", orchestrating: true }),
    ).toEqual({ type: "status", text: outside });
    expect(
      sendRefusal({ ...base, session: chat(), text: "/operator x", intent: "plan" }),
    ).toEqual({ type: "status", text: outside });
    expect(
      sendRefusal({ ...base, session: chat({ orchestrationLeadId: "lead" }), text: "/operator x" }),
    ).toEqual({ type: "status", text: outside });
  });

  it("refuses /operator when the project has it off, naming the project", () => {
    const refused = sendRefusal({ ...base, session: chat(), text: "/operator x", operatorOn: false });
    expect(refused?.type).toBe("status");
    expect(refused && "text" in refused ? refused.text : "").toContain("Operator is off in project.");
  });

  it("does not read a build of an approved plan as a command", () => {
    expect(
      sendRefusal({ ...base, session: chat(), text: "/operator x", intent: "build", operatorOn: false }),
    ).toBeUndefined();
  });
});
