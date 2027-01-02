import { useState, type ReactNode } from "react";
import {
  runpodBill, runpodDeleteVolume, type RunpodBill, type RunpodRun, type RunpodSnapshot, type RunpodVolume,
} from "../model/runpodApi";
import { isOn, money, stopText, useRunpodAction } from "../model/runpodView";

export function Disclosure({ title, initial = false, children }: {
  title: string;
  initial?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(initial);
  return (
    <section className="runpod-disclosure">
      <button type="button" className="runpod-link" aria-expanded={open} onClick={() => setOpen(!open)}>{title}</button>
      {open && <div className="space-y-3 pt-2 pb-4">{children}</div>}
    </section>
  );
}

function Volume({ volume }: { volume: RunpodVolume }) {
  const { perform, pending, error } = useRunpodAction();
  const [typed, setTyped] = useState<string>();
  const matches = !!typed && typed === volume.name;

  return (
    <article className="runpod-row">
      <div>
        <h3 className="font-semibold">{volume.name}</h3>
        <p>{volume.sizeGb} GB · {money(volume.monthUsd)} a month</p>
        {volume.models.map((model) => (
          <p className="runpod-muted" key={model}>{model.split("@")[0]}</p>
        ))}
      </div>
      {volume.elsewhere ? (
        <p className="runpod-muted">Made with another Runpod account. Use that account's key to delete it.</p>
      ) : typed === undefined ? (
        <button className="runpod-link" onClick={() => setTyped("")}>Delete storage</button>
      ) : (
        <>
          <p>The model is downloaded again next time.</p>
          <label>
            Type {volume.name} to delete it
            <input value={typed} disabled={pending} autoComplete="off" spellCheck={false}
              onChange={(event) => setTyped(event.target.value)} />
          </label>
          <div className="runpod-actions">
            <button type="button" disabled={pending || !matches} onClick={() => {
              if (matches) {
                void perform(() => runpodDeleteVolume(volume.id, typed));
              }
            }}>Delete storage</button>
            <button disabled={pending} onClick={() => setTyped(undefined)}>Cancel</button>
          </div>
          {error && <p className="runpod-error">{error}</p>}
        </>
      )}
    </article>
  );
}

function PastRun({ run }: { run: RunpodRun }) {
  const [bill, setBill] = useState<RunpodBill>();
  const { perform, pending, error } = useRunpodAction();
  return (
    <article className="runpod-row">
      <div>
        <h3 className="font-semibold">{run.quote.setup.name}</h3>
        <p className="runpod-muted">
          {new Date(run.startedAt * 1000).toLocaleDateString()} · About {money(run.spentUsd)} · {stopText(run)}
        </p>
      </div>
      {bill && (
        <div>
          {bill.billedUsd !== null && (
            <p>Estimate {money(bill.estimateUsd)}, Runpod billed {money(bill.billedUsd)}</p>
          )}
          {bill.note && <p className="runpod-muted">{bill.note}</p>}
        </div>
      )}
      <button className="runpod-link" disabled={pending} onClick={() => perform(async () => {
        setBill(await runpodBill(run.id));
      })}>{pending ? "Checking the bill…" : "Compare with the bill"}</button>
      {error && <p className="runpod-error">{error}</p>}
    </article>
  );
}

export function RunpodStorage({ snapshot }: { snapshot: RunpodSnapshot }) {
  const { volumes, unknown, run } = snapshot;
  // The newest run stays the current one until the next Start.
  const past = run && !isOn(run) ? [run, ...snapshot.past] : snapshot.past;
  const running = unknown.some((pod) => pod.status === "RUNNING");
  return (
    <>
      {volumes.length > 0 && (
        <Disclosure title="Storage">
          {volumes.map((volume) => <Volume key={volume.id} volume={volume} />)}
        </Disclosure>
      )}
      {unknown.length > 0 && (
        <Disclosure key={String(running)} title="Pods started outside Clupiler" initial={running}>
          <div data-runpod-unknown="" className="space-y-2">
            <p className="runpod-muted">These pods still cost money while running. You can only turn them off where you started them.</p>
            {unknown.map((pod) => (
              <p key={pod.id}>
                <strong>{pod.name}</strong> · {pod.status.toLowerCase()} · {money(pod.costHour)} an hour
              </p>
            ))}
          </div>
        </Disclosure>
      )}
      {past.length > 0 && (
        <Disclosure title="Past runs">
          {past.map((run) => <PastRun key={run.id} run={run} />)}
        </Disclosure>
      )}
    </>
  );
}
