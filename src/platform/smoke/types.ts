export type SmokeConfig = {
  script: unknown;
  outDir: string;
  launchedAtMs: number;
};

export type SmokeScript = {
  name: string;
  timeoutMs: number;
  seed?: { localStorage?: Record<string, string> };
  steps: SmokeStep[];
};

export type PressureStep =
  | { do: "pressure"; memoryPercent: number }
  | { do: "pressure"; off: true };

export type ProcessMemory = Record<string, {
  pids: number[];
  appBytes: number;
  psBytes: number;
}>;

/** Moves the pointer onto the target, or with `off` away from it. */
export type HoverStep = { do: "hover"; selector: string; off?: boolean };

export type MeasureActionStep =
  | HealthCheckStep
  | HoverStep
  | { do: "click"; text?: string; selector?: string; nth?: number; right?: boolean }
  | { do: "type"; text: string; selector?: string }
  | PasteStep
  | { do: "press"; key: string; selector?: string }
  /** Fakes macOS Low Power Mode turning on or off (smoke builds only). */
  | { do: "lowPower"; on: boolean }
  | PressureStep
  | { do: "windowHide" }
  | { do: "windowShow" }
  /** Writes or deletes a file from outside the app, like a terminal or agent. */
  | WriteFileStep;

/** Replace one fake login and run the same forced check as a successful login. */
export type HealthCheckStep = {
  do: "healthCheck";
  harness: "claude" | "codex";
  accountId: string;
  signedOut?: boolean;
  signInEndsAt?: "+2h";
};

/** Node runner writes `text` by temp file + rename (how agents save), or deletes it. */
export type WriteFileStep = {
  do: "write";
  path: string;
  text?: string;
  /** Write `text` this many times (big files without a big script). */
  repeat?: number;
  delete?: boolean;
  /** Time allowed for a host command routed through this step. */
  timeout?: number;
};

export type PasteStep = {
  do: "paste";
  text: string;
  repeat?: number;
  selector?: string;
};

/**
 * What a waiting step looks for: visible text (optionally only inside
 * elements matching `in`), a visible element matching `selector`, or a
 * `window.postMessage` payload containing `message`.
 */
export type ScreenTarget =
  | { text: string; in?: string; selector?: undefined; message?: undefined }
  | {
      selector: string;
      /** Also require the element's form value to contain this. */
      value?: string;
      text?: undefined;
      in?: undefined;
      message?: undefined;
    }
  | { message: string; text?: undefined; in?: undefined; selector?: undefined };

export type SmokeStep =
  | HealthCheckStep
  | ({ do: "waitFor"; timeout?: number; window?: "second" } & ScreenTarget)
  | ({ do: "expect"; timeout?: number; window?: "second" } & ScreenTarget)
  | ({ do: "expectNot"; timeout?: number; window?: "second" } & ScreenTarget)
  /** Right-clicks the target, to open its menu. */
  | { do: "contextmenu"; selector: string }
  | HoverStep
  | { do: "click"; text?: string; selector?: string; nth?: number; right?: boolean; window?: "second" }
  | { do: "type"; text: string; selector?: string; window?: "second" }
  | PasteStep
  | { do: "press"; key: string; selector?: string; window?: "second" }
  | { do: "lowPower"; on: boolean }
  | PressureStep
  | { do: "windowHide" }
  | { do: "windowShow" }
  /** Checks a file (or glob) on disk; the Node runner does the work. */
  | { do: "file"; path: string; equals?: string; missing?: boolean; timeout?: number }
  | WriteFileStep
  /** Runs git and checks its trimmed output; the Node runner does the work. */
  | {
      do: "git";
      args: string[];
      cwd?: string;
      expect?: string;
      expectNot?: string;
      timeout?: number;
    }
  | { do: "snapshot"; name: string }
  | { do: "wait"; ms: number }
  /** Scrolls the nearest scrolling ancestor of `selector` (or itself), as a reader would. */
  | { do: "scroll"; selector: string; to: "top" | "bottom" }
  /** Selects all the text in an element, as a drag over it would. */
  | { do: "select"; selector: string }
  | { do: "mark"; name: string }
  | { do: "rss"; name: string }
  | { do: "processMemory"; name: string }
  | { do: "quitCount"; name: string; equals: number; until?: number }
  /** Time from the action until the target shows, or with `gone` until it goes. */
  | ({
      do: "measure";
      name: string;
      action: MeasureActionStep;
      gone?: boolean;
      timeout?: number;
      window?: "second";
    } & ScreenTarget)
  | { do: "lag"; name: string; ms: number }
  /** Counts frames, timer fires and running animations over `ms` (idle work). */
  | { do: "activity"; name: string; ms: number }
  /** `save`: persist like a confirmed app quit first (quit-and-reopen tests). `kill`: end like a crash instead. */
  | { do: "quit"; save?: boolean; kill?: boolean }
  /** Reloads the window, then carries on with the next step. */
  | { do: "reload" }
  /** Opens the second full window for the steps tagged `window: "second"`. */
  | { do: "openWindow"; timeout?: number }
  /** Closes the second window opened by `openWindow`. */
  | { do: "closeWindow" };

export type StepRecord = {
  i: number;
  // "start": the script failed before its first step (invalid, or the app never got ready).
  do: SmokeStep["do"] | "start";
  ok: boolean;
  ms: number;
  error?: string;
};

export type SmokeResult = {
  name: string;
  ok: boolean;
  launchedAtMs: number;
  marks: Record<string, number>;
  rss: Record<string, number>;
  processMemory: Record<string, ProcessMemory>;
  timings: Record<string, number>;
  steps: StepRecord[];
  snapshots: string[];
};
