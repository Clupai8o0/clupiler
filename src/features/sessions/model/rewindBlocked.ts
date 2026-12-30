const chatMarker = /\[chats:([\w-]+(?:,[\w-]+)*)\]$/;

export function blockingChatIds(text: string): string[] {
  const marker = chatMarker.exec(text);
  return marker ? [...new Set(marker[1].split(","))] : [];
}

export class BlockedByChats extends Error {
  readonly chatIds: string[];

  constructor(message: string, chatIds: string[]) {
    super(message);
    this.chatIds = chatIds;
  }
}

/** Archiving removes a live session. Saved summaries can also carry archived. */
export function chatsToAsk(
  ids: string[],
  sessions: readonly {
    id: string;
    busy?: boolean;
    runtimeBusy?: boolean;
    worktreeRemoved?: boolean;
    archived?: boolean;
  }[],
): string[] {
  return ids.filter((id) => {
    const chat = sessions.find((session) => session.id === id);
    return (
      chat &&
      !chat.busy &&
      !chat.runtimeBusy &&
      !chat.worktreeRemoved &&
      !chat.archived
    );
  });
}

export function commitRequest(action: "merge" | "rewind"): string {
  const goal = action === "merge" ? "merge the branch" : "rewind its code";
  return (
    `Another chat that shares this folder wants to ${goal}, and it is blocked because this chat has uncommitted changes here. ` +
    "Commit the changes you have finished, staging only the files this chat changed. " +
    "If something is not ready to commit, say which files and why instead."
  );
}

/**
 * How many sends were accepted. A send can answer later, while its project
 * syncs; one that fails then was not sent.
 */
export function countAccepted(
  results: (boolean | Promise<boolean>)[],
): number | Promise<number> {
  const count = (settled: boolean[]) => settled.filter(Boolean).length;
  if (results.every((result) => typeof result === "boolean")) {
    return count(results as boolean[]);
  }
  return Promise.all(
    results.map((result) => Promise.resolve(result).catch(() => false)),
  ).then(count);
}

/**
 * Send a request to each chat and count the ones that took it. A chat whose
 * send has not answered yet still looks idle, so `pending` keeps a second
 * panel from asking it again meanwhile.
 */
export function askEachOnce(
  ids: string[],
  pending: Set<string>,
  send: (id: string) => boolean | Promise<boolean>,
): number | Promise<number> {
  return countAccepted(
    ids
      .filter((id) => !pending.has(id))
      .map((id) => {
        const accepted = send(id);
        if (typeof accepted === "boolean") {
          return accepted;
        }
        pending.add(id);
        const release = () => {
          pending.delete(id);
        };
        return accepted.finally(release);
      }),
  );
}

/** Replace the checkpoint store's trailing session IDs with current chat titles. */
export function nameBlockingChats(
  text: string,
  titleOf: (sessionId: string) => string | undefined,
): string {
  const marker = chatMarker.exec(text);
  if (!marker) {
    return text;
  }

  const names: string[] = [];
  let missing = false;
  for (const id of marker[1].split(",")) {
    const title = titleOf(id);
    if (title === undefined) {
      missing = true;
    } else {
      names.push(`"${title.trim() || "Untitled chat"}"`);
    }
  }
  if (missing) {
    names.push("a chat that is no longer open");
  }
  return `${text.slice(0, marker.index)}Working here: ${names.join(", ")}.`;
}

export function nameRewindBlockers(
  error: unknown,
  titleOf: (sessionId: string) => string | undefined,
): Error {
  const original = error instanceof Error ? error : new Error(String(error));
  const ids = blockingChatIds(original.message);
  if (!ids.length) {
    return original;
  }
  return new BlockedByChats(nameBlockingChats(original.message, titleOf), ids);
}
