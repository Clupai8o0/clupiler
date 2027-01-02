import { openUrl } from "@tauri-apps/plugin-opener";
import { useState } from "react";
import {
  runpodExtend, runpodQueue, runpodQuote, runpodRetryGpu, runpodStop, type RunpodRun,
} from "../model/runpodApi";
import {
  gpuLabel, isOn, minutes, money, offText, percent, stageText, stopText, useRunpodAction, validLimit,
} from "../model/runpodView";
import { RunProgress } from "./RunProgress";

function Bar({ fraction }: { fraction: number }) {
  return (
    <div aria-hidden="true" className="runpod-bar">
      <div style={{ width: percent(fraction) }} />
    </div>
  );
}

function ComfyUI({ url }: { url: string | null }) {
  const { perform, pending, error } = useRunpodAction();
  const local = url && /^http:\/\/127\.0\.0\.1:\d+\/?$/.test(url) ? url : null;
  return (
    <>
      <button type="button" data-runpod-comfy="" disabled={!local || pending}
        onClick={() => local && perform(() => openUrl(local))}>Open ComfyUI</button>
      <p className="runpod-muted">Pictures you make there go away with the GPU. Save the ones you want.</p>
      {error && <p role="alert" className="runpod-error">{error}</p>}
    </>
  );
}

function Readings({ run, menuProblem, localUrl }: Pick<Props, "run" | "menuProblem" | "localUrl">) {
  const { live } = run;
  const image = run.quote.setup.kind === "image";
  return (
    <div className="space-y-2">
      {image ? (
        <ComfyUI url={localUrl} />
      ) : (
        <>
          <p className="font-semibold">{run.quote.setup.model}</p>
          {menuProblem ? (
            <p className="runpod-warning">Couldn't add the model to OpenCode. {menuProblem}</p>
          ) : (
            <p>Pick it in the model menu under OpenCode</p>
          )}
        </>
      )}
      {!live.linked ? <p className="runpod-warning">Reconnecting</p> : (
        <>
          <div className="runpod-stats">
            {!image && <span>{Number(live.tokensPerSecond.toFixed(1))} tokens per second</span>}
            <span>{live.running} running</span>
            <span>{live.waiting} waiting</span>
          </div>
          {live.gpuUse.map((use, index) => (
            <div className="runpod-gpu" key={index}>
              <span>GPU {index + 1}</span>
              <Bar fraction={use / 100} />
              <span>{use}% in use</span>
              {live.gpuMemory[index] != null && <span>{live.gpuMemory[index]}% memory</span>}
            </div>
          ))}
          {!image && live.cacheUse !== null && <p>Conversation memory {percent(live.cacheUse)}</p>}
        </>
      )}
    </div>
  );
}

function AddTime({ run, close }: { run: RunpodRun; close: () => void }) {
  const [extra, setExtra] = useState(60);
  const [amount, setAmount] = useState(String(run.limitUsd));
  const { perform, error, pending } = useRunpodAction();
  const limit = Number(amount);
  const valid = validLimit(limit, run.limitUsd);
  const change = limit > run.limitUsd
    ? ` and raise the limit to ${money(limit)}` : `, limit stays ${money(run.limitUsd)}`;

  return (
    <div className="space-y-3" role="group" aria-label="Add time">
      <div className="runpod-actions">
        {[30, 60, 120].map((value) => (
          <button key={value} aria-pressed={extra === value} disabled={pending} onClick={() => setExtra(value)}>
            +{minutes(value)}
          </button>
        ))}
        <label className="runpod-amount">
          Limit ($)
          <input type="number" min={run.limitUsd} max={500} step="0.01" value={amount}
            onChange={(event) => setAmount(event.target.value)} disabled={pending} />
        </label>
      </div>
      {!valid && <p className="runpod-error">Enter an amount from {money(run.limitUsd)} to $500.00 in dollars and cents.</p>}
      <div className="runpod-actions">
        <button className="runpod-primary" data-runpod-extend="" disabled={pending || !valid}
          onClick={() => perform(async () => {
            await runpodExtend(run.id, extra, limit);
            close();
          })}>
          Add {minutes(extra)}{change}
        </button>
        <button disabled={pending} onClick={close}>Cancel</button>
      </div>
      {error && <p className="runpod-error">{error}</p>}
    </div>
  );
}

type Props = {
  run: RunpodRun;
  now: number;
  spent: number;
  selfStopProven: boolean;
  /** Runpod can't be read right now, so what is on there is not certain. */
  unsure: boolean;
  menuProblem: string | null;
  localUrl: string | null;
};

