// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Attachment } from "../model/session";
import { Composer } from "./Composer";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async () => () => undefined,
  }),
}));

let container: HTMLDivElement;
let root: Root;
let submit: ReturnType<typeof vi.fn>;
/** What the composer last told its pane to keep. */
let kept: Attachment[] | undefined;
/** Answers the read of a kept picture's file; unset, the read fails. */
let readPicture: (() => Promise<string>) | undefined;

type Props = Record<string, unknown>;

const note: Attachment = {
  id: "note",
  name: "note.txt",
  kind: "file",
  mimeType: "text/plain",
  size: 12,
  path: "/tmp/note.txt",
};
const picture: Attachment = {
  id: "shot",
  name: "shot.png",
  kind: "image",
  mimeType: "image/png",
  size: 4,
  path: "/data/chat-attachments/s1/shot.png",
};

function draw(props: Props) {
  act(() => {
    root.render(
      createElement(Composer, {
        focused: false,
        harness: "codex",
        model: "",
        runtimeMode: "supervised",
        executionCwd: "/repo",
        hideTopBar: true,
        onFocus: vi.fn(),
        onCwdChange: vi.fn(),
        onModelChange: vi.fn(),
        onRuntimeModeChange: vi.fn(),
        onSubmit: submit,
        onAttachmentsChange: (files: Attachment[]) => {
          kept = files;
        },
        ...props,
      }),
    );
  });
}

function chips() {
  return [...container.querySelectorAll('[aria-label^="Remove "]')].map((chip) =>
    chip.getAttribute("aria-label")!.replace("Remove ", ""),
  );
}

async function settleUntil(check: () => boolean, what: string) {
  for (let waited = 0; waited < 2000; waited += 10) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    if (check()) return;
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

async function send() {
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('button[aria-label="Send"]')!
      .click(),
  );
}

