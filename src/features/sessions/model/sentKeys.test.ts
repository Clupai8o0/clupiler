import { describe, expect, it } from "vitest";
import { hideSentKeys, rememberSentKeys } from "./sentKeys";

const key = "sk-" + "Ab9d".repeat(8);
const marker = "[key hidden ····Ab9d]";

describe("keys in messages that were sent on purpose", () => {
  it("hides a key the normal scan finds, with nothing remembered", () => {
    expect(hideSentKeys("use " + key + " now")).toBe("use " + marker + " now");
    expect(hideSentKeys("fix task-123-UpdatePaymentFlow")).toBe("fix task-123-UpdatePaymentFlow");
  });

  it("uses the hidden form kept at Send for a key the scan cannot find", () => {
    expect(hideSentKeys("Bearer" + key)).toBe("Bearer" + key);
    rememberSentKeys("Bearer" + key + "\r\nnext ", "Bearer" + marker + "\nnext ");
    expect(hideSentKeys("Bearer" + key + "\nnext")).toBe("Bearer" + marker + "\nnext");
  });

  it("keeps only the newest messages", () => {
    rememberSentKeys("Token" + key, "Token" + marker);
    for (let i = 0; i < 60; i++) rememberSentKeys(`n${i}Bearer${key}`, `n${i}Bearer${marker}`);
    expect(hideSentKeys("Token" + key)).toBe("Token" + key);
    expect(hideSentKeys("n59Bearer" + key)).toBe("n59Bearer" + marker);
  });
});
