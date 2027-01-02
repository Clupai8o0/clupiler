import { describe, expect, it } from "vitest";
import { parseSmokeScript } from "./validate";

describe("parseSmokeScript", () => {
  it("accepts pressure and clearing it as steps and measure actions", () => {
    for (const action of [
      { do: "pressure", memoryPercent: 0 },
      { do: "pressure", memoryPercent: 95.5 },
      { do: "pressure", memoryPercent: 100 },
      { do: "pressure", off: true },
    ]) {
      const steps = [action, { do: "measure", name: "notice", text: "Memory", action }];
      expect(parseSmokeScript({ name: "pressure", steps }).steps).toEqual(steps);
    }
  });

  it("rejects missing, invalid and conflicting pressure settings", () => {
    for (const options of [
      {}, { off: false }, { off: "yes" }, { off: true, memoryPercent: 95 },
      ...[-1, 101, NaN, Infinity, "95"].map((memoryPercent) => ({ memoryPercent })),
    ]) {
      const step = { do: "pressure", ...options };
      expect(() => parseSmokeScript({ name: "bad", steps: [step] })).toThrow(/pressure needs/);
    }
  });

  it("requires a named processMemory sample outside measure", () => {
    const parse = (step: unknown) => parseSmokeScript({ name: "rss", steps: [step] });
    const action = { do: "processMemory", name: "busy" };
    expect(parse(action).steps).toEqual([action]);
    expect(() => parse({ do: "processMemory" })).toThrow(/name must be/);
    expect(() => parse({ ...action, name: "" })).toThrow(/name must be/);
    expect(() => parse({ do: "measure", name: "bad", text: "x", action }))
      .toThrow(/measure action cannot be processMemory/);
  });

  it("accepts steps aimed at the second window, and the steps that open and close it", () => {
    const parse = (step: object) =>
      parseSmokeScript({ name: "two", steps: [step] }).steps[0];
    for (const step of [
      { do: "waitFor", text: "hello", window: "second" },
      { do: "expect", selector: "#a", window: "second" },
      { do: "expectNot", text: "x", window: "second" },
      { do: "click", text: "Send", window: "second" },
      { do: "type", text: "hi", window: "second" },
      { do: "press", key: "Enter", window: "second" },
      {
        do: "measure",
        name: "m",
        text: "done",
        action: { do: "click", text: "Send" },
        window: "second",
      },
    ]) {
      expect(parse(step)).toEqual(step);
    }
    expect(parse({ do: "openWindow" })).toEqual({ do: "openWindow" });
    expect(parse({ do: "openWindow", timeout: 20000 })).toEqual({
      do: "openWindow",
      timeout: 20000,
    });
    expect(parse({ do: "closeWindow" })).toEqual({ do: "closeWindow" });
    expect(() => parse({ do: "click", text: "Send", window: "third" })).toThrow(/window/);
    for (const step of [
      { do: "quit", window: "second" },
      { do: "reload", window: "second" },
      { do: "file", path: "a", window: "second" },
      { do: "snapshot", name: "a", window: "second" },
      { do: "openWindow", window: "second" },
    ]) {
      expect(() => parse(step)).toThrow(/window/);
    }
  });

  it("accepts a named quit count with an optional retry deadline", () => {
    const step = { do: "quitCount", name: "idle", equals: 0 };
    const parse = (changes: object) =>
      parseSmokeScript({ name: "quit", steps: [{ ...step, ...changes }] }).steps[0];
    expect(parse({})).toEqual(step);
    expect(parse({ until: 500 })).toEqual({ ...step, until: 500 });
    expect(() => parse({ name: "" })).toThrow(/name/);
    for (const equals of [-1, 1.5, "2", undefined]) {
      expect(() => parse({ equals })).toThrow(/equals/);
    }
    expect(() => parse({ until: -1 })).toThrow(/until/);
  });

  it("accepts paste as a step and a measure action", () => {
    const paste = { do: "paste", text: "line\n", repeat: 3, selector: "#prompt" };
    const script = parseSmokeScript({
      name: "paste",
      steps: [paste, { do: "measure", name: "pasted", text: "ready", action: paste }],
    });
    expect(script.steps[0]).toEqual(paste);
    expect(script.steps[1]).toMatchObject({ action: paste });
    expect(parseSmokeScript({ name: "empty", steps: [{ do: "paste", text: "" }] }).steps[0])
      .toMatchObject({ do: "paste", text: "" });
    expect(parseSmokeScript({ name: "zero", steps: [{ do: "paste", text: "x", repeat: 0 }] }).steps[0])
      .toMatchObject({ do: "paste", repeat: 0 });
  });

  it.each([-1, 1.5, "2", Infinity])("rejects invalid paste repeat %s", (repeat) => {
    for (const step of [
      { do: "paste", text: "x", repeat },
      { do: "measure", name: "pasted", text: "ready", action: { do: "paste", text: "x", repeat } },
    ]) {
      expect(() => parseSmokeScript({ name: "bad", steps: [step] })).toThrow(/repeat must be a non-negative whole number/);
    }
  });

  it.each([undefined, 3])("rejects paste with non-string text %s", (text) => {
    expect(() => parseSmokeScript({ name: "bad", steps: [{ do: "paste", text }] })).toThrow(/text must be a string/);
  });

  it("accepts select with a selector only", () => {
    const parse = (step: object) =>
      parseSmokeScript({ name: "select", steps: [step] });
    expect(parse({ do: "select", selector: "code" }).steps[0]).toEqual({
      do: "select",
      selector: "code",
    });
    expect(() => parse({ do: "select" })).toThrow(/selector/);
  });

  it("accepts scroll to top or bottom and rejects other targets", () => {
    const script = parseSmokeScript({
      name: "scroll",
      steps: [{ do: "scroll", selector: "[data-x]", to: "top" }],
    });
    expect(script.steps[0]).toEqual({ do: "scroll", selector: "[data-x]", to: "top" });
    expect(() =>
      parseSmokeScript({
        name: "bad",
        steps: [{ do: "scroll", selector: "[data-x]", to: "middle" }],
      }),
    ).toThrow(/to must be top or bottom/);
  });

  it.each(["windowHide", "windowShow"])("accepts %s alone and inside measure", (kind) => {
    const steps = [
      { do: kind },
      { do: "measure", name: "visibility", message: "changed", action: { do: kind } },
    ];
    expect(parseSmokeScript({ name: "window", steps }).steps).toEqual(steps);
  });

  it("accepts lowPower as a step and as a measure action", () => {
    const script = parseSmokeScript({
      name: "power",
      steps: [
        { do: "lowPower", on: true },
        {
          do: "measure",
          name: "switch",
          selector: "html[data-power=saving] body",
          action: { do: "lowPower", on: false },
        },
      ],
    });
    expect(script.steps[0]).toEqual({ do: "lowPower", on: true });
    expect(script.steps[1]).toMatchObject({
      action: { do: "lowPower", on: false },
    });
  });

  it("rejects lowPower without a boolean on", () => {
    expect(() =>
      parseSmokeScript({ name: "bad", steps: [{ do: "lowPower", on: "yes" }] }),
    ).toThrow(/lowPower needs on: true or false/);
  });

  it("rejects an unknown step kind with a clear error", () => {
    expect(() =>
      parseSmokeScript({
        name: "bad",
        steps: [{ do: "dance", text: "x" }],
      }),
    ).toThrow(/step 0: unknown or missing do/);
  });

  it("rejects click without text or selector", () => {
    expect(() =>
      parseSmokeScript({
        name: "bad",
        steps: [{ do: "click" }],
      }),
    ).toThrow(/click needs text or selector/);
  });

  it("rejects a nested measure inside measure", () => {
    expect(() =>
      parseSmokeScript({
        name: "bad",
        steps: [
          {
            do: "measure",
            name: "x",
            text: "hello",
            action: {
              do: "measure",
              name: "y",
              text: "hello",
              action: { do: "click", text: "Go" },
            },
          },
        ],
      }),
    ).toThrow(/measure action cannot be measure/);
  });
});

