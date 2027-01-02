import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parseSmokeScript } from "../../../platform/smoke/validate";

it("validates the ten-chat draft and its timing and memory probes without launching it", () => {
  const file = new URL("../../../../tests/smoke/health-panel-ten.json", import.meta.url);
  const { steps } = parseSmokeScript(JSON.parse(readFileSync(file, "utf8")));
  const prompts = steps.flatMap((step) => step.do === "type" ? [step.text] : []);
  expect(prompts).toEqual(Array.from({ length: 10 }, (_, i) => `[[fake:memory mb=${60 + 20 * i} secs=120]]`));
  expect(steps).toContainEqual(expect.objectContaining({
    do: "measure", timeout: 150, action: expect.objectContaining({ do: "press", key: "Meta+Shift+e" }),
  }));
  expect(steps).toContainEqual({ do: "processMemory", name: "panel-ten" });
  expect(steps).toContainEqual(expect.objectContaining({ do: "expect", text: "Asleep" }));
});
