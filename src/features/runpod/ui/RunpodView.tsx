import { useEffect, useState, useSyncExternalStore } from "react";
import { runpodForgetKey, runpodSaveKey, runpodWatch, type RunpodSnapshot } from "../model/runpodApi";
import { refreshRunpod, runpodView, startRunpod, subscribeRunpod } from "../model/runpodStore";
import { isOn, setupSaved, useRunpodAction, useRunpodClock } from "../model/runpodView";
import { CostCard } from "./CostCard";
import { LiveRun } from "./LiveRun";
import { RunpodSetups, SetupChat } from "./RunpodSetups";
import { Disclosure, RunpodStorage } from "./RunpodStorage";
import "./runpod.css";

type Props = {
  active: boolean;
  projectCwd: string;
  clientProject: boolean;
};

async function watch(active: boolean) {
  try {
    await runpodWatch(active);
  } catch {
    if (active) {
      await refreshRunpod();
    }
  }
}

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

function Account({ snapshot, active, projectCwd, menuProblem }: {
  snapshot: RunpodSnapshot;
  active: boolean;
  projectCwd: string;
  menuProblem: string | null;
}) {
  const { run, quote, setups } = snapshot;
  const { now, offset, spent } = useRunpodClock(snapshot, active, 1000);
  const on = isOn(run);
  const idle = !on && !quote;

  return (
    <>
      {run && (on || !quote) && (
        <LiveRun key={run.id} run={run} now={now} spent={spent} selfStopProven={snapshot.selfStopProven}
          unsure={Boolean(snapshot.problem)} menuProblem={menuProblem} />
      )}
      {!on && quote && (
        <CostCard key={quote.id} quote={quote} saved={setupSaved(quote.setup, setups)}
          changed={setups.some(({ id }) => id === quote.setup.id)} offset={offset} />
      )}
      {idle && <SetupChat projectCwd={projectCwd} secondary={run?.phase === "failed"} />}
      {snapshot.problem && <p className="runpod-warning">{snapshot.problem}</p>}
      {menuProblem && run?.phase !== "ready" && (
        <p className="runpod-warning">Couldn't update the OpenCode model menu. {menuProblem}</p>
      )}
      {idle && <RunpodSetups setups={setups} />}
      <div>
        <RunpodStorage snapshot={snapshot} />
        <Disclosure title="Key"><KeyOptions /></Disclosure>
      </div>
    </>
  );
}

export function RunpodView({ active, projectCwd, clientProject }: Props) {
  const { snapshot, error, menuProblem } = useSyncExternalStore(subscribeRunpod, runpodView, runpodView);

  useEffect(() => {
    startRunpod();
    return () => { void watch(false); };
  }, []);
  useEffect(() => {
    void watch(active);
    if (active && runpodView().snapshot) {
      void refreshRunpod();
    }
  }, [active]);

  return (
    <div className="runpod-view" data-runpod-view="" role="region" aria-label="Runpod">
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
          <Account snapshot={snapshot} active={active} projectCwd={projectCwd} menuProblem={menuProblem} />
        )}
      </div>
    </div>
  );
}
