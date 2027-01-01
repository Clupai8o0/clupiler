import { useEffect, useReducer, useRef, useState } from "react";
import { Popover } from "../../../shared/ui/Popover";
import { Check, ChevronRight, X } from "../../../shared/ui/icons";
import { powerTimer } from "../../power/model/powerTimers";
import type { SessionProgress } from "../model/types";
import {
  clockTime,
  progressView,
  roughTime,
  timeOfDay,
  type GoalView,
  type ProgressView,
} from "../model/view";

const CARD_WIDTH = 272;

type Props = {
  progress: SessionProgress;
  /** An approval or a question is open: the clock stands still. */
  needsInput?: boolean;
  /** Shows the part of the chat where a goal started. */
  onJump?: (blockId: string) => void;
  /** Takes the bar away. Offered while nothing runs. */
  onDismiss?: () => void;
};

/** The task's goals as video chapters above the chat box. Longer goals get longer pieces. */
export function ProgressBar({ progress, needsInput = false, onJump, onDismiss }: Props)
{
  const [, tick] = useReducer((value: number) => value + 1, 0);
  const [shown, setShown] = useState<{ number: number; anchor: HTMLElement } | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const row = useRef<HTMLDivElement | null>(null);
  const now = Date.now();
  const running = progress.since !== undefined;

  useEffect(() => {
    if (running) {
      return powerTimer(tick, 1000, "clock");
    }
  }, [running]);

  const view = progressView(progress, now);
  const goal = shown && !listOpen ? view.goals[shown.number - 1] : undefined;
  const text = summary(view, { now, running, needsInput });
  const tone = text.amber ? "text-amber-400" : "text-content";

  const canJump = (target: GoalView) => !!onJump && !!target.blockId && target.state !== "next";

  function jump(target: GoalView)
  {
    if (target.blockId && canJump(target)) {
      onJump?.(target.blockId);
    }
  }

  return (
    <section aria-label="Task progress" data-progress-bar className="@container/progress select-none px-2 pb-1.5">
      <div className="group/bar flex gap-[3px]" onPointerLeave={() => setShown(null)}>
        {view.goals.map((one) => (
          <button
            key={one.number}
            type="button"
            data-goal={one.number}
            data-goal-state={one.state}
            aria-label={`Goal ${one.number} of ${view.goals.length}: ${one.text}. ${detail(one, { now, needsInput, running }, roughTime)}`}
            aria-disabled={!canJump(one)}
            onPointerEnter={(event) => setShown({ number: one.number, anchor: event.currentTarget })}
            onFocus={(event) => {
              if (event.currentTarget.matches(":focus-visible")) {
                setShown({ number: one.number, anchor: event.currentTarget });
              }
            }}
            onBlur={() => setShown(null)}
            onClick={() => jump(one)}
            style={{ flexGrow: Math.max(1, one.lengthMs), flexBasis: 0 }}
            className={`group/goal relative flex h-[18px] min-w-[6px] items-center outline-none ${
              canJump(one) ? "cursor-pointer" : "cursor-default"
            }`}
          >
            <span className="relative h-1 w-full overflow-hidden rounded-[2px] bg-content/18 transition-[height] duration-150 group-hover/bar:h-[5px] group-hover/goal:h-[9px]! group-hover/goal:rounded-[3px] group-focus-visible/goal:h-[9px]! motion-reduce:transition-none">
              <span
                className="absolute inset-y-0 left-0 bg-amber-400"
                style={{ width: `${one.filled * 100}%` }}
              />
              <span
                className="absolute inset-y-0 left-0 bg-accent"
                style={{ width: `${Math.min(one.filled, one.estimate) * 100}%` }}
              />
            </span>
            {one.state === "current" ? (
              <span
                aria-hidden
                className="absolute top-1/2 size-[13px] -translate-x-1/2 -translate-y-1/2 scale-0 rounded-full bg-accent transition-transform duration-150 group-hover/bar:scale-100 motion-reduce:transition-none"
                style={{ left: `${one.filled * 100}%` }}
              />
            ) : null}
          </button>
        ))}
      </div>
      <div ref={row} className="flex min-w-0 items-center gap-2 whitespace-nowrap text-[12px] leading-[18px] text-content/70">
        <span className="shrink-0 tabular-nums">
          <span data-progress-now className={tone}>{text.now}</span>
          <span className="@max-[440px]/progress:hidden">{text.total}</span>
        </span>
        <button
          type="button"
          aria-expanded={listOpen}
          aria-haspopup="true"
          title="Show every goal"
          onClick={() => setListOpen((open) => !open)}
          className="flex min-w-0 items-center gap-0.5 rounded-[5px] px-1 hover:bg-content/8 hover:text-content"
        >
          <span data-progress-title className="truncate">{text.title}</span>
          <ChevronRight className="size-3 shrink-0" strokeWidth={1.75} />
        </button>
        <span data-progress-finish className={`ml-auto shrink-0 pl-2 tabular-nums @max-[300px]/progress:hidden ${text.amber ? tone : ""}`}>
          {text.finish}
        </span>
        {onDismiss && !running && !needsInput ? (
          <button
            type="button"
            aria-label="Hide progress"
            title="Hide progress"
            onClick={onDismiss}
            className="-mr-1 grid size-4 shrink-0 place-items-center rounded text-content/45 hover:bg-content/10 hover:text-content"
          >
            <X className="size-3" strokeWidth={1.75} />
          </button>
        ) : null}
      </div>
      {goal && shown ? (
        <Popover
          anchor={shown.anchor}
          side="top"
          align="center"
          gap={4}
          width={CARD_WIDTH}
          className="px-3 py-2.5 text-[12.5px] leading-[18px] text-content/70"
          style={{ pointerEvents: "none" }}
        >
          <GoalCard
            goal={goal}
            detail={detail(goal, { now, needsInput, running })}
            canJump={canJump(goal)}
          />
        </Popover>
      ) : null}
      {listOpen ? (
        <Popover
          anchor={row}
          side="top"
          align="start"
          gap={22}
          width={row.current?.offsetWidth}
          className="p-1.5 text-[13px]"
          onDismiss={() => setListOpen(false)}
        >
          {view.goals.map((one) => (
            <button
              key={one.number}
              type="button"
              data-goal-row={one.number}
              onClick={() => {
                setListOpen(false);
                jump(one);
              }}
              className={`flex w-full items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-content/8 ${
                one.state === "current" ? "bg-content/5 text-content" : "text-content/70"
              }`}
            >
              <GoalMark state={one.state} />
              <span className="min-w-0 flex-1 truncate" title={one.text}>{one.text}</span>
              <span className="shrink-0 text-[12px] tabular-nums text-content/55">
                {one.state === "done"
                  ? took(one)
                  : one.state === "current"
                    ? `${clockTime(one.spentMs)} of ${roughTime(one.estMs)}`
                    : roughTime(one.estMs)}
              </span>
            </button>
          ))}
        </Popover>
      ) : null}
    </section>
  );
}

