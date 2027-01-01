import { isHabitRun } from "../monos/model/monoHabits";
import { isPersistableId, upsertSession } from "../sessions/data/sessionStore";
import type { SessionStateStore } from "../sessions/model/sessionStateStore";
import { viewsChat } from "../sessions/owner/chatOwnership";
import { relayToOwner } from "../sessions/owner/viewedChat";
import { ARTIFACT_KINDS, recordArtifactCard, type ArtifactCard } from "./artifacts";

export function isArtifactCard(value: unknown): value is ArtifactCard {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const card = value as Partial<ArtifactCard>;
  // As the saved chat keeps a card: one it would drop must not be reported attached.
  return typeof card.id === "string" && isPersistableId(card.id) &&
    typeof card.title === "string" && !!card.title.trim() && card.kind !== undefined && ARTIFACT_KINDS.includes(card.kind) &&
    (card.summary === undefined || typeof card.summary === "string");
}

/** Only the window with the live transcript can find the turn and save the card. */
export async function attachArtifactCard(
  store: SessionStateStore,
  sessionId: string,
  card: ArtifactCard,
  sourceTurnId?: string,
): Promise<boolean> {
  const latest = store.ref.current.find((session) => session.id === sessionId);
  const anchor = sourceTurnId ?? latest?.blocks.slice().reverse().find((block) => block.role === "user")?.id;
  if (!latest || !anchor || !latest.blocks.some((block) => block.id === anchor)) {
    throw new Error("The artifact's conversation turn is no longer available");
  }
  const updated = recordArtifactCard(latest, anchor, card);
  store.setState(store.ref.current.map((session) => session.id === sessionId ? updated : session));
  return isHabitRun(sessionId) || !!(await upsertSession(updated));
}

export async function postArtifactCard(
  store: SessionStateStore,
  sessionId: string,
  card: ArtifactCard,
  sourceTurnId?: string,
): Promise<void> {
  if (viewsChat(sessionId)) {
    if (await relayToOwner(sessionId, "onArtifactCard", [card, sourceTurnId]) !== true) {
      throw new Error("The other window could not attach the artifact to this conversation.");
    }
    return;
  }
  await attachArtifactCard(store, sessionId, card, sourceTurnId);
}
