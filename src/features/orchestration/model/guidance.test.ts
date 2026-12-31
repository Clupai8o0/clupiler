import { describe, expect, it } from "vitest";
import { GuidanceRefused } from "../../sessions/runtime/runtimeTypes";
import { describe as group, vi } from "vitest";
import { guidanceError, guidanceMessage, requestRefused, settleRequest } from "./guidance";

describe("guidanceMessage", () => {
  it("wraps the Operator's text as guidance for the running turn", () => {
    const message = guidanceMessage("use the other table");
    expect(message).toMatchObject({
      text: "use the other table",
      attachments: [],
      guidance: true,
    });
    expect(message.id).toBeTruthy();
    expect(guidanceMessage("x").id).not.toBe(message.id);
  });
});

describe("guidanceError", () => {
  const say = (error: unknown) => guidanceError(error, "Cursor").message;

  it("tells the lead what to do when no turn runs", () => {
    expect(say(new GuidanceRefused("not-busy"))).toBe(
      "This agent is not running a turn; send it a fresh one with message.",
    );
  });

  it("asks the lead to try again while the turn is still starting", () => {
    expect(say(new GuidanceRefused("starting"))).toBe(
      "This agent's turn is still starting; send the guidance again in a moment.",
    );
  });

  it("names the agent that cannot take guidance mid-turn", () => {
    expect(say(new GuidanceRefused("unsupported"))).toBe(
      "Cursor cannot take guidance mid-turn. Wait for the turn to finish, then use message.",
    );
  });

  it("says the turn ended first when the guidance missed it", () => {
    expect(say(new GuidanceRefused("missed"))).toBe(
      "The agent's turn ended before the guidance reached it; send it a fresh turn with message.",
    );
  });

  it("says the agent is gone once its chat is closed", () => {
    expect(say(new GuidanceRefused("disposed"))).toBe(
      "This agent is no longer available",
    );
  });

  it("passes the provider's own error through unchanged", () => {
    const error = new Error("the agent said no");
    expect(guidanceError(error, "Cursor")).toBe(error);
  });

  it("makes an error of anything else", () => {
    expect(guidanceError("nope", "Cursor")).toBeInstanceOf(Error);
    expect(say("nope")).toBe("nope");
  });
});

describe("requestRefused", () => {
  it("says a request was already answered", () => {
    expect(requestRefused("already-answered")).toBe("That request was already answered.");
  });

  it("says a request of an ended turn was not sent", () => {
    expect(requestRefused("stale-request")).toContain("nothing was sent");
  });

  it("names any other reason", () => {
    expect(requestRefused("disposed")).toBe("The agent did not take the answer (disposed).");
  });
});

group("settleRequest", () => {
  it("does nothing more when the runtime took the answer", () => {
    const direct = vi.fn();
    settleRequest({ accepted: true, revision: 1 }, direct);
    expect(direct).not.toHaveBeenCalled();
  });

  it("sends a request the runtime never saw straight to the agent", () => {
    const direct = vi.fn();
    settleRequest({ accepted: false, reason: "unknown-request", revision: 1 }, direct);
    expect(direct).toHaveBeenCalledTimes(1);
  });

  it("is an error for the lead on any other refusal, and sends nothing", () => {
    const direct = vi.fn();
    expect(() =>
      settleRequest({ accepted: false, reason: "stale-request", revision: 1 }, direct),
    ).toThrow("nothing was sent");
    expect(() =>
      settleRequest({ accepted: false, reason: "already-answered", revision: 1 }, direct),
    ).toThrow("That request was already answered.");
    expect(direct).not.toHaveBeenCalled();
  });
});
