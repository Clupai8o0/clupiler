// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import { claimSharedAlert } from "./sharedAlerts";

afterEach(() => localStorage.clear());

it("gives each alert once, and keeps a bounded list", () => {
  expect([claimSharedAlert("a"), claimSharedAlert("a"), claimSharedAlert("b")]).toEqual([true, false, true]);
  for (let index = 0; index < 250; index++) claimSharedAlert(`n${index}`);
  expect(claimSharedAlert("n249")).toBe(false);
  expect(JSON.parse(localStorage.getItem("monocode.shared-alerts.v1")!)).toHaveLength(200);
});

it("still alerts when what is stored cannot be read", () => {
  localStorage.setItem("monocode.shared-alerts.v1", "{");
  expect(claimSharedAlert("a")).toBe(true);
});
