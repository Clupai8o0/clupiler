import { useContext, useEffect, useState } from "react";
import { IS_MAC, IS_WIN } from "../../../platform/tauri/platform";
import {
  AGAIN_CHOICES,
  AGAIN_MS_KEY,
  loadAgainDelay,
  saveAgainDelay,
} from "../../needsYou/model/againDelay";
import {
  cachedNotificationPermission,
  loadNotificationsEnabled,
  openNotificationSettings,
  probeNotificationPermission,
  requestNotificationPermission,
  saveNotificationsEnabled,
  type NotificationPermission,
} from "../../notifications/model/notifications";
import { ProjectNotificationSettings } from "../../notifications/ui/ProjectNotificationSettings";
import type { RecentProject } from "../../projects/model/recents";
import { hasRingBridge, useRingStatus } from "../../ringPlaces/model/ringPlaces";
import { RingPanel, useRingForm } from "../../ringPlaces/ui/RingButton";
import { isFeatureOn } from "../../switches/model/featureSwitches";
import { PREFERENCES_APPLIED } from "../../sync/model/settings";
import { usePreferenceValue } from "../hooks/usePreferenceValue";
import { loadSoundsEnabled, saveSoundsEnabled } from "../model/sounds";
import {
  Group,
  RevealedSetting,
  Row,
  Select,
  settingDomId,
  Toggle,
} from "./settingsControls";

/** Sounds, banners, reminders and what each project may alert about. */
export function NotificationsPage({
  cwd,
  recents,
  notificationProjectPath,
  notificationSettingsRequest,
}: {
  cwd: string;
  recents?: RecentProject[];
  notificationProjectPath?: string | null;
  notificationSettingsRequest?: number;
}) {
  const revealed = useContext(RevealedSetting);
  return (
    <>
      <Group title="Alerts">
        <SoundsRow />
        <BannersRow />
        <AgainRow />
      </Group>
      {isFeatureOn("ringPlaces") && hasRingBridge() ? <RingPlaces /> : null}
      <div
        id={settingDomId("project-notifications")}
        data-setting-id="project-notifications"
        className="pt-8"
      >
        <ProjectNotificationSettings
          cwd={cwd}
          recents={recents}
          notificationProjectPath={notificationProjectPath}
          notificationSettingsRequest={notificationSettingsRequest}
          highlighted={revealed === "project-notifications"}
        />
      </div>
    </>
  );
}

function SoundsRow() {
  const [on, setOn] = useState(loadSoundsEnabled);
  useEffect(() => {
    const reload = () => setOn(loadSoundsEnabled());
    window.addEventListener(PREFERENCES_APPLIED, reload);
    return () => window.removeEventListener(PREFERENCES_APPLIED, reload);
  }, []);
  return (
    <Row
      id="sounds"
      label="Sounds"
      description="Short sounds when a turn finishes, a project needs you or an update is ready. Switches click too."
    >
      <Toggle
        label="Sounds"
        on={on}
        onChange={(next) => {
          saveSoundsEnabled(next);
          setOn(next);
        }}
      />
    </Row>
  );
}

function BannersRow() {
  const [on, setOn] = useState(loadNotificationsEnabled);
  const [permission, setPermission] = useState<NotificationPermission>(
    cachedNotificationPermission,
  );

  // The user may flip the switch in System Settings and come back: re-read
  // the OS state whenever the window regains focus while the toggle is on.
  useEffect(() => {
    if (!on) return;
    const refresh = () => {
      void probeNotificationPermission().then(setPermission);
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [on]);

  return (
    <Row
      id="notifications"
      label="Banners"
      description="A notification when an agent finishes or needs you while you are looking elsewhere, or when a reminder is due. Click it to open the chat."
    >
      {on && permission === "denied" ? <NotificationsBlocked /> : null}
      {on && permission === "unsupported" ? (
        <span className="text-[12px] text-content/45">
          Not available on this platform
        </span>
      ) : null}
      <Toggle
        label="Banners"
        on={on}
        onChange={(next) => {
          saveNotificationsEnabled(next);
          setOn(next);
          if (next) void requestNotificationPermission().then(setPermission);
        }}
      />
    </Row>
  );
}

function delayLabel(delay: number): string {
  if (!Number.isFinite(delay)) return "Never";
  return delay < 60_000
    ? `After ${Math.round(delay / 1000)} sec`
    : `After ${Math.round(delay / 60_000)} min`;
}

function AgainRow() {
  const delay = usePreferenceValue(AGAIN_MS_KEY, loadAgainDelay);
  const choices = AGAIN_CHOICES.includes(delay)
    ? AGAIN_CHOICES
    : [delay, ...AGAIN_CHOICES];
  return (
    <Row
      id="alert-again"
      label="Remind me again"
      description="Alerts you once more when an agent is still waiting for your answer."
    >
      <Select
        label="Remind me again"
        value={String(delay)}
        options={choices.map((choice) => ({
          value: String(choice),
          label: delayLabel(choice),
        }))}
        onChange={(value) => saveAgainDelay(Number(value))}
      />
    </Row>
  );
}

function RingPlaces() {
  const status = useRingStatus();
  const form = useRingForm();
  return (
    <Group
      id="ring-places"
      title="When sounds play"
      description="Let sounds play only at places you save, like home. Everywhere else MonoCode stays quiet."
    >
      <div className="px-4 py-3.5 text-[12px] text-content">
        {status ? (
          <RingPanel status={status} form={form} />
        ) : (
          <p className="text-content/60">Checking where you are…</p>
        )}
      </div>
    </Group>
  );
}

/** macOS keeps the decision after the first prompt; only System Settings can flip it. Windows toasts are governed by Settings > Notifications. */
function NotificationsBlocked() {
  return (
    <span className="flex items-center gap-2 text-[12px] text-content/45">
      Permission needed
      {IS_MAC || IS_WIN ? (
        <button
          type="button"
          onClick={() => {
            void openNotificationSettings().catch(() => {});
          }}
          className="rounded-md border border-content/10 px-2 py-1 text-content/70 hover:bg-content/10 hover:text-content"
        >
          Open System Settings
        </button>
      ) : null}
    </span>
  );
}
