import { SmartPhone } from "./icons";

/** Marks a chat that was started on a paired phone. */
export function StartedOnPhone({ className = "" }: { className?: string }) {
  return (
    <span
      role="img"
      title="Started on your phone"
      aria-label="Started on your phone"
      data-started-on="phone"
      className="grid shrink-0 place-items-center"
    >
      <SmartPhone className={className} strokeWidth={1.75} />
    </span>
  );
}
