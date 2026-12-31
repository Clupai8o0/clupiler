import type { NeedsKind } from "./needsYou";

/** How many chats without a tab stay loaded only because they need the user. */
export const KEPT_NEEDS_CAP = 12;

function keep(kind: NeedsKind | undefined): boolean {
  return kind === "failed" || kind === "limit" || kind === "held";
}

/** Keep existing places in order, then fill vacancies from the current needs. */
export function nextKeptNeeds(
  previous: readonly string[],
  needs: ReadonlyMap<string, NeedsKind>,
  cap = KEPT_NEEDS_CAP,
): readonly string[] {
  const kept = new Set<string>();
  for (const id of previous) {
    if (kept.size >= cap) break;
    if (keep(needs.get(id))) kept.add(id);
  }
  const retained = kept.size;
  for (const [id, kind] of needs) {
    if (kept.size >= cap) break;
    if (keep(kind)) kept.add(id);
  }
  if (retained === previous.length && kept.size === retained) return previous;
  return [...kept];
}

/** The detach hook also keeps these chats, without giving them a done mark. */
export function loadedWithoutTab(
  finished: ReadonlySet<string>,
  kept: readonly string[],
): ReadonlySet<string> {
  if (kept.every((id) => finished.has(id))) return finished;
  return new Set([...finished, ...kept]);
}
