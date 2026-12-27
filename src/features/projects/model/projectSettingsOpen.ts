/** Asks the window to open one project's page in Settings. */
export const OPEN_PROJECT_SETTINGS_EVENT = "monocode:open-project-settings";

export function openProjectSettings(path: string): void {
  window.dispatchEvent(
    new CustomEvent<string>(OPEN_PROJECT_SETTINGS_EVENT, { detail: path }),
  );
}
