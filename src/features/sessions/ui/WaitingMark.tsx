import { Clock } from "../../../shared/ui/icons";

type Props = {
  className?: string;
  label?: string;
  title?: string;
  "aria-label"?: string;
};

/** Still mark for background shell or other work after a turn ends. */
export function WaitingMark({
  className = "size-3.5 text-content/55",
  label,
  title = "Waiting for a background command",
  "aria-label": ariaLabel = "Waiting",
}: Props) {
  const icon = (
    <Clock
      role={label ? undefined : "img"}
      aria-label={label ? undefined : ariaLabel}
      className={className}
      strokeWidth={1.75}
    />
  );
  if (!label) return icon;
  return (
    <span className="inline-flex items-center gap-1 text-content/55" title={title}>
      {icon}
      <span>{label}</span>
    </span>
  );
}