it("accepts quit with save and rejects a non-boolean save", () => {
  const base = { name: "q", timeoutMs: 1000 };
  expect(
    parseSmokeScript({ ...base, steps: [{ do: "quit", save: true }] }).steps[0],
  ).toEqual({ do: "quit", save: true });
  expect(() =>
    parseSmokeScript({ ...base, steps: [{ do: "quit", save: "yes" }] }),
  ).toThrow(/save must be a boolean/);
});

it("accepts quit with kill and rejects kill with save", () => {
  const base = { name: "q", timeoutMs: 1000 };
  expect(
    parseSmokeScript({ ...base, steps: [{ do: "quit", kill: true }] }).steps[0],
  ).toEqual({ do: "quit", kill: true });
  expect(
    parseSmokeScript({ ...base, steps: [{ do: "quit", kill: false }] }).steps[0],
  ).toEqual({ do: "quit" });
  expect(() =>
    parseSmokeScript({ ...base, steps: [{ do: "quit", kill: "yes" }] }),
  ).toThrow(/kill must be a boolean/);
  expect(() =>
    parseSmokeScript({
      ...base,
      steps: [{ do: "quit", save: true, kill: true }],
    }),
  ).toThrow(/both save and kill/);
});

it("reads text, in, selector and gone targets", () => {
  const base = { name: "t", timeoutMs: 1000 };
  const steps = parseSmokeScript({
    ...base,
    steps: [
      { do: "waitFor", text: "hi", in: "[data-x]" },
      { do: "expectNot", selector: "button" },
      {
        do: "measure",
        name: "m",
        selector: "button",
        gone: true,
        action: { do: "click", selector: "button" },
      },
    ],
  }).steps;
  expect(steps[0]).toMatchObject({ text: "hi", in: "[data-x]" });
  expect(steps[1]).toMatchObject({ selector: "button" });
  expect(steps[2]).toMatchObject({ selector: "button", gone: true });
  expect(() =>
    parseSmokeScript({
      ...base,
      steps: [{ do: "expect", text: "a", selector: "b" }],
    }),
  ).toThrow(/text \(with optional in\) or selector/);
  expect(() =>
    parseSmokeScript({
      ...base,
      steps: [
        {
          do: "measure",
          name: "m",
          text: "a",
          gone: "yes",
          action: { do: "click", text: "a" },
        },
      ],
    }),
  ).toThrow(/gone must be a boolean/);
});

