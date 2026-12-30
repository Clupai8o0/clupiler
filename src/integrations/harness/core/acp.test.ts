import { describe, expect, it, vi } from "vitest";
import { AcpClient } from "./acp";
import { writeChild } from "./child";

vi.mock("./child", () => ({ writeChild: vi.fn(async () => {}) }));

describe("AcpClient", () => {
  it("round trips text ids, including numeric strings, and keeps number ids", async () => {
    const requests: number[] = [];
    const client = new AcpClient("chat", { onRequest: (id) => { requests.push(id); } });
    for (const id of [7, "007", "choice-a", 2 ** 30 + 2, "choice-b", 2 ** 40]) {
      client.pushLine(JSON.stringify({ id, method: "session/request_permission" }));
    }
    expect(requests.slice(0, 4)).toEqual([7, 2 ** 30, 2 ** 30 + 1, 2 ** 30 + 2]);
    // The phones read these as 32-bit numbers.
    expect(requests.every((id) => Number.isInteger(id) && id < 2 ** 31)).toBe(true);
    expect(new Set(requests).size).toBe(requests.length);
    for (const id of requests.reverse()) {
      await client.respond(id, {});
    }
    expect(vi.mocked(writeChild).mock.calls.map(([, line]) => JSON.parse(line).id))
      .toEqual([2 ** 40, "choice-b", 2 ** 30 + 2, "choice-a", "007", 7]);
  });

  it("returns the original id for method errors", async () => {
    const client = new AcpClient("chat", {});
    client.pushLine(JSON.stringify({ id: "unsupported", method: "unknown" }));
    expect(writeChild).toHaveBeenCalledWith("chat", expect.stringContaining('"id":"unsupported"'));
    expect(writeChild).toHaveBeenCalledWith("chat", expect.stringContaining('"code":-32601'));
  });

  it("keeps error codes and data without changing the error message", async () => {
    const client = new AcpClient("chat", {});
    const pending = client.request("session/resume");
    const error = { code: -32002, message: "Missing session", data: { sessionId: "missing" } };
    client.pushLine(JSON.stringify({ id: 1, error }));
    await expect(pending).rejects.toMatchObject(error);
  });
});