function GoalCard({ goal, detail, canJump }: { goal: GoalView; detail: string; canJump: boolean })
{
  return (
    <div data-goal-card>
      <strong className="block text-[13px] font-semibold text-content">
        {goal.number}. {goal.text}
      </strong>
      <span className="tabular-nums">{detail}</span>
      {goal.steps.length ? (
        <ul className="mt-2 grid gap-0.5">
          {goal.steps.map((step, index) => (
            <li key={index} className="flex items-start gap-1.5">
              <span className="mt-[3px]"><GoalMark state={goal.state === "done" ? "done" : "next"} /></span>
              <span>{step}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {canJump ? <div className="mt-2 text-accent">Click to jump to this part of the chat</div> : null}
    </div>
  );
}

function GoalMark({ state }: { state: GoalView["state"] })
{
  if (state === "done") {
    return <Check aria-hidden className="size-3 shrink-0 text-accent" strokeWidth={2.25} />;
  }
  return (
    <span aria-hidden className="grid size-3 shrink-0 place-items-center">
      <span
        className={`size-[7px] rounded-full ${state === "current" ? "bg-accent" : "border border-content/40"}`}
      />
    </span>
  );
}

/** A goal passed over took no time, so it has none to show. */
function took(goal: GoalView): string
{
  return goal.spentMs > 0 ? roughTime(goal.spentMs) : "Skipped";
}

type Moment = { now: number; running: boolean; needsInput: boolean };

/** `clock` words the running time: a spoken label must not change every second. */
function detail(goal: GoalView, { now, running, needsInput }: Moment, clock = clockTime): string
{
  const planned = `planned ${roughTime(goal.estMs)}`;
  if (goal.state === "done") {
    return goal.spentMs > 0 ? `Took ${roughTime(goal.spentMs)}, ${planned}` : `Skipped, ${planned}`;
  }
  if (goal.state === "current") {
    return running && !needsInput
      ? `${clock(goal.spentMs)} so far, ${planned}`
      : `Paused at ${clock(goal.spentMs)}, ${planned}`;
  }
  // Nobody knows when a paused task carries on, so it gives no time of day.
  return running && !needsInput
    ? `Starts about ${timeOfDay(now + goal.startsInMs)}, ${planned}`
    : `Not started, ${planned}`;
}

function summary(view: ProgressView, { now, running, needsInput }: Moment)
{
  const leftMs = Math.max(0, view.totalMs - view.spentMs);
  if (view.finished) {
    return {
      now: `Done in ${roughTime(view.spentMs)}`,
      total: "",
      title: `All ${view.goals.length} goals`,
      finish: `Planned ${roughTime(view.plannedMs)}`,
      amber: false,
    };
  }
  const current = view.goals.find((goal) => goal.state === "current");
  const clock = { now: clockTime(view.spentMs), total: ` / ${clockTime(view.totalMs)}` };
  if (needsInput) {
    return { ...clock, title: "Waiting for your answer", finish: `${roughTime(leftMs)} left after that`, amber: true };
  }
  if (!running) {
    return { ...clock, title: `Paused: ${current?.text ?? ""}`, finish: `${roughTime(leftMs)} left`, amber: false };
  }
  const lateMs = view.totalMs - view.plannedMs;
  return {
    ...clock,
    title: current?.text ?? "",
    finish: `Done about ${timeOfDay(now + leftMs)}${view.late && lateMs >= 60_000 ? `, ${roughTime(lateMs)} late` : ""}`,
    amber: view.late,
  };
}