it("accepts message targets and rejects invalid or combined forms", () => {
  const base = { name: "msg", timeoutMs: 1000 };
  const steps = parseSmokeScript({
    ...base,
    steps: [
      { do: "waitFor", message: "smoke:ok" },
      { do: "expect", message: "smoke:ready" },
      { do: "expectNot", message: "smoke:error" },
      {
        do: "measure",
        name: "preview",
        message: "smoke:painted",
        action: { do: "click", text: "Open" },
      },
    ],
  }).steps;
  expect(steps[0]).toMatchObject({ do: "waitFor", message: "smoke:ok" });
  expect(steps[1]).toMatchObject({ do: "expect", message: "smoke:ready" });
  expect(steps[2]).toMatchObject({ do: "expectNot", message: "smoke:error" });
  expect(steps[3]).toMatchObject({ do: "measure", message: "smoke:painted" });

  expect(() =>
    parseSmokeScript({ ...base, steps: [{ do: "waitFor", message: "" }] }),
  ).toThrow(/step 0: message must be a non-empty string/);
  expect(() =>
    parseSmokeScript({ ...base, steps: [{ do: "waitFor", message: 123 }] }),
  ).toThrow(/step 0: message must be a non-empty string/);
  expect(() =>
    parseSmokeScript({
      ...base,
      steps: [{ do: "waitFor", message: "smoke:ok", text: "hi" }],
    }),
  ).toThrow(/message cannot be combined with text, selector, or in/);
  expect(() =>
    parseSmokeScript({
      ...base,
      steps: [{ do: "expect", message: "smoke:ok", selector: ".box" }],
    }),
  ).toThrow(/message cannot be combined with text, selector, or in/);
  expect(() =>
    parseSmokeScript({
      ...base,
      steps: [{ do: "expectNot", message: "smoke:ok", in: ".box" }],
    }),
  ).toThrow(/message cannot be combined with text, selector, or in/);
});

describe("activity step", () => {
  it("parses name and a positive window", () => {
    const script = parseSmokeScript({
      name: "idle",
      steps: [{ do: "activity", name: "idle", ms: 1000 }],
    });
    expect(script.steps[0]).toEqual({ do: "activity", name: "idle", ms: 1000 });
  });

  it("rejects a zero window and use as a measure action", () => {
    expect(() =>
      parseSmokeScript({
        name: "x",
        steps: [{ do: "activity", name: "i", ms: 0 }],
      }),
    ).toThrow(/ms must be a positive number/);
    expect(() =>
      parseSmokeScript({
        name: "x",
        steps: [
          {
            do: "measure",
            name: "m",
            text: "a",
            action: { do: "activity", name: "i", ms: 10 },
          },
        ],
      }),
    ).toThrow();
  });

  it("accepts nth on a selector click and rejects it otherwise", () => {
    const script = parseSmokeScript({
      name: "nth",
      steps: [{ do: "click", selector: "button[data-rewind-code]", nth: 1 }],
    });
    expect(script.steps[0]).toEqual({
      do: "click",
      selector: "button[data-rewind-code]",
      nth: 1,
    });
    expect(() =>
      parseSmokeScript({ name: "bad", steps: [{ do: "click", text: "Rewind", nth: 1 }] }),
    ).toThrow();
    expect(() =>
      parseSmokeScript({ name: "bad", steps: [{ do: "click", selector: "b", nth: -1 }] }),
    ).toThrow();
    expect(() =>
      parseSmokeScript({ name: "bad", steps: [{ do: "click", selector: "b", nth: 1.5 }] }),
    ).toThrow();
  });
});

describe("selector value targets", () => {
  it("keeps value on a selector target and rejects it without one", () => {
    const script = parseSmokeScript({
      name: "value",
      steps: [{ do: "waitFor", selector: "textarea", value: "Alpha" }],
    });
    expect(script.steps[0]).toEqual({
      do: "waitFor",
      selector: "textarea",
      value: "Alpha",
    });
    expect(() =>
      parseSmokeScript({
        name: "bad",
        steps: [{ do: "waitFor", text: "x", value: "Alpha" }],
      }),
    ).toThrow(/value needs a selector/);
  });
});