function paste() {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { getData: () => "", files: [], items: [] },
  });
  act(() => {
    container.querySelector("textarea")!.dispatchEvent(event);
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  submit = vi.fn();
  kept = undefined;
  readPicture = undefined;
  invoke.mockReset();
  invoke.mockImplementation(
    async (command: string, args?: { paths?: string[] }) => {
      if (command === "read_file_base64") {
        if (!readPicture) throw new Error("No such file");
        return readPicture();
      }
      if (command === "clipboard_file_paths") return ["/tmp/pasted.txt"];
      if (command === "inspect_paths")
        return (args?.paths ?? []).map((path) => ({
          path,
          name: path.split("/").pop() ?? path,
          size: 4096,
          isDir: false,
        }));
      return [];
    },
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("brings back the files kept with a draft, pictures read from their file", async () => {
  readPicture = async () => "QUJDRA==";
  draw({ initialDraft: "look", initialAttachments: [note, picture] });
  await settleUntil(() => chips().length === 2, "the kept files");
  await send();
  expect(submit).toHaveBeenCalledTimes(1);
  const [text, files] = submit.mock.calls[0] as [string, Attachment[]];
  expect(text).toBe("look");
  expect(files.map((file) => file.id)).toEqual(["note", "shot"]);
  expect(files[1].data).toBe("QUJDRA==");
});

it("has nothing kept when the message is handed over, so a composer opened by the send starts empty", async () => {
  let keptAtSubmit: Attachment[] | undefined;
  submit = vi.fn(() => {
    keptAtSubmit = kept;
  });
  draw({ initialDraft: "look", initialAttachments: [note] });
  await settleUntil(() => chips().length === 1, "the kept file");
  expect(kept?.map((file) => file.id)).toEqual(["note"]);
  await send();
  expect(submit).toHaveBeenCalledTimes(1);
  expect(keptAtSubmit).toEqual([]);
  expect(kept).toEqual([]);
  expect(chips()).toEqual([]);
});

it("keeps the files when the message is refused", async () => {
  submit = vi.fn(() => false);
  draw({ initialDraft: "look", initialAttachments: [note] });
  await settleUntil(() => chips().length === 1, "the kept file");
  await send();
  expect(submit).toHaveBeenCalledTimes(1);
  expect(kept?.map((file) => file.id)).toEqual(["note"]);
  expect(chips()).toEqual(["note.txt"]);
});

it("keeps a file attached while the kept ones were still loading", async () => {
  let answer: ((data: string) => void) | undefined;
  readPicture = () =>
    new Promise<string>((resolve) => {
      answer = resolve;
    });
  draw({ initialAttachments: [picture] });
  await settleUntil(() => answer !== undefined, "the picture read to start");
  paste();
  await settleUntil(() => chips().length === 1, "the pasted file");
  await act(async () => answer!("QUJDRA=="));
  await settleUntil(() => chips().length === 2, "both files");
  expect(kept?.map((file) => file.name)).toEqual(["shot.png", "pasted.txt"]);
});

it("keeps the kept files saved when one is attached before they are back", async () => {
  readPicture = () => new Promise<string>(() => undefined);
  draw({ initialAttachments: [picture] });
  await settle();
  paste();
  await settleUntil(() => chips().length === 1, "the pasted file");
  // The picture is not on screen yet. Closing now must not lose it.
  expect(kept?.map((file) => file.name)).toEqual(["shot.png", "pasted.txt"]);
});

it("gives no kept files back to an agent that takes none", async () => {
  readPicture = async () => "QUJDRA==";
  draw({ harness: "fx", initialAttachments: [picture] });
  await settleUntil(() => kept !== undefined, "the kept files to be read");
  expect(chips()).toEqual([]);
  expect(kept).toEqual([]);
});

it("does not send until the kept files are back", async () => {
  let answer: ((data: string) => void) | undefined;
  readPicture = () =>
    new Promise<string>((resolve) => {
      answer = resolve;
    });
  draw({ initialDraft: "look", initialAttachments: [picture] });
  await settleUntil(() => answer !== undefined, "the picture read to start");
  await send();
  expect(submit).not.toHaveBeenCalled();
  await act(async () => answer!("QUJDRA=="));
  await settleUntil(() => submit.mock.calls.length === 1, "the send");
  const [, files] = submit.mock.calls[0] as [string, Attachment[]];
  expect(files.map((file) => file.id)).toEqual(["shot"]);
});

it("does not send a swapped-in stash when a picture finishes loading", async () => {
  let answer: ((data: string) => void) | undefined;
  readPicture = () => new Promise<string>((resolve) => { answer = resolve; });
  draw({ initialDraft: "for later", initialAttachments: [picture] });
  await settleUntil(() => answer !== undefined, "the picture read to start");
  const field = container.querySelector("textarea")!;
  const swap = () => act(() => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }));
  });
  swap();
  act(() => {
    field.value = "send this";
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await send();
  swap();
  await act(async () => answer!("QUJDRA=="));
  expect(submit).not.toHaveBeenCalled();
  expect(field.value).toBe("for later");
  expect(chips()).toEqual(["shot.png"]);
  expect(container.textContent).toContain("Stashed: send this");
});

it("cancels a pending recall send when Edit takes over", async () => {
  let answer: ((data: string) => void) | undefined;
  let edit: (() => void) | undefined;
  readPicture = () => new Promise<string>((resolve) => { answer = resolve; });
  draw({
    initialAttachments: [picture],
    getPrompts: () => ["recalled"],
    editLastTurnSupported: true,
    lastTurnRecall: { text: "edited", attachments: [note] },
    onRecallLastTurnReady: (recall: () => void) => { edit = recall; },
  });
  await settleUntil(() => answer !== undefined, "the picture read to start");
  const field = container.querySelector("textarea")!;
  act(() => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
  });
  await send();
  act(() => edit?.());
  await act(async () => answer!("QUJDRA=="));
  expect(submit).not.toHaveBeenCalled();
  expect(field.value).toBe("edited");
  expect(chips()).toEqual(["note.txt"]);
});

it("takes /stash immediately even while a picture is loading", async () => {
  let answer: ((data: string) => void) | undefined;
  readPicture = () => new Promise<string>((resolve) => { answer = resolve; });
  draw({ initialDraft: "/stash private", initialAttachments: [picture] });
  await settleUntil(() => answer !== undefined, "the picture read to start");
  await send();
  const field = container.querySelector("textarea")!;
  expect(field.value).toBe("");
  act(() => {
    field.value = "still typing";
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => answer!("QUJDRA=="));
  expect(submit).not.toHaveBeenCalled();
  expect(field.value).toBe("still typing");
  expect(chips()).toEqual(["shot.png"]);
  expect(container.textContent).toContain("Stashed: private");
});

it("can send the replacement while the first send is still waiting for a file", async () => {
  let answer: ((data: string) => void) | undefined;
  readPicture = () => new Promise<string>((resolve) => { answer = resolve; });
  draw({ initialDraft: "for later", initialAttachments: [picture] });
  await settleUntil(() => answer !== undefined, "the picture read to start");
  await send();
  const field = container.querySelector("textarea")!;
  act(() => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }));
    field.value = "replacement";
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await send();
  await act(async () => answer!("QUJDRA=="));
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls[0][0]).toBe("replacement");
  expect(field.value).toBe("for later");
});

it("drops a kept picture whose file is gone", async () => {
  draw({ initialDraft: "look", initialAttachments: [picture, note] });
  await settleUntil(() => chips().length === 1, "the file that is left");
  await settle();
  expect(chips()).toEqual(["note.txt"]);
  expect(kept?.map((file) => file.id)).toEqual(["note"]);
});
