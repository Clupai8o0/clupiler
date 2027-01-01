import { describe, expect, it } from "vitest";
import { findKeys, hideGluedKeys, hideKeys } from "./pastedKeys";

const value = "Ab9d".repeat(8);
const token = ["eyJ" + value, value, value].join(".");

describe("pasted credentials", () => {
  it("keeps the whole login token and the database password in separate spans", () => {
    const text = 'token="' + token + '" redis://:p%40ss:word@host/0';
    expect(hideKeys(text)).toEqual({
      hidden: 2,
      text: 'token="[key hidden ····Ab9d]" redis://:[key hidden ····word]@host/0',
    });
  });

  it("recognises quoted names and leaves expressions, examples and ordinary IDs alone", () => {
    const text = `{"accessToken": "${value}", "id": "${value}"}\nAPI_KEY=process.env.SERVICE_API_KEY\ntoken: a_long_descriptive_variable_name`;
    expect(hideKeys(text).text).toBe(text.replace(value, "[key hidden ····Ab9d]"));
  });

  it("removes private blocks including nested matches and an incomplete final block", () => {
    const header = "-----BEGIN OPENSSH " + "PRIVATE KEY-----";
    const block = header + "\r\nsk-" + value + "\r\n" + header.replace("BEGIN", "END");
    expect(hideKeys(block + "\n" + header + "\n" + value)).toEqual({
      hidden: 2,
      text: "[key hidden]\n[key hidden]",
    });
  });

  it("handles long runs of possible starts without a closing delimiter", () => {
    expect(findKeys("eyJ-".repeat(32000))).toEqual([]);
    expect(findKeys(("-----BEGIN " + "PRIVATE KEY-----\n").repeat(3000))).toHaveLength(1);
    const start = performance.now();
    expect(findKeys("-----BEGIN A ".repeat(5000))).toEqual([]);
    expect(performance.now() - start).toBeLessThan(100);
  });

  it("hides secret keys and short JWT payloads without masking code that calls a function", () => {
    const expression = "password = getPasswordForUser12345()";
    const jwt = ["eyJ" + value, "e30", value].join(".");
    const text = expression + "\nsecret_key=" + value + "\nBearer " + jwt;
    expect(hideKeys(text).text).toBe(
      expression + "\nsecret_key=[key hidden ····Ab9d]\nBearer [key hidden ····Ab9d]",
    );
  });

  it("removes a complete PGP private block", () => {
    const header = "-----BEGIN PGP " + "PRIVATE KEY BLOCK-----";
    expect(hideKeys([header, value, header.replace("BEGIN", "END")].join("\n")).text)
      .toBe("[key hidden]");
  });
});

describe("keys glued to the word before them", () => {
  const glued = "sk-" + "Ab9d".repeat(8);

  it("are hidden by the wider scan used for text that is saved", () => {
    expect(hideKeys("Bearer" + glued).hidden).toBe(0);
    expect(hideGluedKeys("Bearer" + glued)).toBe("Bearer[key hidden ····Ab9d]");
    expect(hideGluedKeys("use " + glued + " now")).toBe("use [key hidden ····Ab9d] now");
  });

  it("leaves ordinary hyphenated words alone", () => {
    for (const text of ["fix task-123-fix-the-login-bug", "risk-assessment-framework-v2", "desk-lamp-and-bookshelf-notes"]) {
      expect(hideGluedKeys(text)).toBe(text);
    }
  });
});
