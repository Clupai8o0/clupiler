import { listen, type EventCallback, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";

/**
 * Listens for an event sent to this window. An app-wide `listen` also hears
 * what is sent to every other window, so with two windows open a request
 * meant for one of them (from the phone, from an agent's CLI) would be acted
 * on by both: a message sent twice, a chat opened where it does not run.
 * An event sent to all windows is still heard.
 */
export function listenInThisWindow<T>(
  event: string,
  handler: EventCallback<T>,
): Promise<UnlistenFn> {
  let label: string | undefined;
  try {
    label = getCurrentWebviewWindow().label;
  } catch {
    // Not in an app window (a test, a browser): there is only this page.
    label = undefined;
  }
  return label
    ? listen<T>(event, handler, { target: { kind: "WebviewWindow", label } })
    : listen<T>(event, handler);
}
