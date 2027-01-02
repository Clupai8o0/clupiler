import { useState } from "react";
import {
  runpodDropQuote, runpodQuote, runpodSaveSetup, runpodStart, type RunpodQuote, type RunpodSnapshot,
} from "../model/runpodApi";
import { openRunpodDetails, showStartedRun } from "../model/runpodProgressView";
import { startProblem } from "../model/runpodProgress";
import { gpuLabel, minutes, money, setupSaved, useCardGuard, useRunpodAction } from "../model/runpodView";
import { SetupForm } from "./SetupForm";

type Props = {
  quote: RunpodQuote;
  snapshot: RunpodSnapshot;
  active?: boolean;
};

export function CostCard({ quote, snapshot, active }: Props) {
  const { setup, gpuIndex, readyMinutes, limitUsd } = quote;
  const gpu = setup.gpus[gpuIndex];
  const duration = minutes(setup.maxMinutes);
  const [changing, setChanging] = useState(false);

  if (changing) {
    return (
      <section className="space-y-4" aria-label="Change the setup">
        <h2 className="runpod-title">Change the setup</h2>
        <SetupForm setup={setup} gpuIndex={gpuIndex} chat={quote.chat} canSave={false} close={() => setChanging(false)} />
      </section>
    );
  }
  return (
    <section className="runpod-card" data-runpod-card={quote.id} data-runpod-chat={quote.chat ?? undefined} aria-label="Cost">
      <header>
        <h2 className="runpod-title">
          About {money(quote.estimateUsd)}{" "}
          <span className="runpod-subtitle">for up to {duration}</span>
        </h2>
        <p className="runpod-muted mt-1">
          {setup.kind === "image" ? `${setup.model.split("/").pop()} (pictures)` : setup.model}
        </p>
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
      </div>
      <QuoteControls quote={quote} snapshot={snapshot} active={active} change={() => setChanging(true)} />
    </section>
  );
}

/** The page, details dialog and chat always start the very same priced card. */
export function QuoteControls({ quote, snapshot, active, change }: Props & { change?: () => void }) {
  const { setup, gpuIndex, limitUsd } = quote;
  const { pending, error, perform } = useRunpodAction();
  const [starting, setStarting] = useState(false);
  const [savedHere, setSavedHere] = useState(false);
  const guard = useCardGuard(quote.expiresAt, snapshot, active);
  const busy = !guard.armed || starting || pending;
  const expired = guard.expired();
  const blocked = startProblem(snapshot, quote);
  const alreadyOn = blocked === "Already on";
  const saved = change && setupSaved(setup, snapshot.setups);
  const changed = snapshot.setups.some(({ id }) => id === setup.id);
  const check = (index: number) => perform(() => runpodQuote(setup, index, quote.chat));

  function start() {
    if (busy || blocked || guard.expired()) {
      return;
    }
    void perform(async () => {
      setStarting(true);
      try {
        // Rust checks the live price and refuses a rise. Never re-quote and
        // start on the same click, even when the old card just expired.
        await runpodStart(quote.id);
        showStartedRun(quote.id);
      } catch (cause) {
        setStarting(false);
        throw cause;
      }
    });
  }

  return (
    <>
      {error && <p className="runpod-error">{error}</p>}
      {expired && <p className="runpod-warning">This price is old</p>}
      {alreadyOn ? <p data-runpod-already-on="">Already on</p> :
        blocked && <p className="runpod-muted">{blocked}</p>}
      <div className="runpod-actions">
        {(expired || error) && (
          <button type="button" className={expired ? "runpod-primary" : undefined}
            data-runpod-quote="" disabled={busy} onClick={() => check(gpuIndex)}>
            Check the price again
          </button>
        )}
        {!alreadyOn && (
          <button type="button" className={expired ? undefined : "runpod-primary"} data-runpod-start=""
            disabled={busy || expired || !!blocked} onClick={start}>
            {starting ? "Starting…" : `Start for up to ${money(limitUsd)}`}
          </button>
        )}
        {change && <button type="button" data-runpod-change="" disabled={busy} onClick={change}>Change</button>}
        <button type="button" data-runpod-dismiss="" disabled={busy}
          onClick={() => perform(() => runpodDropQuote(quote.id))}>Not now</button>
        {!change && quote.chat && (
          <button type="button" data-runpod-details="" className="runpod-link" disabled={busy}
            aria-haspopup="dialog" onClick={() => openRunpodDetails(quote.chat!)}>See all details</button>
        )}
        {change && !saved && !savedHere && (
          <button type="button" disabled={busy} onClick={() => perform(async () => {
            await runpodSaveSetup(setup);
            setSavedHere(true);
          })}>{changed ? "Save changes" : "Save setup"}</button>
        )}
      </div>
      {change && setup.gpus.length > 1 && (
        <div className="runpod-actions">
          {setup.gpus.map((choice, index) => index !== gpuIndex && (
            <button type="button" key={index} className="runpod-link" disabled={busy} onClick={() => check(index)}>
              Try {gpuLabel(choice)} instead
            </button>
          ))}
        </div>
      )}
    </>
  );
}
