import { describe, expect, it } from "vitest";
import { nameBlockingChats, nameRewindBlockers } from "./rewindBlocked";

const refusal =
  "Cannot rewind: files in this folder changed while another chat was working here (b.txt). " +
  "Commit or move those changes first. [chats:s1,s2]";

const titles: Record<string, string> = { s1: "Fix login", s2: "Tidy tests" };
const titleOf = (id: string) => titles[id];

describe("nameBlockingChats", () => {
  it("names the chat blocking a merge", () => {
    expect(nameBlockingChats("Cannot merge. [chats:s1]", titleOf)).toBe(
      'Cannot merge. Working here: "Fix login".',
    );
  });

  it("keeps both chats in the supplied order", () => {
    expect(nameBlockingChats("Wait. [chats:s2,s1]", titleOf)).toBe(
      'Wait. Working here: "Tidy tests", "Fix login".',
    );
  });

  it("describes a chat with no known title", () => {
    expect(nameBlockingChats("Wait. [chats:gone]", titleOf)).toBe(
      "Wait. Working here: a chat that is no longer open.",
    );
  });

  it("leaves a reason without a marker unchanged", () => {
    const reason = "Resolve unmerged files before merging.";
    expect(nameBlockingChats(reason, titleOf)).toBe(reason);
  });
});

describe("nameRewindBlockers", () => {
  it("names the chats the checkpoint store listed, in its order", () => {
    const error = nameRewindBlockers(new Error(refusal), titleOf);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe(
      "Cannot rewind: files in this folder changed while another chat was working here (b.txt). " +
        'Commit or move those changes first. Working here: "Fix login", "Tidy tests".',
    );
  });

  it("accepts the plain string a Tauri command rejects with", () => {
    expect(nameRewindBlockers(refusal, titleOf).message).toContain(
      'Working here: "Fix login", "Tidy tests".',
    );
  });

  it("says so once when a blocking chat is no longer open", () => {
    const message = nameRewindBlockers(
      refusal.replace("s1,s2", "gone,s2,missing"),
      titleOf,
    ).message;
    expect(message).toContain(
      'Working here: "Tidy tests", a chat that is no longer open.',
    );
    expect(message).not.toContain("[chats:");
  });

  it("falls back to an untitled chat's placeholder, never an id", () => {
    const message = nameRewindBlockers(
      refusal.replace("s1,s2", "s3"),
      (id) => (id === "s3" ? "  " : undefined),
    ).message;
    expect(message).toContain('Working here: "Untitled chat".');
    expect(message).not.toContain("s3");
  });

  it("leaves every other failure as it is", () => {
    const other = new Error("Cannot rewind while this chat has an active turn.");
    expect(nameRewindBlockers(other, titleOf)).toBe(other);
    expect(nameRewindBlockers("plain failure", titleOf).message).toBe(
      "plain failure",
    );
    // A marker in the middle of a message is not the store's refusal.
    expect(
      nameRewindBlockers("odd [chats:s1] text", titleOf).message,
    ).toBe("odd [chats:s1] text");
  });
});
