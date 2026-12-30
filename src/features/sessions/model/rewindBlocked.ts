/** Replace the checkpoint store's trailing session IDs with current chat titles. */
export function nameRewindBlockers(
  error: unknown,
  titleOf: (sessionId: string) => string | undefined,
): Error {
  const original = error instanceof Error ? error : new Error(String(error));
  const marker = /\[chats:([\w-]+(?:,[\w-]+)*)\]$/.exec(original.message);
  if (!marker) {
    return original;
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
  return new Error(
    `${original.message.slice(0, marker.index)}Working here: ${names.join(", ")}.`,
  );
}
