import { describe, expect, it } from "vitest";
import { newSession, type Session } from "./session";
import { sendRefusal } from "./sendRefusal";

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
