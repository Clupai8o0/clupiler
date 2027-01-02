import type { SessionSummary } from "../../sessions/data/sessionStore";

type Props = {
  rows: readonly SessionSummary[];
  open: boolean;
  reasons?: Readonly<Record<string, string>>;
  onToggle: () => void;
  onOpen: (id: string) => void;
  onSettle: (id: string) => void;
  onSettleAll: () => void;
};

/** Closed until opened. Sits at the bottom of the session list. */
export function SettledSection({
  rows,
  open,
  reasons,
  onToggle,
  onOpen,
  onSettle,
  onSettleAll,
}: Props) {
  if (!rows.length) {
    return null;
  }
  return (
    <section data-settled-section="" aria-expanded={open} className="shrink-0 px-2 pb-1">
      <div className="flex items-center gap-1">
        <button
          type="button"
          data-settled-toggle=""
          aria-expanded={open}
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 py-1 text-left text-[12px] font-medium text-content/60 hover:bg-content/5 hover:text-content focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <span>Settled</span>
          <span className="tabular-nums text-content/45">{rows.length}</span>
        </button>
        {open ? (
          <button
            type="button"
            data-settled-all=""
            onClick={onSettleAll}
            className="shrink-0 rounded-md px-2 py-1 text-[12px] font-medium text-accent hover:bg-content/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            Settle all
          </button>
        ) : null}
      </div>
      {open ? (
        <ul className="flex max-h-40 flex-col gap-0.5 overflow-y-auto">
          {rows.map((row) => (
            <li key={row.id} data-settled-row={row.id} className="flex flex-col gap-0.5 px-2 py-0.5">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => onOpen(row.id)}
                  className="min-w-0 flex-1 truncate text-left text-[13px] text-content hover:underline"
                >
                  {row.title}
                </button>
                <button
                  type="button"
                  data-settled-settle={row.id}
                  onClick={() => onSettle(row.id)}
                  className="shrink-0 rounded-md px-2 py-1 text-[12px] font-medium text-accent hover:bg-content/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  Settle
                </button>
              </div>
              {reasons?.[row.id] ? (
                <span className="truncate text-[11px] text-amber-400">{reasons[row.id]}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
