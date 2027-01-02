import { useState, useSyncExternalStore, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { LAYER } from "../../../shared/lib/layers";
import { setSnoozePick, snoozePick, subscribeSnoozePick } from "./snoozeMenu";

/** "Pick a time…": a small box over the window. */
export function SnoozePicker() {
  const request = useSyncExternalStore(subscribeSnoozePick, snoozePick);
  return request ? createPortal(<PickForm request={request} />, document.body) : null;
}

function PickForm({ request }: { request: NonNullable<ReturnType<typeof snoozePick>> }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const close = () => setSnoozePick(null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const dueAt = new Date(value).getTime();
    if (!(dueAt > Date.now())) {
      setError("Choose a time in the future.");
      return;
    }
    request.set(request.sessionIds, dueAt);
    close();
  };
  return (
    <div
      style={{ zIndex: LAYER.popover }}
      className="fixed inset-0 flex items-center justify-center bg-black/30"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          close();
        }
      }}
    >
      <form
        role="dialog"
        aria-label="Snooze until"
        noValidate
        onSubmit={submit}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            close();
          }
        }}
        className="flex w-[min(280px,calc(100vw-24px))] flex-col gap-3 rounded-xl border border-content/15 bg-background-base p-4 text-content shadow-xl"
      >
        <label className="flex flex-col gap-1.5 text-[12px] font-semibold">
          Snooze until
          <input
            type="datetime-local"
            autoFocus
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              setError("");
            }}
            className="rounded-md border border-content/15 bg-transparent px-2 py-1.5 text-[13px] font-normal"
          />
        </label>
        {error ? (
          <p role="alert" className="text-[12px] text-red-400">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2 text-[12px]">
          <button type="button" onClick={close} className="rounded-md px-2.5 py-1 hover:bg-content/10">
            Cancel
          </button>
          <button type="submit" className="rounded-md bg-content/10 px-2.5 py-1 hover:bg-content/15">
            Snooze
          </button>
        </div>
      </form>
    </div>
  );
}
