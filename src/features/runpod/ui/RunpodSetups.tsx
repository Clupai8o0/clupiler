import { useState } from "react";
import { useSetupAgents } from "../../onboarding/ui/useSetupAgents";
import { harnessTitle, type HarnessId } from "../../sessions/model/session";
import { runpodQuote, runpodRemoveSetup, runpodSaveSetup, type RunpodSetup } from "../model/runpodApi";
import { gpuLabel, money, useRunpodAction, validLimit } from "../model/runpodView";
import { requestRunpodChat } from "../model/setupChat";

export function SetupChat({ projectCwd, secondary }: { projectCwd: string; secondary: boolean }) {
  const [agent, setAgent] = useState<HarnessId>();
  const { installed } = useSetupAgents(projectCwd, "", agent ?? "codex");
  const agents = installed.filter(({ signIn, blocked }) => signIn === "in" && !blocked);
  const selected = agents.find(({ harness }) => harness === agent)?.harness;

  return (
    <section className="space-y-3">
      <h2 className={secondary ? "font-semibold" : "runpod-title"}>Set up with an agent</h2>
      <div className="runpod-actions">
        <span className="runpod-select">
          <select aria-label="Setup agent" value={selected ?? ""}
            onChange={(event) => setAgent(agents.find(({ harness }) => harness === event.target.value)?.harness)}>
            <option value="">Auto (by usage left)</option>
            {agents.map(({ harness }) => <option key={harness} value={harness}>{harnessTitle(harness)}</option>)}
          </select>
        </span>
        <button className="runpod-primary" onClick={() => requestRunpodChat(selected ? { harness: selected } : {})}>
          Start setup chat
        </button>
      </div>
    </section>
  );
}

function Limits({ setup, close }: { setup: RunpodSetup; close: () => void }) {
  const { pending, error, perform } = useRunpodAction();
  return (
    <form className="space-y-3" onSubmit={(event) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      void perform(async () => {
        const limitUsd = Number(data.get("limit"));
        if (!validLimit(limitUsd, 0.5)) {
          throw new Error("Enter an amount from $0.50 to $500.00 in dollars and cents.");
        }
        await runpodSaveSetup({
          ...setup,
          maxMinutes: Math.round(Number(data.get("hours")) * 60),
          quietMinutes: Number(data.get("quiet")),
          limitUsd,
        });
        close();
      });
    }}>
      <div className="runpod-fields">
        <label>Hours
          <input name="hours" type="number" required min="0.25" max="24" step="any"
            defaultValue={Number((setup.maxMinutes / 60).toFixed(3))} />
        </label>
        <label>Quiet minutes
          <input name="quiet" type="number" required min="5" max="120" defaultValue={setup.quietMinutes} />
        </label>
        <label>Limit ($)
          <input name="limit" type="number" required min="0.5" max="500" step="any" defaultValue={setup.limitUsd} />
        </label>
      </div>
      <div className="runpod-actions">
        <button className="runpod-primary" disabled={pending} type="submit">Save limits</button>
        <button type="button" disabled={pending} onClick={close}>Cancel</button>
      </div>
      {error && <p className="runpod-error">{error}</p>}
    </form>
  );
}

function SetupRow({ setup }: { setup: RunpodSetup }) {
  const { error, pending, perform } = useRunpodAction();
  const [mode, setMode] = useState<"more" | "edit" | "remove">();
  const [index, setIndex] = useState(0);
  const choices = setup.gpus.map((gpu) => gpuLabel(gpu));
  return (
    <article className="runpod-row" data-runpod-setup={setup.id}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="font-semibold">{setup.name}</h3>
          <p className="runpod-muted">{setup.model}</p>
          <p className="mt-1 flex flex-wrap gap-x-3">
            <span>{choices.join(" or ")}</span>
            <span>Limit {money(setup.limitUsd)}</span>
          </p>
        </div>
        <button type="button" className="runpod-more" aria-expanded={!!mode}
          aria-label={`More options for ${setup.name}`} disabled={pending}
          onClick={() => setMode(mode ? undefined : "more")}>…</button>
      </div>
      {mode === "edit" ? <Limits setup={setup} close={() => setMode(undefined)} /> : (
        <div className="runpod-actions">
          {mode === "remove" ? (
            <>
              <p>Remove {setup.name}?</p>
              <button disabled={pending} onClick={() => perform(() => runpodRemoveSetup(setup.id))}>Remove setup</button>
              <button disabled={pending} onClick={() => setMode(undefined)}>Cancel</button>
            </>
          ) : mode === "more" ? (
            <>
              <button onClick={() => setMode("edit")}>Edit limits</button>
              <button onClick={() => setMode("remove")}>Remove</button>
            </>
          ) : (
            <>
              {choices.length > 1 && (
                <span className="runpod-select">
                  <select value={index} aria-label={`GPU for ${setup.name}`} disabled={pending}
                    onChange={(event) => setIndex(Number(event.target.value))}>
                    {choices.map((label, i) => <option key={i} value={i}>{label}</option>)}
                  </select>
                </span>
              )}
              <button data-runpod-quote="" disabled={pending} onClick={() => perform(() => runpodQuote(setup, index))}>
                {pending ? "Checking the price…" : "See cost"}
              </button>
            </>
          )}
        </div>
      )}
      {error && <p className="runpod-error">{error}</p>}
    </article>
  );
}

export function RunpodSetups({ setups }: { setups: RunpodSetup[] }) {
  if (!setups.length) {
    return null;
  }
  return (
    <section className="space-y-3" aria-label="Saved setups">
      <h2 className="font-semibold">Saved setups</h2>
      {setups.map((setup) => <SetupRow key={setup.id} setup={setup} />)}
    </section>
  );
}
