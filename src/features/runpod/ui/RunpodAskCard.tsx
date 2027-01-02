import { openUrl } from "@tauri-apps/plugin-opener";
import { useId, useRef, useState, useSyncExternalStore } from "react";
import {
  runpodAnswerAsk, runpodDropQuote, runpodQuote, runpodSaveKey, runpodStart,
  type RunpodAsk, type RunpodQuote, type RunpodSnapshot,
} from "../model/runpodApi";
import { tellRunpodChat } from "../model/runpodNotices";
import { distinctModelName, startProblem } from "../model/runpodProgress";
import { showStartedRun } from "../model/runpodProgressView";
import { runpodView, subscribeRunpod } from "../model/runpodStore";
import { gpuLabel, isOn, minutes, money, useCardGuard, useRunpodAction } from "../model/runpodView";
import "./runpod.css";

type CardGuard = ReturnType<typeof useCardGuard>;

function ChatQuote({ quote, snapshot, guard }: {
  quote: RunpodQuote;
  snapshot: RunpodSnapshot;
  guard: CardGuard;
}) {
  const { setup, gpuIndex, readyMinutes: [low, high] } = quote;
  const name = setup.model.split("/").pop();
  const action = setup.kind === "image" ? "Make pictures with" : "Run";
  const { pending, error, perform } = useRunpodAction();
  const [starting, setStarting] = useState(false);
  const busy = !guard.armed || starting || pending;
  const expired = guard.expired(quote);
  const blocked = startProblem(snapshot, quote);
  const alreadyOn = blocked === "Already on";

  function start() {
    if (busy || blocked || guard.expired(quote)) {
      return;
    }
    void perform(async () => {
      setStarting(true);
      try {
        // Rust checks the live price and refuses a rise. A fresh price needs its own click.
        await runpodStart(quote.id);
        showStartedRun(quote.id);
      } catch (cause) {
        setStarting(false);
        throw cause;
      }
    });
  }

  return (
    <section className="runpod-ask" data-runpod-cost={quote.id} data-runpod-chat={quote.chat} aria-label="Runpod cost">
      <div>
        <h3 className="font-semibold">{alreadyOn ? name : `${action} ${name} for up to ${money(quote.limitUsd)}?`}</h3>
        <p className="runpod-muted">
          About {money(quote.estimateUsd)} for up to {minutes(setup.maxMinutes)} · ready in {low} to {high} min
        </p>
        <p className="runpod-muted">
          {gpuLabel(setup.gpus[gpuIndex], quote.gpuName)} · turns off after {minutes(setup.quietMinutes)} without use
        </p>
        {!setup.temporary && !quote.volumeId && (
          <p className="runpod-muted">Keeps the model stored for {money(quote.storageMonth)} a month until you delete it</p>
        )}
        {quote.warnings.map((warning) => <p className="runpod-warning" key={warning}>{warning}</p>)}
      </div>
      {error && <p role="alert" className="runpod-error">{error}</p>}
      {expired && <p className="runpod-warning">This price is old</p>}
      {alreadyOn ? <p data-runpod-already-on="">Already on</p> :
        blocked && <p className="runpod-muted">{blocked}</p>}
      <div className="runpod-actions">
        {(expired || error) && (
          <button type="button" className={expired ? "runpod-primary" : undefined}
            data-runpod-quote="" disabled={busy} onClick={() => perform(() => runpodQuote(setup, gpuIndex, quote.chat))}>
            Check the price again
          </button>
        )}
        {!alreadyOn && (
          <button type="button" className={expired ? undefined : "runpod-primary"} data-runpod-start=""
            disabled={busy || expired || !!blocked} onClick={start}>
            {starting ? "Starting…" : "Start"}
          </button>
        )}
        <button type="button" data-runpod-dismiss="" disabled={busy}
          onClick={() => perform(() => runpodDropQuote(quote.id))}>No</button>
      </div>
    </section>
  );
}

