import { useState } from "react";
import { useSetupAgents } from "../../onboarding/ui/useSetupAgents";
import { defaultSessionChoice, preferredModelId } from "../../sessions/model/models";
import type { HarnessId } from "../../sessions/model/session";
import { ModelPicker } from "../../sessions/ui/ModelPicker";
import { runpodQuote, runpodRemoveSetup, type RunpodRun, type RunpodSetup } from "../model/runpodApi";
import { modelOn } from "../model/runpodProgress";
import { gpuLabel, money, useRunpodAction } from "../model/runpodView";
import { requestRunpodChat } from "../model/setupChat";
import { BLANK_SETUP, KeepChoice, SetupForm } from "./SetupForm";

export function SetupChat({ projectCwd, secondary }: { projectCwd: string; secondary: boolean }) {
  const [need, setNeed] = useState("");
  const [temporary, setTemporary] = useState<boolean>();
  const [choice, setChoice] = useState<{ harness: HarnessId; model: string }>();
  const [modelSettings, setModelSettings] = useState<Record<string, string>>({});
  const [byHand, setByHand] = useState(false);
  const { installed } = useSetupAgents(projectCwd, "", choice?.harness ?? "codex");
  const agents = installed.filter(({ signIn, blocked }) => signIn === "in" && !blocked)
    .map(({ harness }) => harness);

  function choose() {
    const usual = defaultSessionChoice(projectCwd);
    const harness = agents.includes(usual.harness) ? usual.harness : agents[0];
    setChoice(harness === usual.harness || !harness ? usual : { harness, model: preferredModelId(harness) });
  }

  if (byHand) {
    return (
      <section className="space-y-4">
        <h2 className="runpod-title">Set it up yourself</h2>
        <SetupForm setup={BLANK_SETUP} close={() => setByHand(false)} />
      </section>
    );
  }
  return (
    <section className="runpod-form">
      <h2 className={secondary ? "font-semibold" : "runpod-title"}>Set up with an agent</h2>
      <label>What do you need it for?
        <textarea name="need" rows={3} maxLength={2000} value={need}
          placeholder="Rewrite 200 product descriptions tonight. Cheap matters more than fast."
          onChange={(event) => setNeed(event.target.value)} />
      </label>
      <KeepChoice value={temporary} onChange={setTemporary} />
      <fieldset className="space-y-2">
        <legend>Setup agent</legend>
        <div className="runpod-actions">
          <button type="button" aria-pressed={!choice} onClick={() => setChoice(undefined)}>Auto (by usage left)</button>
          {choice ? (
            <ModelPicker harness={choice.harness} model={choice.model} values={modelSettings} project={projectCwd}
              allowedHarnesses={agents.length ? agents : undefined} side="bottom"
              onChange={(harness, model) => {
                setChoice({ harness, model });
                setModelSettings({});
              }}
              onSettingsChange={setModelSettings} />
          ) : (
            <button type="button" data-runpod-choose-agent="" onClick={choose}>Choose agent and model</button>
          )}
        </div>
      </fieldset>
      <div className="runpod-actions">
        <button className="runpod-primary" onClick={() => requestRunpodChat({
          ...choice,
          ...(choice ? { modelSettings } : {}),
          ...(need.trim() ? { need: need.trim() } : {}),
          ...(temporary === undefined ? {} : { temporary }),
        })}>
          Start setup chat
        </button>
        <button type="button" onClick={() => setByHand(true)}>Set it up yourself</button>
      </div>
    </section>
  );
}

function SetupRow({ setup, on }: { setup: RunpodSetup; on: boolean }) {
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
            {setup.temporary && <span>Temporary</span>}
          </p>
        </div>
        <button type="button" className="runpod-more" aria-expanded={!!mode}
          aria-label={`More options for ${setup.name}`} disabled={pending}
          onClick={() => setMode(mode ? undefined : "more")}>…</button>
      </div>
      {mode === "edit" ? (
        <SetupForm setup={setup} gpuIndex={index} close={() => {
          // Saving puts the picked GPU first.
          setIndex(0);
          setMode(undefined);
        }} />
      ) : (
        <div className="runpod-actions">
          {mode === "remove" ? (
            <>
              <p>Remove {setup.name}?</p>
              <button disabled={pending} onClick={() => perform(() => runpodRemoveSetup(setup.id))}>Remove setup</button>
              <button disabled={pending} onClick={() => setMode(undefined)}>Cancel</button>
            </>
          ) : mode === "more" ? (
            <button onClick={() => setMode("remove")}>Remove</button>
          ) : (
            <>
              {!on && choices.length > 1 && (
                <span className="runpod-select">
                  <select value={index} aria-label={`GPU for ${setup.name}`} disabled={pending}
                    onChange={(event) => setIndex(Number(event.target.value))}>
                    {choices.map((label, i) => <option key={i} value={i}>{label}</option>)}
                  </select>
                </span>
              )}
              {on ? <span data-runpod-already-on="">Already on</span> : (
                <button data-runpod-quote="" disabled={pending} onClick={() => perform(() => runpodQuote(setup, index))}>
                  {pending ? "Checking the price…" : "See cost"}
                </button>
              )}
              <button data-runpod-change="" disabled={pending} onClick={() => setMode("edit")}>Change</button>
            </>
          )}
        </div>
      )}
      {error && <p className="runpod-error">{error}</p>}
    </article>
  );
}

export function RunpodSetups({ setups, runs }: { setups: RunpodSetup[]; runs: RunpodRun[] }) {
  if (!setups.length) {
    return null;
  }
  return (
    <section className="space-y-3" aria-label="Saved setups">
      <h2 className="font-semibold">Saved setups</h2>
      {setups.map((setup) => <SetupRow key={setup.id} setup={setup} on={modelOn(runs, setup)} />)}
    </section>
  );
}
