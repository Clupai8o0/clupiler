import { useState } from "react";
import { runpodClearBudget, runpodSetBudget, runpodTogether, type RunpodBudgetView, type RunpodSnapshot } from "../model/runpodApi";
import { money, percent, useRunpodAction, validLimit } from "../model/runpodView";

export function RunpodBudget({ budget }: { budget: RunpodBudgetView | null }) {
  const { pending, error, perform } = useRunpodAction();
  const [editing, setEditing] = useState(false);
  const [amount, setAmount] = useState(String(budget?.amountUsd ?? 10));
  const dollars = Number(amount);
  const valid = validLimit(dollars, 1);
  return (
    <section className="space-y-3" aria-label="Let agents spend" data-runpod-budget="">
      <div className="space-y-1">
        <h2 className="font-semibold">Let agents spend</h2>
        {budget ? (
          <>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span>{money(budget.usedUsd)} of {money(budget.amountUsd)} used</span>
              <span className="runpod-muted">{money(budget.leftUsd)} left</span>
            </div>
            <div className="runpod-bar" aria-hidden="true">
              <div style={{ width: percent(budget.usedUsd / budget.amountUsd) }} />
            </div>
          </>
        ) : <p>Budget is off.</p>}
      </div>
      <p className="runpod-muted">Inside this, agents start GPUs without asking. Outside it, they ask you.</p>
      {budget && !editing ? (
        <div className="runpod-actions">
          <button type="button" data-runpod-budget-change="" disabled={pending} onClick={() => {
            setAmount(String(budget.amountUsd));
            setEditing(true);
          }}>Change</button>
          <button type="button" data-runpod-budget-off="" disabled={pending}
            onClick={() => perform(runpodClearBudget)}>Turn off</button>
        </div>
      ) : (
        <>
          {budget && <p className="runpod-muted">A new budget starts fresh. Runs still on count toward it.</p>}
          <div className="runpod-actions">
            <label className="runpod-amount">
              Budget ($)
              <input type="number" data-runpod-budget-amount="" value={amount} min={1} max={500} step="0.01"
                disabled={pending} aria-invalid={!valid} onChange={(event) => setAmount(event.target.value)} />
            </label>
            <button type="button" className="runpod-primary" data-runpod-budget-set="" disabled={pending || !valid}
              onClick={() => perform(async () => {
                await runpodSetBudget(dollars);
                setEditing(false);
              })}>{pending ? "Setting…" : "Set budget"}</button>
            {budget && <button type="button" disabled={pending} onClick={() => setEditing(false)}>Cancel</button>}
          </div>
          {!valid && <p className="runpod-error">Enter $1 to $500 in dollars and cents.</p>}
        </>
      )}
      {error && <p className="runpod-error" role="alert">{error}</p>}
    </section>
  );
}

export function TogetherLimit({ together }: Pick<RunpodSnapshot, "together">) {
  const [amount, setAmount] = useState<string>();
  const { pending, error, perform } = useRunpodAction();
  const dollars = Number(amount);
  const valid = validLimit(dollars, 0.5);
  return (
    <section className="space-y-2" data-runpod-together="" aria-label="All GPUs together">
      <div className="runpod-actions justify-between">
        <h2 className="font-semibold">All GPUs together: {money(together.usedUsd)} of {money(together.limitUsd)}</h2>
        {amount === undefined && (
          <button type="button" data-runpod-together-change="" aria-label="Change limit for all GPUs"
            onClick={() => setAmount(String(together.limitUsd))}>Change</button>
        )}
      </div>
      {amount !== undefined && (
        <>
          <p className="runpod-muted">Each run counts at its full limit. Lowering this leaves running GPUs on.</p>
          <div className="runpod-actions">
            <label className="runpod-amount">
              Limit ($)
              <input type="number" data-runpod-together-amount="" value={amount} min={0.5} max={500} step="0.01"
                disabled={pending} aria-invalid={!valid} onChange={(event) => setAmount(event.target.value)} />
            </label>
            <button type="button" data-runpod-together-set="" className="runpod-primary" disabled={pending || !valid}
              onClick={() => perform(async () => {
                await runpodTogether(dollars);
                setAmount(undefined);
              })}>Set limit</button>
            <button type="button" disabled={pending} onClick={() => setAmount(undefined)}>Cancel</button>
          </div>
          {!valid && <p className="runpod-error">Enter $0.50 to $500 in dollars and cents.</p>}
          {error && <p role="alert" className="runpod-error">{error}</p>}
        </>
      )}
    </section>
  );
}
