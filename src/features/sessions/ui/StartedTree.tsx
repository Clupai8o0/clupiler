import type { ReactNode } from "react";
import { RevealHeight } from "../../../shared/ui/RevealHeight";
import type { SessionSummary } from "../data/sessionStore";
import type { StartedNode } from "../model/sessionListHelpers";

export type StartedRowOptions = {
  nested: boolean;
  startedCount: number;
  startedOpen: boolean;
  startedInView: boolean;
};

type Node = StartedNode<SessionSummary>;

function some(nodes: readonly Node[], test: (id: string) => boolean): boolean {
  return nodes.some(
    (node) => test(node.session.id) || some(node.children, test),
  );
}

/** A session row, with the sessions it started, and theirs, indented below. */
export function StartedTree({
  node,
  rail,
  fresh,
  inPlay,
  inView,
  renderRow,
  nested = false,
}: {
  node: Node;
  /** One-line rows hang on the rail; taller cards are only indented. */
  rail: boolean;
  /** Launches not shown before, which grow into place. */
  fresh: ReadonlySet<string>;
  /** In view, chosen or working. */
  inPlay: (id: string) => boolean;
  /** In view or chosen. */
  inView: (id: string) => boolean;
  renderRow: (
    session: SessionSummary,
    options: StartedRowOptions,
  ) => ReactNode;
  nested?: boolean;
}) {
  const { session, children } = node;
  // Open while the chat, or anything under it, is in play, as an
  // orchestrator's agents are.
  const open =
    children.length > 0 && (inPlay(session.id) || some(children, inPlay));
  const allFresh = children.every((child) => fresh.has(child.session.id));
  return (
    <>
      {renderRow(session, {
        nested,
        startedCount: children.length,
        startedOpen: open,
        startedInView: some(children, inView),
      })}
      {/* Drops from under the row's mark. New launches grow in under it; the
          whole block does when it is the first. */}
      {children.length ? (
        <RevealHeight
          className={rail ? "ml-2.5" : "ml-3"}
          data-started-sessions={session.id}
          open={open}
          animateIn={allFresh}
        >
          <div className="pt-1">
            {children.map((child) => (
              <RevealHeight
                key={child.session.id}
                className={
                  rail ? "zen-phase-step orchestration-tree-step" : undefined
                }
                animateIn={fresh.has(child.session.id) && !allFresh}
              >
                <StartedTree
                  node={child}
                  rail={rail}
                  fresh={fresh}
                  inPlay={inPlay}
                  inView={inView}
                  renderRow={renderRow}
                  nested
                />
              </RevealHeight>
            ))}
          </div>
        </RevealHeight>
      ) : null}
    </>
  );
}
