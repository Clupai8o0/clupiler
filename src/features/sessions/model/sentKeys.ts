import { hideKeys } from "../../../shared/lib/pastedKeys";

// Where a key sits is known exactly only while its message is being
// written. A key sent on purpose straight after a word ("Bearersk-...") is
// one no later scan would find, so the hidden form of such a message is
// kept for this run of the app. Bringing the message back (Up arrow, Edit)
// then never puts the key in a draft that is saved to disk.
const KEPT = 50;
const sent = new Map<string, string>();

function plain(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

export function rememberSentKeys(text: string, masked: string): void {
  const message = plain(text);
  const hidden = plain(masked);
  if (message === hidden) {
    return;
  }
  sent.delete(message);
  sent.set(message, hidden);
  if (sent.size > KEPT) {
    sent.delete(sent.keys().next().value as string);
  }
}

/** A sent message, as it may go back into the message box. */
export function hideSentKeys(text: string): string {
  return sent.get(plain(text)) ?? hideKeys(text).text;
}
