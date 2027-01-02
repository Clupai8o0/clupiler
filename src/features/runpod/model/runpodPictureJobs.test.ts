// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import type { RunpodPictureAnswer } from "./runpodApi";

const owner = { chat: "chat", root: "/checkout", run: "run" };
const picture: RunpodPictureAnswer = {
  job: "one", state: "running", files: ["/checkout/private.png"], ahead: 0, why: null,
};

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
  vi.resetModules();
});

it("keeps a pending job bound to its chat, folder and run across a window reload", async () => {
  const before = await import("./runpodPictureJobs");
  before.rememberPictureJob(picture, owner);
  expect(sessionStorage.getItem("monocode.runpod.pictureJobs")).not.toContain("private.png");
  vi.resetModules();
  const after = await import("./runpodPictureJobs");
  after.checkPictureJob(picture.job, owner);
  for (const change of [{ run: "other" }, { chat: "other" }, { root: "/elsewhere" }]) {
    expect(() => after.checkPictureJob(picture.job, { ...owner, ...change })).toThrow(/this chat/);
  }
});

it("keeps active jobs when another run fills the history, even without browser storage", async () => {
  vi.stubGlobal("sessionStorage", undefined);
  const { rememberPictureJob, checkPictureJob } = await import("./runpodPictureJobs");
  const other = { ...owner, run: "other" };
  rememberPictureJob(picture, other);
  for (let i = 0; i < 64; i++) {
    const next = { ...picture, job: String(i) };
    rememberPictureJob({ ...next, state: "done" }, owner);
    rememberPictureJob(next, owner);
  }
  checkPictureJob(picture.job, other);
  checkPictureJob("63", owner);
  expect(() => checkPictureJob("0", owner)).toThrow(/this chat/);
});
