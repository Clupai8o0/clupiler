import { useEffect, useState, useSyncExternalStore } from "react";
import { lookupSessionRefTitle, subscribeSessionRefs } from "../../sessions/model/sessionRefs";
import { runpodForgetKey, runpodSaveKey, type RunpodAsk, type RunpodQuote, type RunpodSnapshot } from "../model/runpodApi";
import { refreshRunpod, runpodView, startRunpod, subscribeRunpod } from "../model/runpodStore";
import { useRunpodAction, useRunpodClock, useRunpodWatch } from "../model/runpodView";
import { CostCard } from "./CostCard";
import { LiveRun } from "./LiveRun";
import { ExtendCard } from "./RunpodAskCard";
import { RunpodBudget, TogetherLimit } from "./RunpodBudget";
import { RunpodSetups, SetupChat } from "./RunpodSetups";
import { Disclosure, RunpodStorage } from "./RunpodStorage";
import "./runpod.css";

type Props = {
  active: boolean;
  projectCwd: string;
  clientProject: boolean;
};

function KeyForm({ close }: { close?: () => void }) {
  const [key, setKey] = useState("");
  const { perform, pending, error } = useRunpodAction();
  return (
    <form className="space-y-2" onSubmit={(event) => {
      event.preventDefault();
      if (key.trim()) {
        void perform(async () => {
          await runpodSaveKey(key.trim());
          setKey("");
          close?.();
        });
      }
    }}>
      <div className="runpod-actions items-end">
        <label className="min-w-0 flex-1">
          Runpod API key
          <input type="password" autoComplete="off" spellCheck={false} required data-runpod-key-input=""
            value={key} disabled={pending} onChange={(event) => setKey(event.target.value)} />
        </label>
        <button type="submit" data-runpod-key-save="" className="runpod-primary" disabled={pending || !key.trim()}>
          {pending ? "Saving…" : "Save"}
        </button>
        {close && <button type="button" disabled={pending} onClick={close}>Cancel</button>}
      </div>
      {error && <p className="runpod-error">{error}</p>}
      <p className="runpod-muted">Kept in your Mac's Keychain. Agents never see it.</p>
    </form>
  );
}

function KeyOptions() {
  const [mode, setMode] = useState<"replace" | "forget">();
  const { perform, pending, error } = useRunpodAction();
  if (mode === "replace") {
    return <KeyForm close={() => setMode(undefined)} />;
  }
  if (mode === "forget") {
    return (
      <>
        <p>Forget the Runpod key on this Mac?</p>
        <div className="runpod-actions">
          <button disabled={pending} onClick={() => perform(runpodForgetKey)}>Forget key</button>
          <button disabled={pending} onClick={() => setMode(undefined)}>Cancel</button>
        </div>
        {error && <p className="runpod-error">{error}</p>}
      </>
    );
  }
  return (
    <div className="runpod-actions">
      <button onClick={() => setMode("replace")}>Replace key</button>
      <button onClick={() => setMode("forget")}>Forget key</button>
    </div>
  );
}

function PageCard({ card, snapshot, active }: {
  card: RunpodQuote | RunpodAsk;
  snapshot: RunpodSnapshot;
  active: boolean;
}) {
  const title = useSyncExternalStore(subscribeSessionRefs, () => card.chat && lookupSessionRefTitle(card.chat));
  const from = title || "From a chat";
  if ("runId" in card) {
    return <ExtendCard ask={card} snapshot={snapshot} active={active} from={from} />;
  }
  return (
    <div className="space-y-2">
      {card.chat && <h3 className="font-semibold">{from}</h3>}
      <CostCard quote={card} snapshot={snapshot} active={active} />
    </div>
  );
}

function Account({ snapshot, active, projectCwd, menuProblems }: {
  snapshot: RunpodSnapshot;
  active: boolean;
  projectCwd: string;
  menuProblems: ReadonlyMap<string, string>;
}) {
  const { runs, quotes, asks, setups, budget, together } = snapshot;
  const { now, spent } = useRunpodClock(snapshot, active, 1000);
  const last = !runs.length && !quotes.length ? snapshot.past[0] : undefined;
  const idle = !quotes.some((quote) => !quote.chat);
  const problems = [...menuProblems].filter(([id]) => !runs.some((run) => run.id === id && run.phase === "ready"));

  return (
    <>
      {(last ? [last] : runs).map((run) => (
        <LiveRun key={run.id} run={run} now={now} spent={spent(run)}
          unsure={Boolean(snapshot.problem)} menuProblem={menuProblems.get(run.id) ?? null} />
      ))}
      {[...asks, ...quotes].map((card) => (
        <PageCard key={card.id} card={card} snapshot={snapshot} active={active} />
      ))}
      {snapshot.problem && <p className="runpod-warning">{snapshot.problem}</p>}
      {problems.map(([id, problem]) => (
        <p key={id} className="runpod-warning">Couldn't update the OpenCode model menu. {problem}</p>
      ))}
      <div className="runpod-limits">
        <RunpodBudget key={budget?.setAt ?? "off"} budget={budget} />
        <TogetherLimit together={together} />
      </div>
      {idle && <SetupChat projectCwd={projectCwd} secondary={!!runs.length || last?.phase === "failed"} />}
      {idle && <RunpodSetups setups={setups} runs={runs} />}
      <div>
        <RunpodStorage snapshot={snapshot} />
        <Disclosure title="Key"><KeyOptions /></Disclosure>
      </div>
    </>
  );
}

export function RunpodView({ active, projectCwd, clientProject }: Props) {
  const { snapshot, error, menuProblems } = useSyncExternalStore(subscribeRunpod, runpodView, runpodView);

  useEffect(startRunpod, []);
  useRunpodWatch(active);
  useEffect(() => {
    if (active && runpodView().snapshot) {
      void refreshRunpod();
    }
  }, [active]);

  return (
    <div className="runpod-view runpod-surface" data-runpod-view="" role="region" aria-label="Runpod">
      <div className="runpod-column">
        {clientProject && (
          <p className="runpod-muted">Client and private projects can't use rented models. Chats there won't see it.</p>
        )}
        {error && (
          <div className="runpod-actions">
            <p className="runpod-error">{error}</p>
            <button onClick={refreshRunpod}>Try again</button>
          </div>
        )}
        {!snapshot ? !error && <p className="runpod-muted">Loading Runpod…</p> : !snapshot.hasKey ? (
          <>
            <header className="space-y-2">
              <h2 className="runpod-title">Runpod</h2>
              <p>Rent a GPU by the minute, run your own model on it, and use it in normal chats. It turns itself off.</p>
            </header>
            <KeyForm />
          </>
        ) : (
          <Account snapshot={snapshot} active={active} projectCwd={projectCwd} menuProblems={menuProblems} />
        )}
      </div>
    </div>
  );
}
