// The phone host joins the device and command with a colon. Neither a
// persisted queue id nor an app request id permits one. Encode all bytes
// so two phones using the same command number still have distinct ids.
export function phoneRequestId(id: string) {
  if (!id.includes(":")) {
    return id;
  }
  return "mobile-" + Array.from(new TextEncoder().encode(id), byte => byte.toString(16).padStart(2, "0")).join("");
}

// After a restart the row is restored without its original submit options.
// Only phone rows carry the app request id as the queue id in these forms.
export function queuedPhoneRequest(id: string): string | undefined {
  return /^(?:mobile-(?:[a-f0-9]{2})+|phone-[A-Za-z0-9_-]+)$/.test(id) ? id : undefined;
}

// The runtime can already say "starting" while the desktop is still
// checking the project. A retry must get that check's real answer.
const starting = new Map<string, Promise<boolean>>();

export function trackPhoneSend(chatId: string, requestId: string, answer: Promise<boolean>) {
  const key = JSON.stringify([chatId, requestId]);
  const pending = answer.catch(() => false);
  starting.set(key, pending);
  void pending.then(() => {
    if (starting.get(key) === pending) {
      starting.delete(key);
    }
  });
}

export function pendingPhoneSend(chatId: string, requestId: string | undefined) {
  return requestId ? starting.get(JSON.stringify([chatId, requestId])) : undefined;
}
