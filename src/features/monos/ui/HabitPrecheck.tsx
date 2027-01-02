import { useId, useState, useSyncExternalStore } from "react";
import { precheckState, savePrecheck, subscribePrechecks } from "../model/habitPrecheck";
import type { Habit } from "../model/monoHabits";
import { AutoTextarea } from "./monoPanelParts";

const label = "Check first (optional)";
const action = "h-6 rounded-md bg-content/5 px-2 text-[12px] text-content/80 enabled:hover:bg-content/10 disabled:opacity-40";

export function PrecheckField({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  const hint = useId();
  return (
    <div className="pt-3 text-[12px]">
      <label className="block text-content/80">
        <span className="px-2 font-medium">{label}</span>
        <AutoTextarea
          aria-label={label}
          aria-describedby={hint}
          disabled={disabled}
          rows={1}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          className="mt-1 block w-full resize-none rounded-md bg-content/5 px-2 py-1 font-mono leading-5 text-content/90 focus:bg-content/10"
        />
      </label>
      <p id={hint} className="px-2 pt-1 leading-4 text-content/60">
        A shell command. The habit runs only when it succeeds.
      </p>
    </div>
  );
}

export function HabitPrecheck({ monoId, habit }: { monoId: string; habit: Habit }) {
  const state = useSyncExternalStore(subscribePrechecks, () => precheckState(monoId, habit));
  const [draft, setDraft] = useState<{ original?: string; value: string }>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  const save = async (precheck?: string) => {
    const original = draft ? draft.original : habit.precheck;
    setSaving(true);
    setError(undefined);
    try {
      await savePrecheck(monoId, { id: habit.id, precheck: original }, precheck);
      setDraft(undefined);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save the check.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="text-[12px]">
      {draft ? (
        <PrecheckField value={draft.value} disabled={saving} onChange={(value) => setDraft({ ...draft, value })} />
      ) : habit.precheck ? (
        <div className="px-2 pt-3">
          <h4 className="font-medium text-content/80">Check first</h4>
          <code className="block whitespace-pre-wrap break-words py-1 font-mono leading-5 text-content/90">
            {habit.precheck}
          </code>
          {state === "unapproved" ? <p>This check was changed outside the app.</p> : null}
        </div>
      ) : null}
      <fieldset disabled={saving} className="flex flex-wrap gap-1.5 px-2 pt-2">
        {draft ? (
          <>
            <button type="button" className={action} disabled={!draft.value.trim()} onClick={() => void save(draft.value)}>
              Save
            </button>
            <button type="button" className={action} onClick={() => {
              setDraft(undefined);
              setError(undefined);
            }}>
              Cancel
            </button>
          </>
        ) : (
          <>
            {state === "unapproved" ? (
              <button key={habit.precheck} type="button" className={action} onClick={() => void save(habit.precheck)}>
                Approve
              </button>
            ) : null}
            <button
              type="button"
              className={action}
              onClick={() => setDraft({ original: habit.precheck, value: habit.precheck ?? "" })}
            >
              {habit.precheck ? "Edit" : "Add check"}
            </button>
            {habit.precheck ? (
              <button type="button" className={action} aria-label="Remove check" onClick={() => void save()}>
                Remove
              </button>
            ) : null}
          </>
        )}
      </fieldset>
      {error ? <p role="alert" className="px-2 pt-2 text-red-500/80">{error}</p> : null}
    </div>
  );
}
