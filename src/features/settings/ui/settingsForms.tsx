import { useId, type ReactNode } from "react";

export const INPUT =
  "w-full rounded-md border border-content/10 bg-transparent px-2 text-[12px] text-content outline-none placeholder:text-content/30 focus:border-content/30 disabled:opacity-50";

export const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** One line of a list, with room for a form or a note under it. */
export function Line({
  icon,
  title,
  detail,
  warn = false,
  children,
  below,
}: {
  icon?: ReactNode;
  title: string;
  detail?: string;
  warn?: boolean;
  children?: ReactNode;
  below?: ReactNode;
}) {
  return (
    <div className="px-4 py-2.5">
      <div className="flex min-h-8 items-center gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2 text-[13px] font-medium text-content">
            {icon}
            <span className="truncate">{title}</span>
          </div>
          {detail ? (
            <div
              title={detail}
              className={`mt-0.5 truncate text-[12px] ${warn ? "text-amber-500" : "text-content/45"}`}
            >
              {detail}
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">{children}</div>
      </div>
      {below ? <div className="pb-1.5 pt-3">{below}</div> : null}
    </div>
  );
}

export function Note({ children }: { children: ReactNode }) {
  return (
    <p className="px-4 py-3.5 text-[12px] leading-relaxed text-content/45">{children}</p>
  );
}

export function Warning({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-[12px] leading-relaxed text-amber-500">
      {children}
    </p>
  );
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-[12px] text-content/65">
        {label}
      </label>
      {children(id)}
      {hint ? <p className="text-[12px] text-content/45">{hint}</p> : null}
    </div>
  );
}

export function Problem({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-[12px] leading-relaxed text-red-400/90">
      {children}
    </p>
  );
}
