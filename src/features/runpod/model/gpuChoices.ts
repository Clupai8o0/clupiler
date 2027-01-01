import type { RunpodGpuChoice, RunpodGpuOffer, RunpodSetup, RunpodStock } from "./runpodApi";

export type GpuFit = "good" | "tight" | "small";

export type GpuOption = {
  id: string;
  name: string;
  count: number;
  memoryGb: number; // All cards together.
  hour: number; // Dollars for all cards together.
  stock: RunpodStock;
  fit: GpuFit | null; // Null until the model size is known.
  temporaryOnly: boolean; // No data centre listed for storage.
};

function gpuFit(modelBytes: number | null, memoryGb: number): GpuFit | null {
  if (modelBytes === null) {
    return null;
  }
  const bytes = memoryGb * 1e9;
  if (modelBytes > bytes) {
    return "small";
  }
  return modelBytes > bytes * 0.8 ? "tight" : "good";
}

/** Each count has its own prices and stock. Missing counts haven't been read. */
export function gpuOptions(
  offers: Partial<Record<number, RunpodGpuOffer[]>>,
  modelBytes: number | null,
  count: number | null,
): GpuOption[] {
  const counts = count === null && modelBytes !== null
    ? Object.keys(offers).map(Number).sort((a, b) => a - b)
    : [count ?? 1];
  const seen = new Set<string>();
  const options: GpuOption[] = [];
  for (const n of counts) {
    for (const offer of offers[n] ?? []) {
      const { id, name, stock } = offer;
      if (id.startsWith("AMD") || (n > 1 && id.includes(" MIG ")) || n > offer.maxCount) {
        continue;
      }
      const memoryGb = n * offer.memoryGb;
      const fit = gpuFit(modelBytes, memoryGb);
      if (count === null) {
        // Counts are ascending, so the first of each fit is the smallest.
        const key = `${id}:${fit}`;
        if (fit === "small" || seen.has(key)) {
          continue;
        }
        seen.add(key);
      }
      options.push({
        id, name, count: n, memoryGb, hour: n * offer.priceHour, stock, fit,
        temporaryOnly: offer.dataCenters.length === 0,
      });
    }
  }
  return options.sort((a, b) =>
    Number(a.fit === "small") - Number(b.fit === "small")
    || Number(a.stock === "none") - Number(b.stock === "none")
    || a.hour - b.hour || a.name.localeCompare(b.name) || a.count - b.count);
}

function splitArgs(args: string[]) {
  const other: string[] = [];
  const parallel: string[] = [];
  const seen = new Set<string>();
  let product = 1;
  for (let i = 0; i < args.length; i++) {
    const match = /^--(tensor|pipeline|data)[-_]parallel[-_]size(?:=(.*))?$/.exec(args[i]);
    if (!match) {
      other.push(args[i]);
      continue;
    }
    parallel.push(args[i]);
    let value = match[2];
    if (value === undefined && i + 1 < args.length && !args[i + 1].startsWith("--")) {
      value = args[++i];
      parallel.push(value);
    }
    // Rust rejects repeated flags even if their product matches.
    product *= !seen.has(match[1]) && /^\+?\d+$/.test(value) ? Number(value) : 0;
    seen.add(match[1]);
  }
  return { other, parallel, product };
}

function newArgs(other: string[], count: number) {
  return count === 1 ? other : [...other, "--tensor-parallel-size", String(count)];
}

function sameGpu(a: RunpodGpuChoice, b: RunpodGpuChoice) {
  return a.id === b.id && a.count === b.count;
}

export function withGpu(setup: RunpodSetup, gpu: { id: string; count: number }): RunpodSetup {
  const { id, count } = gpu;
  const shared = splitArgs(setup.args);
  const choices = setup.gpus.map((choice) => {
    const args = [...shared.parallel, ...(choice.args ?? [])];
    if (splitArgs(args).product === choice.count) {
      return shared.parallel.length ? { ...choice, args } : choice;
    }
    // Older setups may have been checked only for their first choice.
    const own = splitArgs(choice.args ?? []);
    return own.product === choice.count ? choice : { ...choice, args: newArgs(own.other, choice.count) };
  });
  let picked = choices.find((choice) => sameGpu(choice, gpu));
  if (!picked) {
    const same = choices.find((choice) => choice.id === id);
    const { other } = splitArgs(same?.args ?? []);
    picked = { id, count, args: newArgs(other, count) };
  }
  const gpus = [picked];
  for (const choice of choices) {
    if (gpus.length < 4 && !gpus.some((item) => sameGpu(item, choice))) {
      gpus.push(choice);
    }
  }
  return { ...setup, args: shared.other, gpus };
}

/** The flags only this GPU gets. */
export function gpuArgs(setup: RunpodSetup, gpu: RunpodGpuChoice): string[] {
  return withGpu(setup, gpu).gpus[0].args ?? [];
}

/** Puts the GPU first with exactly these flags. What doesn't fit is refused, never quietly replaced. */
export function withGpuArgs(setup: RunpodSetup, gpu: RunpodGpuChoice, args: string[]): RunpodSetup {
  const [flag] = splitArgs(setup.args).parallel;
  if (flag) {
    throw new Error(`${flag.split("=")[0]} depends on the GPU. Write it in the box for that GPU.`);
  }
  const others = setup.gpus.filter((choice) => !sameGpu(choice, gpu));
  return { ...setup, gpus: [{ id: gpu.id, count: gpu.count, args }, ...others].slice(0, 4) };
}
