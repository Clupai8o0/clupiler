import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { resolveZoomKeybinding } from "../../features/settings/model/zoomKeybinding";
import { claimTrackpadMagnify } from "../../platform/tauri/trackpadZoom";
import { LAYER } from "../lib/layers";
import { MessageSquarePlus, X } from "./icons";
import type { PopoverAnchor } from "./Popover";

type Props = {
  src: string;
  alt: string;
  onClose: () => void;
  /** Passing this offers "Add note": it draws the box the note is typed in. */
  renderNote?: (args: ImageNoteArgs) => ReactNode;
};

/** A spot on the picture, as fractions of its width and height. */
type Point = { x: number; y: number };

export type ImageNoteArgs = {
  anchor: PopoverAnchor;
  point: Point | null;
  onSaved: () => void;
  onClose: () => void;
};

type NoteStep =
  | { step: "off" }
  | { step: "point" }
  | { step: "write"; anchor: PopoverAnchor; point: Point | null };

type View = { scale: number; x: number; y: number };

const MIN_SCALE = 1;
const MAX_SCALE = 8;
const DOUBLE_CLICK_SCALE = 2.5;
const KEY_ZOOM_STEP = 1.25;
const IDENTITY: View = { scale: 1, x: 0, y: 0 };

export function ImageLightbox({ src, alt, onClose, renderNote }: Props) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [view, setViewState] = useState<View>(IDENTITY);
  const viewRef = useRef(view);
  const [dragging, setDragging] = useState(false);
  const [note, setNote] = useState<NoteStep>({ step: "off" });
  const noteRef = useRef(note);
  noteRef.current = note;
  const noteButton = useRef<HTMLButtonElement>(null);
  const backdropHeld = useRef(false);
  const [pins, setPins] = useState<Point[]>([]);
  // Pins are placed from the picture's layout, which loading and resizing change.
  const [, setLayout] = useState(0);

  useEffect(() => {
    const previouslyFocused = document.activeElement;
    closeRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      const { step } = noteRef.current;
      if (step === "point" && (event.key === "Escape" || event.key === "Enter")) {
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Escape") {
          setNote({ step: "off" });
        } else if (!event.repeat) {
          setNote({ step: "write", anchor: noteButton.current?.getBoundingClientRect() ?? null, point: null });
        }
        return;
      }
      // The note box closes itself first.
      if (event.key !== "Escape" || step === "write") return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      if (previouslyFocused instanceof HTMLElement) previouslyFocused.focus();
    };
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const setView = (next: View) => {
      const clamped = clampView(next, container, imageRef.current);
      viewRef.current = clamped;
      setViewState(clamped);
    };

    // Zooms toward the pointer so the pixel under it stays put.
    const zoomAt = (scale: number, clientX: number, clientY: number) => {
      const current = viewRef.current;
      const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
      if (nextScale === MIN_SCALE) return setView(IDENTITY);
      const rect = container.getBoundingClientRect();
      const dx = clientX - (rect.left + rect.width / 2);
      const dy = clientY - (rect.top + rect.height / 2);
      const ratio = nextScale / current.scale;
      setView({
        scale: nextScale,
        x: dx - ratio * (dx - current.x),
        y: dy - ratio * (dy - current.y),
      });
    };

    // A pinch carries no position, so it zooms toward the last pointer spot.
    const rect = container.getBoundingClientRect();
    const pointer = {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
    };
    const onPointerMove = (event: PointerEvent) => {
      pointer.x = event.clientX;
      pointer.y = event.clientY;
    };

    // macOS pinches arrive from the native side; other platforms' webviews
    // report a pinch as ctrl+wheel.
    const releaseMagnify = claimTrackpadMagnify((delta) =>
      zoomAt(viewRef.current.scale * (1 + delta), pointer.x, pointer.y),
    );

    // Cmd/Ctrl +, -, and 0 zoom the image instead of the app while it is open.
    const onKeyDown = (event: KeyboardEvent) => {
      const zoom = resolveZoomKeybinding(event);
      if (!zoom) return;
      event.preventDefault();
      event.stopPropagation();
      const box = container.getBoundingClientRect();
      const centerX = box.left + box.width / 2;
      const centerY = box.top + box.height / 2;
      const scale = viewRef.current.scale;
      if (zoom === "zoom-in") zoomAt(scale * KEY_ZOOM_STEP, centerX, centerY);
      else if (zoom === "zoom-out")
        zoomAt(scale / KEY_ZOOM_STEP, centerX, centerY);
      else setView(IDENTITY);
    };

    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
      if (event.ctrlKey || event.metaKey) {
        const factor = Math.exp(-event.deltaY * unit * 0.01);
        zoomAt(viewRef.current.scale * factor, event.clientX, event.clientY);
        return;
      }
      const current = viewRef.current;
      if (current.scale === MIN_SCALE) return;
      setView({
        ...current,
        x: current.x - event.deltaX * unit,
        y: current.y - event.deltaY * unit,
      });
    };

    const onDoubleClick = (event: MouseEvent) => {
      if (event.target !== imageRef.current) return;
      if (viewRef.current.scale > MIN_SCALE) setView(IDENTITY);
      else zoomAt(DOUBLE_CLICK_SCALE, event.clientX, event.clientY);
    };

    const onResize = () => {
      setView(viewRef.current);
      setLayout((count) => count + 1);
    };

    container.addEventListener("wheel", onWheel, { passive: false });
    container.addEventListener("pointermove", onPointerMove);
    container.addEventListener("dblclick", onDoubleClick);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onResize);
    return () => {
      releaseMagnify();
      container.removeEventListener("wheel", onWheel);
      container.removeEventListener("pointermove", onPointerMove);
      container.removeEventListener("dblclick", onDoubleClick);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  const startDrag = (event: React.PointerEvent<HTMLImageElement>) => {
    // While pinning, a press is a pin and not the start of a drag.
    if (noteRef.current.step === "point") return;
    if (event.button !== 0 || viewRef.current.scale === MIN_SCALE) return;
    const container = containerRef.current;
    if (!container) return;
    const origin = {
      ...viewRef.current,
      pointerX: event.clientX,
      pointerY: event.clientY,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);

    const target = event.currentTarget;
    const onMove = (move: PointerEvent) => {
      const next = clampView(
        {
          scale: origin.scale,
          x: origin.x + move.clientX - origin.pointerX,
          y: origin.y + move.clientY - origin.pointerY,
        },
        container,
        imageRef.current,
      );
      viewRef.current = next;
      setViewState(next);
    };
    const onUp = () => {
      setDragging(false);
      target.removeEventListener("pointermove", onMove);
      target.removeEventListener("pointerup", onUp);
      target.removeEventListener("pointercancel", onUp);
    };
    target.addEventListener("pointermove", onMove);
    target.addEventListener("pointerup", onUp);
    target.addEventListener("pointercancel", onUp);
  };

  const pinPoint = (event: React.MouseEvent<HTMLImageElement>) => {
    if (noteRef.current.step !== "point") return;
    const image = event.currentTarget;
    const box = image.getBoundingClientRect();
    const drawn = drawnPicture(box.width, box.height, image);
    const x = (event.clientX - box.left - drawn.left) / drawn.width;
    const y = (event.clientY - box.top - drawn.top) / drawn.height;
    if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return;
    setNote({ step: "write", anchor: { x: event.clientX, y: event.clientY }, point: { x, y } });
  };

  const zoomed = view.scale > MIN_SCALE;
  const pointing = note.step === "point";
  const image = imageRef.current;
  const drawn = image ? drawnPicture(image.offsetWidth, image.offsetHeight, image) : null;

  return createPortal(
    <div
      ref={containerRef}
      role="dialog"
      aria-modal="true"
      data-image-zoom
      aria-label={`Image preview: ${alt}`}
      className="fixed inset-0 flex items-center justify-center overflow-hidden bg-black/85 p-6 backdrop-blur-sm"
      style={{ zIndex: LAYER.dialog }}
      onPointerDown={() => {
        // Read before the note box dismisses itself: that press must not close the picture.
        backdropHeld.current = noteRef.current.step !== "off";
      }}
      onMouseDown={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget && !backdropHeld.current) onClose();
      }}
      onClick={(event) => event.stopPropagation()}
    >
      <img
        ref={imageRef}
        src={src}
        alt={alt}
        draggable={false}
        onPointerDown={startDrag}
        onClick={pinPoint}
        onLoad={() => setLayout((count) => count + 1)}
        className={`max-h-full max-w-full select-none object-contain shadow-2xl ${
          pointing
            ? "cursor-crosshair"
            : zoomed
            ? dragging
              ? "cursor-grabbing"
              : "cursor-grab"
            : "cursor-zoom-in"
        }`}
        style={{
          transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
          transition: dragging ? undefined : "transform 60ms ease-out",
        }}
      />
      {image && drawn && pins.length ? (
        <div
          className="pointer-events-none absolute"
          style={{
            left: image.offsetLeft,
            top: image.offsetTop,
            width: image.offsetWidth,
            height: image.offsetHeight,
            transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
            transition: dragging ? undefined : "transform 60ms ease-out",
          }}
        >
          {pins.map((pin, index) => (
            <span
              key={index}
              data-image-pin
              className="absolute grid size-5 place-items-center rounded-full border border-white bg-black/75 text-[11px] font-medium text-white shadow-lg"
              style={{
                left: drawn.left + pin.x * drawn.width,
                top: drawn.top + pin.y * drawn.height,
                transform: `translate(-50%, -50%) scale(${1 / view.scale})`,
              }}
            >
              {index + 1}
            </span>
          ))}
        </div>
      ) : null}
      {pointing ? (
        <p
          role="status"
          className="pointer-events-none absolute bottom-6 left-1/2 w-max max-w-[90%] -translate-x-1/2 rounded-full bg-black/65 px-3 py-1.5 text-[12px] text-white/90 backdrop-blur-md"
        >
          Click the picture to pin the note, or press Enter for no pin
        </p>
      ) : null}
      {renderNote ? (
        <button
          ref={noteButton}
          type="button"
          data-image-note
          aria-pressed={pointing}
          onClick={() => setNote(pointing ? { step: "off" } : { step: "point" })}
          className="absolute right-15 top-4 flex h-9 items-center gap-1.5 rounded-full border border-white/15 bg-black/45 px-3 text-[12px] text-white/80 shadow-lg backdrop-blur-md hover:bg-black/65 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
        >
          <MessageSquarePlus className="size-4" strokeWidth={1.75} aria-hidden="true" />
          Add note
        </button>
      ) : null}
      {note.step === "write" && renderNote
        ? renderNote({
            anchor: note.anchor,
            point: note.point,
            onSaved: () => {
              const { point } = note;
              if (point) setPins((list) => [...list, point]);
            },
            onClose: () => setNote({ step: "off" }),
          })
        : null}
      <button
        ref={closeRef}
        type="button"
        aria-label="Close image preview"
        title="Close"
        onClick={onClose}
        className="absolute right-4 top-4 grid size-9 place-items-center rounded-full border border-white/15 bg-black/45 text-white/80 shadow-lg backdrop-blur-md hover:bg-black/65 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
      >
        <X className="size-4" strokeWidth={2} />
      </button>
    </div>,
    document.body,
  );
}

// Where the picture itself is drawn inside its box, which can be letterboxed.
function drawnPicture(width: number, height: number, image: HTMLImageElement) {
  const { naturalWidth, naturalHeight } = image;
  if (!naturalWidth || !naturalHeight) {
    return { left: 0, top: 0, width, height };
  }
  const scale = Math.min(width / naturalWidth, height / naturalHeight);
  const drawn = { width: naturalWidth * scale, height: naturalHeight * scale };
  return { left: (width - drawn.width) / 2, top: (height - drawn.height) / 2, ...drawn };
}

// Keeps a zoomed image covering the viewport on each axis it overflows, and
// centered on each axis it doesn't.
function clampView(
  view: View,
  container: HTMLElement,
  image: HTMLElement | null,
): View {
  if (!image || view.scale <= MIN_SCALE) return IDENTITY;
  const maxX = Math.max(
    0,
    (image.offsetWidth * view.scale - container.clientWidth) / 2,
  );
  const maxY = Math.max(
    0,
    (image.offsetHeight * view.scale - container.clientHeight) / 2,
  );
  return {
    scale: view.scale,
    x: Math.min(maxX, Math.max(-maxX, view.x)),
    y: Math.min(maxY, Math.max(-maxY, view.y)),
  };
}
