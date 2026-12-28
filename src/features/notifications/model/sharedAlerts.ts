const KEY = "monocode.shared-alerts.v1";
const MAX = 200;

/** For what every window sees: true the first time any window claims this alert.
 * A window that opens or takes over later knows nothing of what was sent. */
export function claimSharedAlert(alert: string): boolean {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    const sent = Array.isArray(value) ? value : [];
    if (sent.includes(alert)) return false;
    localStorage.setItem(KEY, JSON.stringify([...sent, alert].slice(-MAX)));
  } catch {
    // Without storage, a repeat is better than no alert.
  }
  return true;
}
