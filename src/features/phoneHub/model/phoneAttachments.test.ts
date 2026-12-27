import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { prepareAttachments } from "../../sessions/model/attachments";
import { phoneAttachments } from "./phoneAttachments";
import { phoneCommand } from "./phoneHub";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const file = { id: "photo", size: 4, name: "shot.png", mimeType: "image/png", kind: "image" as const };
const send = { type: "send" as const, sessionId: "chat", commandId: "c", text: "", attachments: [file] };

beforeEach(() => {
  vi.mocked(invoke).mockReset().mockImplementation(async name => {
    if (name === "write_attachment") return "/pasted";
    if (name === "inspect_paths") return [{ size: file.size, isDir: false }];
    if (name === "read_file_base64") return "YWJjZA==";
    throw new Error(name);
  });
});

it("requires the whole message, permits a photo alone and takes a path exclusively from the local engine", async () => {
  const withPath = { ...send, attachments: [{ ...file, path: "/phone", data: "ignored" }] };
  expect(phoneCommand(send)).toBeUndefined();
  expect(phoneCommand({ ...send, attachments: [], text: "  " })).toBeUndefined();
  const files = await phoneAttachments(withPath, true, async () => ({ path: "/engine", size: file.size }));
  expect(phoneCommand(send, files)).toMatchObject({
    type: "send", message: { text: "", id: "phone-c", attachments: [{ ...file, path: "/engine" }] },
  });
  expect(invoke).not.toHaveBeenCalledWith("write_attachment", expect.anything());
});

it("saves checked remote chunks to the Mac paste directory, ignoring foreign paths", async () => {
  const request = vi.fn().mockResolvedValueOnce({ size: 4, offset: 3, data: "YWJj", path: "/remote" })
    .mockResolvedValueOnce({ size: 4, offset: 4, data: "ZA==" });
  const files = await phoneAttachments(send, false, request);
  expect(request.mock.calls).toEqual([["photo", 0], ["photo", 3]]);
  expect(invoke).toHaveBeenCalledWith("write_attachment", { name: "shot.png", data: "YWJjZA==" });
  expect(files).toEqual([{ ...file, path: "/pasted" }]);
  expect(invoke).not.toHaveBeenCalledWith("read_file_base64", expect.anything());
  expect(await prepareAttachments(files)).toEqual([{ ...file, path: "/pasted", data: "YWJjZA==" }]);
});

it.each([
  { path: "/remote", size: 4 }, { size: 4, offset: 0, data: "" },
  { size: 3, offset: 3, data: "YWJj" }, { size: 4, offset: 4, data: "YWJj" },
])("rejects missing or mismatched bytes before writing %j", async part => {
  await expect(phoneAttachments(send, false, async () => part)).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalled();
});

it("rejects a truncated local copy instead of sending a partial message", async () => {
  vi.mocked(invoke).mockResolvedValueOnce([{ size: 2 }]);
  await expect(phoneAttachments(send, true, async () => ({ size: 4, path: "/engine" }))).rejects.toThrow("incomplete");
});