export function LiveRun({ run, now, spent, selfStopProven, unsure, menuProblem, localUrl }: Props) {
  const { quote, id } = run;
  const [adding, setAdding] = useState(false);
  const [alternative, setAlternative] = useState<number>();
  const [stopSent, setStopSent] = useState(false);
  const stop = useRunpodAction();
  const { pending, error, perform } = useRunpodAction();

  function turnOff(index?: number) {
    void stop.perform(async () => {
      await runpodStop(id);
      setStopSent(true);
      if (index !== undefined) {
        await runpodQuote(quote.setup, index, quote.chat);
      }
    });
  }

  const problem = stop.error || error;
  if (!isOn(run)) {
    return (
      <section className="space-y-3" data-runpod-phase={run.phase}>
        {run.phase === "failed" ? (
          <>
            <h2 className="runpod-title">{stageText(run.phase)}</h2>
            {run.note && <p>{run.note}</p>}
            {run.log && (
              <details>
                <summary>Run log</summary>
                <pre>{run.log}</pre>
              </details>
            )}
            <button data-runpod-quote="" disabled={pending}
              onClick={() => perform(() => runpodQuote(quote.setup, quote.gpuIndex, quote.chat))}>
              See cost again
            </button>
          </>
        ) : <p>{stopText(run)}</p>}
        {problem && <p className="runpod-error">{problem}</p>}
      </section>
    );
  }

  const phase = stop.pending || stopSent ? "stopping" : run.phase;
  const stopping = phase === "stopping";
  return (
    <section className="runpod-card" data-runpod-phase={phase}>
      <header className="space-y-2">
        <RunProgress run={phase === run.phase ? run : { ...run, phase }} now={now} />
        {run.note && <p className="runpod-muted">{run.note}</p>}
      </header>

      <div className="space-y-2">
        <p>Spent <strong>{money(spent)}</strong> of {money(run.limitUsd)}</p>
        <Bar fraction={spent / run.limitUsd} />
        {phase === "noStock" || phase === "queued" ? (
          // With a note, Runpod has not confirmed the place yet, so this is not certain.
          !unsure && !(phase === "queued" && run.note) && (
            <p className="runpod-muted">No GPU is on, so none is being paid for.</p>
          )
        ) : (
          <div className="runpod-stats">
            <span>On for {minutes((now - run.startedAt) / 60)}</span>
            {!stopping && <span>{offText(run, now)}</span>}
          </div>
        )}
      </div>

      {phase === "ready" && <Readings run={run} menuProblem={menuProblem} localUrl={localUrl} />}
      {phase === "noStock" && (
        <div className="space-y-2">
          {!selfStopProven && (
            <p className="runpod-muted">The queue is offered after the first download has shown that a pod can turn itself off.</p>
          )}
          {selfStopProven && (
            <p className="runpod-muted">From the queue, the pod sets its own shut-off time. If it loses its network while this Mac is off too, it stays on until one of them is back.</p>
          )}
          <div className="runpod-actions">
            {selfStopProven && (
              <button data-runpod-queue="" disabled={pending} onClick={() => perform(() => runpodQueue(id))}>
                Wait in Runpod's queue
              </button>
            )}
            <button data-runpod-retry="" disabled={pending} onClick={() => perform(() => runpodRetryGpu(id))}>
              Try again
            </button>
            {quote.setup.gpus.map((gpu, index) => index !== quote.gpuIndex && (
              alternative === index ? (
                <button key={index} disabled={pending} onClick={() => turnOff(index)}>
                  Stop, then see the cost of {gpuLabel(gpu)}
                </button>
              ) : (
                <button key={index} disabled={pending} onClick={() => setAlternative(index)}>
                  Try {gpuLabel(gpu)} instead
                </button>
              )
            ))}
          </div>
        </div>
      )}
      <div className="runpod-actions">
        <button type="button" className="runpod-primary" data-runpod-stop="" disabled={stopping}
          onClick={() => turnOff()}>Stop now</button>
        {!stopping && phase !== "queued" && phase !== "noStock" && !adding && (
          <button onClick={() => setAdding(true)}>Add time</button>
        )}
      </div>
      {!stopping && adding && <AddTime key={run.limitUsd} run={run} close={() => setAdding(false)} />}
      {problem && <p className="runpod-error">{problem}</p>}
    </section>
  );
}
