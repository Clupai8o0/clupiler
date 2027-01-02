import { openUrl } from "@tauri-apps/plugin-opener";
import { useState } from "react";
import {
  runpodQueue, runpodQuote, runpodRetryGpu, runpodStop, type RunpodRun,
} from "../model/runpodApi";
import { keepForReplacement } from "../model/runpodProgressView";
import {
  gpuLabel, isOn, minutes, money, offText, percent, stageText, stopText, useRunpodAction,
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

function Readings({ run, menuProblem }: Pick<Props, "run" | "menuProblem">) {
  const { live } = run;
  const image = run.quote.setup.kind === "image";
  return (
    <div className="space-y-2">
      {image ? (
        <ComfyUI url={run.localUrl} />
      ) : (
        <>
          {menuProblem ? (
            <p role="alert" className="runpod-warning">Couldn't add the model to OpenCode. {menuProblem}</p>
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

type Props = {
  run: RunpodRun;
  now: number;
  spent: number;
  /** Runpod can't be read right now, so what is on there is not certain. */
  unsure: boolean;
  menuProblem: string | null;
  onOpenChat: (chat: string) => void;
};

export function LiveRun({ run, now, spent, unsure, menuProblem, onOpenChat }: Props) {
  const { quote, id, selfStopProven } = run;
  const [alternative, setAlternative] = useState<number>();
  const [stopSent, setStopSent] = useState<{ alternative?: number }>();
  const stop = useRunpodAction();
  const { pending, error, perform } = useRunpodAction();

  async function checkPrice(index: number) {
    if (quote.chat) {
      await runpodQuote(quote.setup, index, quote.chat);
      onOpenChat(quote.chat);
      keepForReplacement(id, false);
    }
  }

  function turnOff(index?: number) {
    void stop.perform(async () => {
      if (index !== undefined) {
        keepForReplacement(id, true);
      }
      try {
        await runpodStop(id);
      } catch (cause) {
        keepForReplacement(id, false);
        throw cause;
      }
      setStopSent({ alternative: index });
      if (index !== undefined) {
        await checkPrice(index);
      }
    });
  }

  const problem = stop.error || error;
  const retry = stopSent?.alternative;
  const replacement = retry !== undefined && (
    stop.pending ? <p className="runpod-muted">Checking the price…</p> :
      stop.error && <button type="button" data-runpod-quote=""
        onClick={() => stop.perform(() => checkPrice(retry))}>Check the price again</button>
  );
  if (!isOn(run)) {
    return (
      <section className="space-y-3" data-runpod-phase={run.phase}>
        {run.phase === "failed" ? (
          <>
            <h2 className="runpod-title">{stageText(run.phase)}</h2>
            {run.note && <p role="alert">{run.note}</p>}
            {run.log && (
              <details>
                <summary>Run log</summary>
                <pre>{run.log}</pre>
              </details>
            )}
            {quote.chat && retry === undefined && (
              <button type="button" data-runpod-quote="" disabled={pending}
                onClick={() => perform(() => checkPrice(quote.gpuIndex))}>
                See cost again
              </button>
            )}
          </>
        ) : <p>{stopText(run)}</p>}
        {problem && <p role="alert" className="runpod-error">{problem}</p>}
        {replacement}
      </section>
    );
  }

  const phase = stop.pending || stopSent || run.stopWanted ? "stopping" : run.phase;
  const stopping = phase === "stopping";
  return (
    <section className="runpod-card" data-runpod-run={id} data-runpod-phase={phase}>
      <header className="space-y-2">
        <p className="font-semibold">{quote.setup.model}</p>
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
              <button type="button" data-runpod-queue="" disabled={pending} onClick={() => perform(() => runpodQueue(id))}>
                Wait in Runpod's queue
              </button>
            )}
            <button type="button" data-runpod-retry="" disabled={pending} onClick={() => perform(() => runpodRetryGpu(id))}>
              Try again
            </button>
            {quote.chat && quote.setup.gpus.map((gpu, index) => index !== quote.gpuIndex && (
              alternative === index ? (
                <button type="button" key={index} disabled={pending} onClick={() => turnOff(index)}>
                  Stop, then see the cost of {gpuLabel(gpu)}
                </button>
              ) : (
                <button type="button" key={index} disabled={pending} onClick={() => setAlternative(index)}>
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
        {phase === "ready" && <p className="runpod-muted">Need longer? Say so in the chat.</p>}
      </div>
      {problem && <p role="alert" className="runpod-error">{problem}</p>}
      {replacement}
      {phase === "ready" && <Readings run={run} menuProblem={menuProblem} />}
    </section>
  );
}
