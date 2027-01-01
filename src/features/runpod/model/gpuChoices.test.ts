import { describe, expect, it } from "vitest";
import { gpuArgs, gpuOptions, withGpu, withGpuArgs } from "./gpuChoices";
import type { RunpodGpuOffer, RunpodSetup } from "./runpodApi";

function offer(id: string, changes: Partial<RunpodGpuOffer> = {}): RunpodGpuOffer {
  return {
    id, name: id, memoryGb: 10, maxCount: 8, priceHour: 1.25, stock: "medium",
    dataCenters: [{ id: "US", stock: "medium" }], ...changes,
  };
}

describe("GPU options", () => {
  it("uses only the count read, with memory and price for the whole pod", () => {
    const offers = {
      1: [offer("A")],
      2: [offer("B", { name: "Fast", dataCenters: [] })],
    };
    expect(gpuOptions(offers, null, 2)).toEqual([{
      id: "B", name: "Fast", count: 2, memoryGb: 20, hour: 2.5,
      stock: "medium", fit: null, temporaryOnly: true,
    }]);
    expect(gpuOptions(offers, null, null)).toMatchObject([{ id: "A", count: 1, fit: null, temporaryOnly: false }]);
    expect(gpuOptions({ 2: offers[2] }, null, null)).toEqual([]);
    expect(gpuOptions(offers, 1, 4)).toEqual([]);
  });

  it("skips AMD, multiple MIG slices and counts over the limit", () => {
    const cards = [offer("AMD Instinct"), offer("A MIG 10GB"), offer("B", { maxCount: 1 }), offer("C", { maxCount: 2 })];
    expect(gpuOptions({ 1: cards }, 1, 1).map((gpu) => gpu.id)).toEqual(["A MIG 10GB", "B", "C"]);
    expect(gpuOptions({ 2: cards }, 1, 2).map((gpu) => gpu.id)).toEqual(["C"]);
  });

  it.each([
    [16e9, "good"], [16e9 + 1, "tight"], [20e9, "tight"], [20e9 + 1, "small"],
  ] as const)("matches the quote at %d bytes", (bytes, fit) => {
    expect(gpuOptions({ 2: [offer("A")] }, bytes, 2)[0].fit).toBe(fit);
  });

  it("shows only the smallest tight and good counts per GPU, even if larger pods are cheaper", () => {
    const offers = {
      8: [offer("A", { priceHour: 0.1 }), offer("B", { memoryGb: 20 })],
      4: [offer("A")],
      2: [offer("A"), offer("B", { memoryGb: 20 }), offer("C", { memoryGb: 5 })],
      1: [offer("A")],
    };
    expect(gpuOptions(offers, 18e9, null).map(({ id, count, fit }) => [id, count, fit])).toEqual([
      ["A", 2, "tight"], ["B", 2, "good"], ["A", 4, "good"],
    ]);
  });

  it("orders by fit, availability, total price, name and count", () => {
    const offers = {
      1: [
        offer("tiny", { memoryGb: 1, priceHour: 0.1 }),
        offer("sold", { stock: "none", priceHour: 0.5 }),
        offer("A", { name: "Zulu", stock: "high" }),
        offer("B", { name: "Alpha", stock: "low" }),
        offer("tight", { memoryGb: 6, priceHour: 1 }),
      ],
    };
    expect(gpuOptions(offers, 6e9, 1).map(({ id }) => id)).toEqual(["tight", "B", "A", "sold", "tiny"]);
    expect(gpuOptions({
      1: [offer("A"), offer("B", { priceHour: 1 })],
      2: [offer("A", { priceHour: 0.625 })],
    }, 9e9, null).map(({ id, count }) => [id, count])).toEqual([["B", 1], ["A", 1], ["A", 2]]);
  });
});

const setup: RunpodSetup = {
  id: "s", name: "Test", model: "owner/model", revision: "", contextTokens: 32768,
  args: ["--dtype", "auto", "--tensor_parallel_size=2", "--enable-prefix-caching"],
  gpus: [
    { id: "A", count: 2, args: ["--kv-cache-dtype", "fp8"] },
    { id: "B", count: 8, args: ["--pipeline-parallel-size", "2", "--data_parallel_size=2"] },
    { id: "C", count: 2 },
  ],
  volumeGb: 0, temporary: true, maxMinutes: 120, quietMinutes: 20, limitUsd: 10,
};

function checkCounts(result: RunpodSetup) {
  for (const gpu of result.gpus) {
    const args = [...result.args, ...(gpu.args ?? [])];
    const seen = new Set<string>();
    let product = 1;
    for (let i = 0; i < args.length; i++) {
      const [flag, value] = args[i].replace(/_/g, "-").split("=");
      if (["--tensor-parallel-size", "--pipeline-parallel-size", "--data-parallel-size"].includes(flag)) {
        expect(seen.has(flag)).toBe(false);
        seen.add(flag);
        product *= Number(value ?? args[++i]);
      }
    }
    expect(product).toBe(gpu.count);
  }
}

