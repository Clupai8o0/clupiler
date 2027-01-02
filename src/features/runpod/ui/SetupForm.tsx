import { useEffect, useRef, useState } from "react";
import { gpuArgs, gpuOptions, withGpu, withGpuArgs, type GpuOption } from "../model/gpuChoices";
import {
  runpodGpus, runpodModel, runpodQuote, runpodSaveSetup,
  type RunpodGpuOffer, type RunpodModelFacts, type RunpodSetup, type RunpodStock,
} from "../model/runpodApi";
import { gpuLabel, minutes, money, useRunpodAction, validLimit } from "../model/runpodView";
import { Disclosure } from "./RunpodStorage";

const COUNTS = [1, 2, 4, 8];
const SHORT_LIST = 6;
const MODEL_NAME = /^[\w.-]+\/[\w.-]+$/;

const fits = { good: "Fits", tight: "Tight fit", small: "Too small" };
const stocks: Record<RunpodStock, string> = {
  none: "Sold out", low: "Few left", medium: "In stock", high: "In stock",
};

/** A start for "Set it up yourself". */
export const BLANK_SETUP: RunpodSetup = {
  id: "", name: "", model: "", revision: "", contextTokens: 32768, args: [], gpus: [],
  volumeGb: 0, temporary: true, maxMinutes: 120, quietMinutes: 20, limitUsd: 10,
};

/** One vLLM setting per line, as `--flag value`. */
function flagLines(args: string[]) {
  return args.reduce((text, arg) =>
    text + (arg.startsWith("--") ? `${text && "\n"}${arg}` : ` ${arg}`), "");
}

function readFlags(text: string) {
  return text.split("\n").flatMap((line) => {
    // `--flag=value` is one argument, spaces and all.
    const [, flag, value] = line.trim().match(/^([^\s=]+=.*|\S+)\s*(.*)$/) ?? [];
    return flag ? (value ? [flag, value] : [flag]) : [];
  });
}

/** The same whole-number rule as the app's own pick, so both ask for the same size. */
function roomFor(bytes: number) {
  return Math.ceil(bytes * 11 / 1e11) * 10 + 20;
}

function gpuKey({ id, count }: { id: string; count: number }) {
  return `${count}x ${id}`;
}

function shortName(model: string) {
  return (model.split("/")[1] ?? "").slice(0, 60);
}

function useOffers(image: boolean) {
  const [offers, setOffers] = useState<Partial<Record<number, RunpodGpuOffer[]>>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [round, setRound] = useState(0);
  useEffect(() => {
    let gone = false;
    setLoading(true);
    setError("");
    const counts = image ? [1] : COUNTS;
    void Promise.allSettled(counts.map(async (count) => {
      const list = await runpodGpus(count);
      if (!gone) {
        const choices = image ? list.filter((offer) => offer.memoryGb >= 16) : list;
        setOffers((old) => ({ ...old, [count]: choices }));
      }
    })).then((results) => {
      if (!gone) {
        const failed = results.find((result) => result.status === "rejected");
        setError(failed ? String(failed.reason?.message ?? failed.reason) : "");
        setLoading(false);
      }
    });
    return () => { gone = true; };
  }, [round, image]);
  return { offers, loading, error, again: () => setRound((n) => n + 1) };
}

function useFacts(model: string, revision: string) {
  const [state, setState] = useState<{ key: string; facts?: RunpodModelFacts; error?: string }>();
  const key = `${model}@${revision}`;
  useEffect(() => {
    if (!MODEL_NAME.test(model)) {
      return;
    }
    let gone = false;
    runpodModel(model, revision).then(
      (facts) => !gone && setState({ key, facts }),
      (cause) => !gone && setState({ key, error: String(cause?.message ?? cause) }),
    );
    return () => { gone = true; };
  }, [model, revision, key]);
  return state?.key === key ? state : undefined;
}

type Props = {
  setup: RunpodSetup;
  chat?: string | null;
  gpuIndex?: number;
  /** Off on a cost card: its next card saves, and the old one must not stay startable after a save. */
  canSave?: boolean;
  close: () => void;
};

