import { useState } from "react";
import {
  runpodDropQuote, runpodQuote, runpodSaveSetup, runpodStart, type RunpodQuote,
} from "../model/runpodApi";
import { gpuLabel, minutes, money, useRunpodAction } from "../model/runpodView";
import { SetupForm } from "./SetupForm";

type Props = {
  quote: RunpodQuote;
  saved: boolean;
  /** A saved setup has this id, with other settings. */
  changed: boolean;
  offset: number;
};

export function CostCard({ quote, saved, changed, offset }: Props) {
  const { setup, gpuIndex, readyMinutes, limitUsd } = quote;
  const gpu = setup.gpus[gpuIndex];
  const duration = minutes(setup.maxMinutes);
  const { pending, error, perform } = useRunpodAction();
  const [starting, setStarting] = useState(false);
  const [savedHere, setSavedHere] = useState(false);
  const [changing, setChanging] = useState(false);
  const busy = starting || pending;
  const expired = Date.now() / 1000 - offset >= quote.expiresAt;
  const check = (index: number) => perform(() => runpodQuote(setup, index, quote.chat));

  function start() {
    if (busy || Date.now() / 1000 - offset >= quote.expiresAt) {
      return;
    }
    void perform(async () => {
      setStarting(true);
      try {
        await runpodStart(quote.id);
      } catch (cause) {
        setStarting(false);
        throw cause;
      }
    });
  }

  if (changing) {
    return (
      <section className="space-y-4" aria-label="Change the setup">
        <h2 className="runpod-title">Change the setup</h2>
        <SetupForm setup={setup} gpuIndex={gpuIndex} chat={quote.chat} canSave={false} close={() => setChanging(false)} />
      </section>
    );
  }
  return (
    <section className="runpod-card" data-runpod-card="" aria-label="Cost">
      <header>
        <h2 className="runpod-title">
          About {money(quote.estimateUsd)}{" "}
          <span className="runpod-subtitle">for up to {duration}</span>
        </h2>
        <p className="runpod-muted mt-1">{setup.model}</p>
      </header>
      <dl className="runpod-prices">
        <dt>GPU</dt>
        <dd>{gpuLabel(gpu, quote.gpuName)}, {gpu.count * quote.gpuMemoryGb} GB</dd>
        <dt>Price</dt>
        <dd>{money(quote.gpuHour + quote.diskHour)} an hour</dd>
        {quote.needsDownload && (
          <>
            <dt>Download</dt>
            <dd>
              {setup.temporary ? "On the GPU itself, inside the price above"
                : `${money(quote.downloadHour)} an hour on a small machine, before the GPU`}
            </dd>
          </>
        )}
        <dt>Storage</dt>
        <dd>{setup.temporary ? "Nothing kept, nothing to pay afterwards"
          : quote.volumeId ? "Already there" : `${money(quote.storageMonth)} a month until you delete it`}</dd>
        <dt>Ready in</dt>
        <dd>
          {readyMinutes[0]} to {readyMinutes[1]} min{quote.needsDownload && ", downloads the model first"}
        </dd>
        <dt>Turns off</dt>
        <dd>after {setup.quietMinutes} min without use, {duration} at most</dd>
        <dt>Limit</dt>
        <dd>{money(limitUsd)}, then it turns off</dd>
        <dt>Where</dt>
        <dd>{quote.dataCenter || "Wherever Runpod has the GPU"}</dd>
      </dl>
      <div className="space-y-2">
        {quote.warnings.map((warning) => <p className="runpod-warning" key={warning}>{warning}</p>)}
        <p className="runpod-muted">If this Mac goes offline, Runpod still turns it off on time.</p>
        {error && <p className="runpod-error">{error}</p>}
        {expired && <p className="runpod-warning">This price is old</p>}
      </div>
      <div className="runpod-actions">
        {(expired || error) && (
          <button className={expired ? "runpod-primary" : undefined}
            data-runpod-quote="" disabled={busy} onClick={() => check(gpuIndex)}>
            Check the price again
          </button>
        )}
        <button type="button" className={expired ? undefined : "runpod-primary"} data-runpod-start=""
          disabled={busy || expired} onClick={start}>
          {starting ? "Starting…" : `Start for up to ${money(limitUsd)}`}
        </button>
        <button data-runpod-change="" disabled={busy} onClick={() => setChanging(true)}>Change</button>
        <button disabled={busy} onClick={() => perform(runpodDropQuote)}>Not now</button>
        {!saved && !savedHere && (
          <button disabled={busy} onClick={() => perform(async () => {
            await runpodSaveSetup(setup);
            setSavedHere(true);
          })}>{changed ? "Save changes" : "Save setup"}</button>
        )}
      </div>
      {setup.gpus.length > 1 && (
        <div className="runpod-actions">
          {setup.gpus.map((choice, index) => index !== gpuIndex && (
            <button key={index} className="runpod-link" disabled={busy} onClick={() => check(index)}>
              Try {gpuLabel(choice)} instead
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