describe("picking a GPU", () => {
  it("picks from a fresh offer without saving price or stock as GPU settings", () => {
    const [pick] = gpuOptions({ 1: [offer("A")] }, null, 1);
    const result = withGpu({ ...setup, gpus: [] }, pick);
    expect(result.gpus).toEqual([{ id: "A", count: 1, args: [] }]);
    expect(result.args).toEqual(["--dtype", "auto", "--enable-prefix-caching"]);
    expect(withGpu(result, pick)).toEqual(result);
    checkCounts(result);
  });

  it("moves an exact pick to the front just once without rewriting its args", () => {
    const one = { id: "A", count: 1 };
    const two = { id: "A", count: 2, args: ["--enforce-eager", "--data_parallel_size=2"] };
    const original = { ...setup, args: [], gpus: [one, two, two] };
    const result = withGpu(original, two);
    expect(result).toEqual({ ...original, gpus: [two, one] });
    checkCounts(result);
  });

  it("keeps space for distinct alternatives when two old choices are the same", () => {
    const result = withGpu({ ...setup, gpus: [setup.gpus[0], ...setup.gpus] }, { id: "D", count: 1 });
    expect(result.gpus.map(({ id }) => id)).toEqual(["D", "A", "B", "C"]);
    checkCounts(result);
  });

  it("moves the shared settings onto each existing choice and keeps its own flags", () => {
    const before = structuredClone(setup);
    const pick = { id: "B", count: 8 };
    const result = withGpu(setup, pick);
    expect(result).toEqual({
      ...setup,
      args: ["--dtype", "auto", "--enable-prefix-caching"],
      gpus: [
        { ...setup.gpus[1], args: ["--tensor_parallel_size=2", ...setup.gpus[1].args!] },
        { ...setup.gpus[0], args: ["--tensor_parallel_size=2", ...setup.gpus[0].args!] },
        { ...setup.gpus[2], args: ["--tensor_parallel_size=2"] },
      ],
    });
    checkCounts(result);
    expect(withGpu(result, pick)).toEqual(result);
    expect(setup).toEqual(before);
  });

  it("keeps GPU-specific flags at a new count and drops the fifth choice", () => {
    let current = setup;
    for (const pick of [
      { id: "A", count: 4 }, { id: "A", count: 1 }, { id: "D", count: 2 }, { id: "A", count: 2 },
    ]) {
      current = withGpu(current, pick);
      checkCounts(current);
      expect(withGpu(current, pick)).toEqual(current);
    }
    expect(current.gpus).toEqual([
      { id: "A", count: 2, args: ["--tensor_parallel_size=2", "--kv-cache-dtype", "fp8"] },
      { id: "D", count: 2, args: ["--tensor-parallel-size", "2"] },
      { id: "A", count: 1, args: ["--kv-cache-dtype", "fp8"] },
      { id: "A", count: 4, args: ["--kv-cache-dtype", "fp8", "--tensor-parallel-size", "4"] },
    ]);
  });

  it("takes the flags written for a GPU as they are and refuses a split in the shared ones", () => {
    const shared = { ...setup, args: ["--dtype", "auto"] };
    const own = ["--tensor-parallel-size", "1", "--pipeline-parallel-size", "2"];
    const result = withGpuArgs(shared, { id: "A", count: 2 }, own);
    expect(result.gpus).toEqual([{ id: "A", count: 2, args: own }, setup.gpus[1], setup.gpus[2]]);
    expect(result.args).toEqual(shared.args);
    expect(withGpuArgs(shared, { id: "D", count: 1 }, []).gpus.map(({ id }) => id)).toEqual(["D", "A", "B", "C"]);
    expect(() => withGpuArgs(setup, { id: "A", count: 2 }, own)).toThrow("--tensor_parallel_size depends on the GPU");
    expect(gpuArgs(shared, { id: "E", count: 4 })).toEqual(["--tensor-parallel-size", "4"]);
  });

  it("handles split and attached flags of all three kinds and repairs stale alternatives", () => {
    const result = withGpu({
      ...setup,
      args: ["--pipeline_parallel_size", "2", "--data-parallel-size=2"],
      gpus: [
        { id: "A", count: 8, args: ["--tensor-parallel-size", "2", "--enforce-eager"] },
        { id: "B", count: 2, args: ["--pipeline-parallel-size=2"] },
        { id: "C", count: 1 },
      ],
    }, { id: "A", count: 2 });
    expect(result.args).toEqual([]);
    expect(result.gpus[0].args).toEqual(["--enforce-eager", "--tensor-parallel-size", "2"]);
    expect(result.gpus[1].args).toContain("--data-parallel-size=2");
    expect(result.gpus[2].args).toEqual(["--pipeline-parallel-size=2"]);
    checkCounts(result);
  });
});