export function SetupForm({ setup, chat, gpuIndex = 0, canSave = true, close }: Props) {
  const image = setup.kind === "image";
  const first = setup.gpus[gpuIndex] as RunpodSetup["gpus"][number] | undefined;
  // Gives each GPU its own split flags, so the common ones below fit every GPU.
  const [start] = useState(() => first ? withGpu(setup, first) : setup);
  const [pick, setPick] = useState(first && { id: first.id, count: first.count });
  const [temporary, setTemporary] = useState(!!setup.temporary);
  const [model, setModel] = useState(setup.model);
  const [typedModel, setTypedModel] = useState(setup.model);
  const [name, setName] = useState(setup.name);
  const [hours, setHours] = useState(String(Number((setup.maxMinutes / 60).toFixed(3))));
  const [quiet, setQuiet] = useState(String(setup.quietMinutes));
  const [limit, setLimit] = useState(String(setup.limitUsd));
  const [context, setContext] = useState(String(setup.contextTokens));
  const [storage, setStorage] = useState(setup.volumeGb ? String(setup.volumeGb) : "");
  const [flags, setFlags] = useState(() => flagLines(start.args));
  // What was typed for each GPU, kept while the user looks at another one.
  const [typedFlags, setTypedFlags] = useState<Record<string, string>>({});
  const [count, setCount] = useState<number | null>(first?.count ?? null);
  const [all, setAll] = useState(false);

  const form = useRef<HTMLFormElement>(null);
  const { pending, error, perform } = useRunpodAction();
  const prices = useOffers(image);
  const sameModel = model === setup.model;
  // Rust pins just three picture files. A lookup of the whole repo gives the wrong size.
  const known = useFacts(image ? "" : model, sameModel ? setup.revision : "");
  const bytes = known?.facts?.bytes ?? null;

  const options = gpuOptions(prices.offers, bytes, count);
  const shown = all ? options : options.slice(0, SHORT_LIST);
  const picked = pick && gpuOptions(prices.offers, bytes, pick.count)
    .find((option) => option.id === pick.id);
  // The other model's flags and GPUs don't carry over.
  const base = sameModel ? start : { ...start, args: [], gpus: [] };
  const gpuFlags = pick ? typedFlags[gpuKey(pick)] ?? flagLines(gpuArgs(base, pick)) : "";
  const total = Number(hours) * 60;
  const canRun = picked && Number(limit) > 0 ? Number(limit) / picked.hour * 60 : Infinity;

  function commitModel() {
    const next = typedModel.trim().replace(/^https:\/\/huggingface\.co\//, "").replace(/\/$/, "");
    setTypedModel(next);
    if (next === model) {
      return;
    }
    // The flags, size and name belonged to the other model.
    setModel(next);
    setFlags(next === setup.model ? flagLines(start.args) : "");
    setTypedFlags({});
    setStorage("");
    if (!name || name === setup.name || name === shortName(model)) {
      setName(shortName(next));
    }
  }

  function build(): RunpodSetup {
    if (!MODEL_NAME.test(model)) {
      throw new Error("Write the model as owner/name, as on Hugging Face.");
    }
    if (!pick) {
      throw new Error("Pick a GPU first.");
    }
    if (picked?.temporaryOnly && !temporary) {
      throw new Error("Runpod has no storage next to this GPU. Choose a temporary run or another GPU.");
    }
    const limitUsd = Number(limit);
    if (!validLimit(limitUsd, 0.5)) {
      throw new Error("Enter an amount from $0.50 to $500.00 in dollars and cents.");
    }
    const terms = {
      ...base,
      temporary,
      maxMinutes: Math.round(total),
      quietMinutes: Number(quiet),
      limitUsd,
    };
    if (image) {
      return withGpu(terms, pick);
    }
    return withGpuArgs({
      ...terms,
      gpus: base.gpus.map((gpu) => {
        const typed = typedFlags[gpuKey(gpu)];
        return typed === undefined ? gpu : { ...gpu, args: readFlags(typed) };
      }),
      name: name.trim() || shortName(model),
      model,
      revision: (sameModel && setup.revision) || (known?.facts?.revision ?? ""),
      contextTokens: Number(context),
      args: readFlags(flags),
      // The storage field is hidden on a temporary run, so what it holds doesn't count.
      volumeGb: (temporary ? sameModel && setup.volumeGb : Number(storage)) || (bytes ? roomFor(bytes) : 0),
    }, pick, readFlags(gpuFlags));
  }

  function save(id: string) {
    if (form.current?.reportValidity()) {
      void perform(async () => {
        const next = build();
        // Without its version, a saved setup would follow whatever the model's owner uploads next.
        if (!next.revision || (!image && !bytes)) {
          throw new Error(known?.error || "Still reading the model's size. Try again in a moment.");
        }
        if (bytes && !temporary && next.volumeGb < Math.ceil(bytes / 1e9 * 1.05)) {
          throw new Error(`The model needs at least ${Math.ceil(bytes / 1e9 * 1.05)} GB of storage.`);
        }
        await runpodSaveSetup({ ...next, id });
        close();
      });
    }
  }

  return (
    <form ref={form} className="runpod-form" data-runpod-form="" onSubmit={(event) => {
      event.preventDefault();
      void perform(() => runpodQuote(build(), 0, chat));
    }}>
      {!image && (
        <>
          <label>Model on Hugging Face
            <input name="model" required spellCheck={false} autoComplete="off" placeholder="owner/name"
              value={typedModel} onChange={(event) => setTypedModel(event.target.value)} onBlur={commitModel}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  commitModel();
                }
              }} />
          </label>
          {known?.error ? <p className="runpod-error">{known.error}</p> : bytes !== null && (
            <p className="runpod-muted">{Math.ceil(bytes / 1e9)} GB to download</p>
          )}
        </>
      )}

      <KeepChoice value={temporary} onChange={(value) => setTemporary(value ?? temporary)} />

      <fieldset className="space-y-2">
        <legend>GPU</legend>
        {!image && (
          <div className="runpod-actions" role="group" aria-label="How many GPUs">
            {[null, ...COUNTS].map((value) => (
              <button key={value ?? "any"} type="button" aria-pressed={count === value}
                onClick={() => setCount(value)}>
                {value === null ? "Any" : `${value}x`}
              </button>
            ))}
          </div>
        )}
        {!options.length && prices.loading && <p className="runpod-muted">Reading live prices…</p>}
        {!options.length && !prices.loading && !prices.error && (
          <p className="runpod-muted">{image ? "No GPU with at least 16 GB is available."
            : "No GPU fits this model here. Try another number of GPUs."}</p>
        )}
        <div className="runpod-options" role="group" aria-label="GPU">
          {shown.map((option) => (
            <GpuRow key={`${option.id} ${option.count}`} option={option} temporary={temporary}
              chosen={option.id === pick?.id && option.count === pick.count}
              choose={() => setPick({ id: option.id, count: option.count })} />
          ))}
        </div>
        {options.length > SHORT_LIST && (
          <button type="button" className="runpod-link" aria-expanded={all} onClick={() => setAll(!all)}>
            {all ? "Show fewer" : `Show all ${options.length}`}
          </button>
        )}
        {prices.error && (
          <div className="runpod-actions">
            <p className="runpod-error">{prices.error}</p>
            <button type="button" onClick={prices.again}>Try again</button>
          </div>
        )}
      </fieldset>

      <div className="runpod-fields">
        <label>Hours
          <input name="hours" type="number" required min="0.25" max="24" step="any"
            value={hours} onChange={(event) => setHours(event.target.value)} />
        </label>
        <label>Quiet minutes
          <input name="quiet" type="number" required min="5" max="120"
            value={quiet} onChange={(event) => setQuiet(event.target.value)} />
        </label>
        <label>Limit ($)
          <input name="limit" type="number" required min="0.5" max="500" step="any"
            value={limit} onChange={(event) => setLimit(event.target.value)} />
        </label>
      </div>
      {pick && (
        <p>
          <strong>{gpuLabel(pick, picked?.name)}</strong>
          {picked && total > 0 && `, ${money(picked.hour)} an hour, ${money(picked.hour * total / 60)} for ${minutes(total)}`}
          {canRun < total && (
            <span className="runpod-warning"> Your limit turns it off after about {minutes(canRun)}.</span>
          )}
        </p>
      )}

      {!image && (
        <Disclosure title="More settings">
          <div className="runpod-fields">
            <label>Name
              <input name="name" maxLength={60} value={name} onChange={(event) => setName(event.target.value)} />
            </label>
            <label>Context (tokens)
              <input name="context" type="number" required min="2048" max="1048576"
                value={context} onChange={(event) => setContext(event.target.value)} />
            </label>
            {!temporary && (
              <label>Storage (GB)
                <input name="storage" type="number" min="10" max="4000" placeholder="Auto"
                  value={storage} onChange={(event) => setStorage(event.target.value)} />
              </label>
            )}
          </div>
          <label className="block">vLLM settings, one per line
            <textarea name="flags" rows={4} spellCheck={false} value={flags}
              onChange={(event) => setFlags(event.target.value)} />
          </label>
          {pick && (
            <label className="block">Only on {gpuLabel(pick, picked?.name)}
              <textarea name="gpu-flags" rows={2} spellCheck={false} value={gpuFlags}
                onChange={(event) => setTypedFlags({ ...typedFlags, [gpuKey(pick)]: event.target.value })} />
            </label>
          )}
        </Disclosure>
      )}
      {!image && !/--tool[-_]call[-_]parser/.test(`${flags}\n${gpuFlags}`) && model && (
        <p className="runpod-muted">
          No tool call parser is set, so agents can't edit files with this model. The setup chat can find the right one.
        </p>
      )}

      <div className="runpod-actions">
        <button type="submit" className="runpod-primary" data-runpod-quote="" disabled={pending}>
          {pending ? "Checking…" : "See cost"}
        </button>
        {canSave && setup.id && (
          <button type="button" disabled={pending} onClick={() => save(setup.id)}>Save changes</button>
        )}
        {canSave && (
          <button type="button" disabled={pending} onClick={() => save("")}>
            {setup.id ? "Save as new" : "Save setup"}
          </button>
        )}
        <button type="button" disabled={pending} onClick={close}>Cancel</button>
      </div>
      {error && <p className="runpod-error">{error}</p>}
    </form>
  );
}

