import { useState, useSyncExternalStore } from "react";
import { runpodAnswerAsk, type RunpodAsk, type RunpodQuote, type RunpodSnapshot } from "../model/runpodApi";
import { distinctModelName, modelOn } from "../model/runpodProgress";
import { runpodView, subscribeRunpod } from "../model/runpodStore";
import { gpuLabel, isOn, minutes, money, useCardGuard, useRunpodAction } from "../model/runpodView";
import { QuoteControls } from "./CostCard";
import "./runpod.css";

function ChatQuote({ quote, snapshot }: { quote: RunpodQuote; snapshot: RunpodSnapshot }) {
  const { setup, gpuIndex, readyMinutes: [low, high] } = quote;
  const name = setup.model.split("/").pop();
  const storage = setup.temporary ? "Temporary storage"
    : `Storage ${money(quote.storageMonth)} a month ${quote.volumeId ? "(already there)" : "until you delete it"}`;
  return (
    <section className="runpod-ask" data-runpod-cost={quote.id} data-runpod-chat={quote.chat} aria-label="Runpod cost">
      <div>
        <h3 className="font-semibold">{modelOn(snapshot.runs, setup) ? name : `Start ${name} for up to ${money(quote.limitUsd)}?`}</h3>
        <p className="runpod-muted">
          {gpuLabel(setup.gpus[gpuIndex], quote.gpuName)} · {money(quote.gpuHour + quote.diskHour)} an hour · Ready in {low} to {high} min
        </p>
        <p className="runpod-muted">
          Turns off after {minutes(setup.quietMinutes)} without use, {minutes(setup.maxMinutes)} at most · {storage}
        </p>
        {quote.warnings.map((warning) => <p className="runpod-warning" key={warning}>{warning}</p>)}
      </div>
      <QuoteControls quote={quote} snapshot={snapshot} />
    </section>
  );
}

export function ExtendCard({ ask, snapshot, active, from }: {
  ask: RunpodAsk;
  snapshot: RunpodSnapshot;
  active?: boolean;
  from?: string;
}) {
  const run = snapshot.runs.find((item) => item.id === ask.runId) ?? null;
  const { armed, expired } = useCardGuard(ask.expiresAt, snapshot, active);
  const { pending, error, perform } = useRunpodAction();
  const [answered, setAnswered] = useState(false);
  if (!isOn(run) || run.stopWanted || run.phase === "stopping" || answered || expired()) {
    return null;
  }
  const busy = !armed || pending;
  const time = minutes(ask.addMinutes);
  const model = distinctModelName(run, snapshot.runs);
  const limit = money(ask.limitUsd);
  function answer(yes: boolean) {
    if (busy || expired()) {
      return;
    }
    void perform(async () => {
      await runpodAnswerAsk(ask.runId, ask.id, yes);
      setAnswered(true);
    });
  }
  return (
    <section className="runpod-ask" data-runpod-ask={ask.id} data-runpod-chat={ask.chat} aria-label="Runpod request">
      {from && <p className="runpod-muted">{from}</p>}
      <h3 className="font-semibold">
        {ask.addMinutes ? `Give ${model} ${time} more, up to ${limit}?` : `Raise the limit for ${model} to ${limit}?`}
      </h3>
      {error && <p role="alert" className="runpod-error">{error}</p>}
      <div className="runpod-actions">
        <button type="button" data-runpod-yes="" className="runpod-primary" disabled={busy} onClick={() => answer(true)}>
          {ask.addMinutes ? `Give ${time} more` : `Raise to ${limit}`}
        </button>
        <button type="button" data-runpod-no="" disabled={busy} onClick={() => answer(false)}>No</button>
      </div>
    </section>
  );
}

/** Only the window's snapshot supplies the terms. Messages never create controls. */
export function RunpodAskCard({ chat }: { chat: string }) {
  const { snapshot } = useSyncExternalStore(subscribeRunpod, runpodView, runpodView);
  if (!snapshot?.hasKey) {
    return null;
  }
  const quote = snapshot.quotes.find((item) => item.chat === chat);
  const asks = snapshot.asks.filter((item) => item.chat === chat);
  return (
    <div className="runpod-surface runpod-chat-cards" onMouseDown={(event) => {
      if ((event.target as Element).closest("button")) {
        event.preventDefault();
      }
    }}>
      {quote && <ChatQuote key={quote.id} quote={quote} snapshot={snapshot} />}
      {asks.map((ask) => <ExtendCard key={ask.id} ask={ask} snapshot={snapshot} />)}
    </div>
  );
}
