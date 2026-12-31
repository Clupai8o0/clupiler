import React from "react";
import ReactDOM from "react-dom/client";
import { ErrorBoundary } from "../../platform/errors/ErrorBoundary";
import { installGlobalErrorCapture } from "../../platform/errors/report";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  applyAccentColor,
  activateWindowAppearance,
  applyBodyGlass,
  applySidebarBlur,
  applySidebarOpacity,
  applyThemeDarkLightness,
  applyThemePreference,
  applyThemeTint,
  loadAccentColor,
  loadBodyGlass,
  loadSidebarBlur,
  loadSidebarOpacity,
  loadThemeDarkLightness,
  loadThemeHue,
  loadThemePreference,
  loadThemeSaturation,
  watchSystemColorScheme,
} from "../settings/model/appearance";
import { FloatingMonoChat } from "./ui/FloatingMonoChat";
import { tauriChatStateBackend } from "../sessions/data/chatStateBackend";
import { flushChatState, setChatStateBackend } from "../sessions/data/chatStateStore";
import { homeDir } from "../../platform/tauri/fs";
import { setHomeDir } from "../../shared/lib/paths";
import { installNativeContextMenuGuard } from "../../shared/lib/nativeContextMenu";
import "../../styles/index.css";

const uninstallErrorCapture = installGlobalErrorCapture();
if (import.meta.hot) {
  import.meta.hot.dispose(uninstallErrorCapture);
}

let appearanceKey = "";
function applyFloatingAppearance() {
  const nextKey = JSON.stringify([
    loadAccentColor(),
    loadThemeHue(),
    loadThemeSaturation(),
    loadThemeDarkLightness(),
    loadThemePreference(),
    loadSidebarOpacity(),
    loadSidebarBlur(),
    loadBodyGlass(),
  ]);
  if (nextKey === appearanceKey) return;
  appearanceKey = nextKey;
  document.documentElement.classList.add("is-mac");
  applyAccentColor(loadAccentColor());
  applyThemeTint(loadThemeHue(), loadThemeSaturation());
  applyThemeDarkLightness(loadThemeDarkLightness());
  applySidebarOpacity(loadSidebarOpacity());
  applySidebarBlur(loadSidebarBlur());
  applyBodyGlass(loadBodyGlass());
  const scheme = applyThemePreference(loadThemePreference());
  activateWindowAppearance();
  void getCurrentWindow()
    .setTheme(scheme)
    .catch(() => undefined);
}

applyFloatingAppearance();
watchSystemColorScheme();
installNativeContextMenuGuard();
window.addEventListener("storage", applyFloatingAppearance);
void homeDir()
  .then(setHomeDir)
  .catch(() => undefined);
// This window keeps its own typed text and attached files. Each chat's are
// read when it is shown (FloatingMonoChat), never all at start: another
// window may have sent them since. It is outside the main window's quit, so
// it writes what is waiting whenever it is left.
setChatStateBackend(tauriChatStateBackend);
const saveTyped = () => {
  void flushChatState().catch(() => undefined);
};
window.addEventListener("blur", saveTyped);
window.addEventListener("pagehide", saveTyped);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") saveTyped();
});
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      <FloatingMonoChat onShown={applyFloatingAppearance} />
    </ErrorBoundary>
  </React.StrictMode>,
);