function requestText(ask: RunpodAsk, snapshot: RunpodSnapshot) {
  const limit = money(ask.limitUsd);
  switch (ask.kind) {
    case "key":
      return {
        title: snapshot.hasKey ? "Replace your Runpod key" : "Add your Runpod key",
        yes: "Save", no: "Not now",
        notice: "The Runpod key is saved. Carry on.",
      };
    case "budget":
      return {
        title: `Let agents spend up to ${limit} without asking?`,
        detail: "For every chat, until it is used up. Say so in a chat to turn it off.",
        yes: `Yes, up to ${limit}`,
        notice: `You can spend up to ${limit} on Runpod now. Carry on.`,
      };
    case "together":
      return {
        title: `Raise the limit for all GPUs together to ${limit}?`,
        detail: `It is ${money(snapshot.together.limitUsd)} now.`,
        yes: `Raise to ${limit}`,
        notice: `The limit for all GPUs together is ${limit} now. Carry on.`,
      };
    case "delete": {
      if (!ask.volume) {
        return null;
      }
      const { name, models, monthUsd } = ask.volume;
      const names = models.map((model) => model.split("@")[0]).join(", ");
      return {
        title: `Delete ${name}?`,
        detail: `${names ? names + " · saves" : "Saves"} ${money(monthUsd)} a month. It is downloaded again next time.`,
        yes: "Delete", no: "Keep",
        notice: `${name} is deleted.`,
      };
    }
    case "forget":
      return {
        title: "Forget the Runpod key on this Mac?",
        yes: "Forget", no: "Keep",
        notice: "The Runpod key is gone from this Mac.",
      };
    case "extend": {
      const run = snapshot.runs.find((item) => item.id === ask.runId) ?? null;
      if (!isOn(run) || run.stopWanted || run.phase === "stopping") {
        return null;
      }
      const time = minutes(ask.addMinutes);
      const model = distinctModelName(run, snapshot.runs);
      return {
        title: ask.addMinutes ? `Give ${model} ${time} more, up to ${limit}?` : `Raise the limit for ${model} to ${limit}?`,
        yes: ask.addMinutes ? `Give ${time} more` : `Raise to ${limit}`,
      };
    }
  }
}

function ChatRequest({ ask, text, guard }: {
  ask: RunpodAsk;
  text: NonNullable<ReturnType<typeof requestText>>;
  guard: CardGuard;
}) {
  const { pending, error, perform } = useRunpodAction();
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [hasValue, setHasValue] = useState(false);
  const key = ask.kind === "key";
  const busy = !guard.armed || pending;

  function answer(yes: boolean) {
    if (busy || guard.expired(ask)) {
      return;
    }
    void perform(async () => {
      if (key && yes) {
        const field = input.current;
        if (!field?.value.trim()) {
          return;
        }
        await runpodSaveKey(field.value.trim());
        field.value = "";
      } else {
        await runpodAnswerAsk(ask.id, yes);
      }
      guard.dismiss(ask.id);
      if (yes && text.notice) {
        void tellRunpodChat(ask.chat, text.notice);
      }
    });
  }

  return (
    <section className="runpod-ask" data-runpod-ask={ask.id} data-runpod-ask-kind={ask.kind}
      data-runpod-chat={ask.chat} aria-label="Runpod request">
      <div>
        <h3 className="font-semibold">{key ? <label htmlFor={inputId}>{text.title}</label> : text.title}</h3>
        {text.detail && <p className="runpod-muted">{text.detail}</p>}
      </div>
      {key && (
        <>
          <input id={inputId} ref={input} type="password" data-runpod-key-input="" autoComplete="off"
            spellCheck={false} readOnly={pending} onChange={(event) => setHasValue(!!event.target.value.trim())}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                if (!event.repeat) {
                  answer(true);
                }
              }
            }} />
          <p className="runpod-muted">
            Kept in your Mac's Keychain. Agents never see it.{" "}
            <button type="button" className="runpod-link" disabled={busy}
              onClick={() => perform(() => openUrl("https://www.runpod.io/console/user/settings"))}>Get a key</button>
          </p>
        </>
      )}
      {error && <p role="alert" className="runpod-error">{error}</p>}
      <div className="runpod-actions">
        <button type="button" data-runpod-yes="" data-runpod-key-save={key ? "" : undefined}
          className="runpod-primary" disabled={busy || (key && !hasValue)} onClick={() => answer(true)}>
          {text.yes}
        </button>
        <button type="button" data-runpod-no="" disabled={busy} onClick={() => answer(false)}>{text.no ?? "No"}</button>
      </div>
    </section>
  );
}

/** Only the window's snapshot supplies the terms. Messages never create controls. */
export function RunpodAskCard({ chat }: { chat: string }) {
  const { snapshot } = useSyncExternalStore(subscribeRunpod, runpodView, runpodView);
  return snapshot && <ChatCards chat={chat} snapshot={snapshot} />;
}

function ChatCards({ chat, snapshot }: { chat: string; snapshot: RunpodSnapshot }) {
  const quote = snapshot.quotes.find((item) => item.chat === chat);
  const asks = snapshot.asks.flatMap((ask) => {
    const text = ask.chat === chat && requestText(ask, snapshot);
    return text ? [{ ...ask, text }] : [];
  });
  const guard = useCardGuard(snapshot, quote, asks);
  return (
    <div className="runpod-surface runpod-chat-cards" onMouseDown={(event) => {
      if ((event.target as Element).closest("button")) {
        event.preventDefault();
      }
    }}>
      {quote && <ChatQuote key={quote.id} quote={quote} snapshot={snapshot} guard={guard} />}
      {guard.visible.map((ask) => <ChatRequest key={ask.id} ask={ask} text={ask.text} guard={guard} />)}
    </div>
  );
}