function GpuRow({ option, temporary, chosen, choose }: {
  option: GpuOption;
  temporary: boolean;
  chosen: boolean;
  choose: () => void;
}) {
  const off = option.temporaryOnly && !temporary;
  return (
    <button type="button" data-runpod-gpu={option.id} data-runpod-count={option.count}
      aria-pressed={chosen} disabled={off || option.fit === "small"} onClick={choose}>
      <span>{gpuLabel(option, option.name)}</span>
      <span>{option.memoryGb} GB</span>
      <span>{money(option.hour)}/h</span>
      <span>{[
        option.fit && fits[option.fit],
        off ? "Temporary only" : stocks[option.stock],
      ].filter(Boolean).join(", ")}</span>
    </button>
  );
}

/** `undefined` leaves it to the setup agent to ask. */
export function KeepChoice({ value, onChange }: {
  value: boolean | undefined;
  onChange: (temporary: boolean | undefined) => void;
}) {
  return (
    <fieldset className="space-y-2">
      <legend>After it turns off</legend>
      <div className="runpod-actions">
        <button type="button" data-runpod-keep="temporary" aria-pressed={value === true}
          onClick={() => onChange(value === true ? undefined : true)}>Temporary run</button>
        <button type="button" data-runpod-keep="storage" aria-pressed={value === false}
          onClick={() => onChange(value === false ? undefined : false)}>Keep the model</button>
      </div>
      <p className="runpod-muted">
        {value === undefined ? "Not sure? The agent will ask."
          : value ? "Nothing is kept and nothing costs money afterwards. Each start downloads the model again."
            : "The model stays on Runpod's storage, paid by the month until you delete it. The next start is quicker."}
      </p>
    </fieldset>
  );
}
