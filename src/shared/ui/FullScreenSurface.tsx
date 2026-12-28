import {
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import { useTrafficLightsVisible } from "../../platform/tauri/useTrafficLightsVisible";
import { LAYER } from "../lib/layers";
import { FullScreenHost } from "./FullScreenHost";
import { Maximize2, X } from "./icons";

type Props = Omit<ComponentPropsWithoutRef<"div">, "onClose"> & {
  name: string;
  full: boolean;
  visible: boolean;
  onClose: () => void;
  bar?: ReactNode;
};

/** Moving a live iframe to a portal would reload it. Lift its existing parent instead. */
export function FullScreenSurface({
  name,
  full,
  visible,
  onClose,
  bar,
  className,
  style,
  children,
  ...rest
}: Props) {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const previousFocus = useRef<Element | null>(null);
  const close = useEffectEvent(onClose);

  useLayoutEffect(() => {
    if (!full || !root) {
      return;
    }
    previousFocus.current = document.activeElement;
    if (typeof root.showPopover === "function") {
      root.popover = "manual";
      try {
        root.showPopover();
      } catch {
        root.removeAttribute("popover");
      }
    }
    root.focus({ preventScroll: true });

    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || root.querySelector("[data-popover-side]")) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    const onFocus = (event: FocusEvent) => {
      if (event.target instanceof Node && !root.contains(event.target)) {
        close();
      }
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocus);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocus);
      try {
        root.hidePopover?.();
      } catch {}
      root.removeAttribute("popover");
    };
  }, [full, root]);

  // React restores the focused node after layout cleanups. Wait until that
  // finishes so a still-mounted preview cannot take focus back on Escape.
  useEffect(() => {
    if (!full || !root) {
      return;
    }
    return () => {
      const previous = previousFocus.current;
      previousFocus.current = null;
      if (
        previous instanceof HTMLElement &&
        previous.isConnected &&
        (root.contains(document.activeElement) ||
          document.activeElement === document.body)
      ) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [full, root]);

  useEffect(() => {
    if (full && !visible) {
      close();
    }
  }, [full, visible]);

  return (
    <div
      {...rest}
      ref={setRoot}
      data-full-screen={full ? "" : undefined}
      role={full ? "dialog" : undefined}
      aria-modal={full || undefined}
      aria-label={full ? `Full screen: ${name}` : undefined}
      tabIndex={full ? -1 : undefined}
      style={full ? { ...style, zIndex: LAYER.dialog } : style}
      className={`flex h-full min-h-0 flex-col ${full ? "fixed inset-0 m-0 w-full max-h-none max-w-none overflow-hidden border-0 bg-background-base p-0 text-content outline-none" : ""} ${className ?? ""}`}
    >
      <FullScreenHost.Provider value={full ? root : null}>
        {full ? (
          <FullScreenBar name={name} bar={bar} onClose={onClose} />
        ) : null}
        {children}
      </FullScreenHost.Provider>
    </div>
  );
}

function FullScreenBar({
  name,
  bar,
  onClose,
}: Pick<Props, "name" | "bar" | "onClose">) {
  const trafficLightsVisible = useTrafficLightsVisible();
  return (
    <div
      data-tauri-drag-region="deep"
      className="flex h-10 shrink-0 select-none items-center gap-2 px-2 text-[12px]"
    >
      {trafficLightsVisible ? <div className="w-[78px] shrink-0" /> : null}
      <span className="min-w-0 truncate">{name}</span>
      {bar}
      <div className="flex-1" />
      <button
        type="button"
        aria-label="Exit full screen"
        title="Exit full screen (Esc)"
        onClick={onClose}
        className="grid size-7 shrink-0 place-items-center rounded-md text-content/60 hover:bg-content/10 hover:text-content focus-visible:outline focus-visible:outline-accent"
      >
        <X className="size-4" strokeWidth={1.75} aria-hidden="true" />
      </button>
    </div>
  );
}

export function FullScreenButton({
  onClick,
  className = "size-5 rounded",
}: {
  onClick: () => void;
  className?: string;
}) {
  const host = useContext(FullScreenHost);
  return (
    <button
      type="button"
      hidden={host !== null}
      aria-label="Full screen"
      title="Full screen"
      onClick={onClick}
      className={`grid shrink-0 place-items-center hover:bg-content/10 hover:text-content focus-visible:outline focus-visible:outline-accent ${className}`}
    >
      <Maximize2 className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
    </button>
  );
}
