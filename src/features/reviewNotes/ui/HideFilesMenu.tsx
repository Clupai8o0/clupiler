import { useRef, useState } from "react";
import { ListFilter } from "../../../shared/ui/icons";
import { Popover } from "../../../shared/ui/Popover";
import type { HideKinds } from "../model/fileKinds";

const choices = [
  ["tests", "Tests"],
  ["generated", "Generated files"],
] as const;

export function HideFilesMenu({ hide, onChange }: { hide: HideKinds; onChange: (next: HideKinds) => void }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const close = () => setOpen(false);
  return (
    <>
      <button
        ref={button}
        type="button"
        data-diff-hide=""
        title="Hide files"
        aria-label="Hide files"
        aria-haspopup="dialog"
        aria-expanded={open || undefined}
        onClick={() => setOpen((current) => !current)}
        className={`grid size-6 shrink-0 cursor-pointer place-items-center rounded-md hover:bg-content/5 hover:text-content ${hide.tests || hide.generated ? "bg-content/8 text-content" : "text-content/45"}`}
      >
        <ListFilter className="size-3.5" />
      </button>
      {open ? (
        <Popover
          anchor={button}
          side="bottom"
          align="end"
          gap={4}
          width={180}
          onDismiss={close}
          ignore="[data-diff-hide]"
          role="dialog"
          aria-label="Hide files"
          className="p-1"
        >
          {choices.map(([kind, label], index) => (
            <label
              key={kind}
              className="flex h-7 cursor-pointer items-center gap-2 rounded-md px-2 text-[12px] text-content/80 hover:bg-content/5"
            >
              <input
                type="checkbox"
                autoFocus={index === 0}
                aria-label={label}
                checked={hide[kind]}
                onChange={(event) => onChange({ ...hide, [kind]: event.target.checked })}
              />
              {label}
            </label>
          ))}
        </Popover>
      ) : null}
    </>
  );
}
