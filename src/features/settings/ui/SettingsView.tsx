import { invoke } from "@tauri-apps/api/core";
import { MoveInPanel } from "../../moveIn/ui/MoveIn";
import { createPortal } from "react-dom";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ConnectionsSettings } from "../../connections/ui/ConnectionsSettings";
import { SyncSettings } from "../../sync/ui/SyncSettings";
import { PREFERENCES_APPLIED } from "../../sync/model/settings";
import { MobileSettings } from "../../mobile/ui/MobileSettings";
import { LearnSettingsSection } from "../../learning/ui/LearnSettingsSection";
import { recheckHealth } from "../../accountHealth/model/healthStore";
import { AccountHealthSettings } from "../../accountHealth/ui/AccountHealthSettings";
import { ReopenBrowserButton } from "../../sessions/ui/ReopenBrowserButton";
import type { HealthSection } from "../../accountHealth/ui/HealthActions";
import { ask } from "@tauri-apps/plugin-dialog";
import {
  ArrowDownCircle,
  Check,
  ImagePlus,
  Loader,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  X,
} from "../../../shared/ui/icons";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { HarnessIcon } from "../../sessions/ui/HarnessIcon";
import {
  ColorPickerPopover,
  ColorSwatchRow,
} from "../../../shared/ui/ColorPickerPopover";
import { Popover } from "../../../shared/ui/Popover";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { JiraSettings } from "./JiraSettings";
import { GradientBlurBackground } from "./GradientBlurBackground";
import { McpSettings } from "./McpSettings";
import { ModelRolesSettings, ProjectModelRoles } from "./ModelRolesSettings";
import { AgentList } from "./AgentList";
import { AddedAgentsPage } from "../../addedAgents/ui/AddedAgentsPage";
import { ModelProvidersPage } from "../../providers/ui/ModelProvidersPage";
import { NotificationsPage } from "./NotificationsPage";
import { ProjectsSettings } from "../../projects/ui/ProjectsSettings";
import { ProjectNotificationCard } from "../../notifications/ui/ProjectNotificationSettings";
import { usePreferenceValue } from "../hooks/usePreferenceValue";
import {
  CONTEXT_MARK_CHOICES,
  CONTEXT_MARK_KEY,
  handoffContextMark,
  saveHandoffContextMark,
} from "../../sessions/model/freshHandoff";
import {
  RESUME_AT_RESET_DEFAULT_KEY,
  resumeAtResetDefault,
  setResumeAtResetDefault,
} from "../../sessions/model/usageLimit";
import { InboxProviderMark } from "../../inbox/ui/InboxProviderMark";
import { RemoveProjectDialog } from "../../projects/ui/RemoveProjectDialog";
import { WindowControls } from "../../../app/shell/WindowControls";
import { useLockOverscroll } from "../../../shared/hooks/useLockOverscroll";
import { useColorScheme } from "../../../shared/hooks/useColorScheme";
import {
  WORKSPACE_THEMES,
  WORKSPACE_THEME_DEFAULT,
  isWorkspaceThemeId,
  type WorkspacePalette,
  type WorkspaceThemeId,
} from "../model/workspaceThemes";
import {
  SOLID_DEFAULT_PALETTE,
  type SolidPalette,
} from "../model/solidTheme";
import { SolidPaletteEditor } from "./SolidPaletteEditor";
import {
  Group,
  PageHeader,
  RevealedSetting,
  Row,
  Segmented,
  Select,
  Slider,
  Toggle,
  settingDomId,
} from "./settingsControls";
import {
  applyChatBackground,
  applyChatBackgroundEmptyOpacity,
  applyChatBackgroundSessionOpacity,
  applyChatBackgroundScope,
  applyDiffPalette,
  applyAccentColor,
  applyBodyGlass,
  applySidebarBlur,
  applySidebarOpacity,
  applyThemeDarkLightness,
  applyThemePreference,
  applyThemeTint,
  applyWorkspaceTheme,
  applySolidTheme,
  SOLID_THEME_DEFAULT,
  loadSolidPalette,
  loadSolidTheme,
  saveSolidPalette,
  saveSolidTheme,
  BODY_GLASS_DEFAULT,
  INSET_LAYOUT_DEFAULT,
  INSET_GLASS_DEFAULT,
  ACCENT_COLOR_DEFAULT,
  CHAT_BACKGROUND_EMPTY_OPACITY_DEFAULT,
  CHAT_BACKGROUND_OPACITY_MAX,
  CHAT_BACKGROUND_OPACITY_MIN,
  CHAT_BACKGROUND_SESSION_OPACITY_DEFAULT,
  CHAT_BACKGROUND_SCOPE_DEFAULT,
  THEME_PREFERENCE_DEFAULT,
  chatBackgroundSrc,
  loadBodyGlass,
  loadInsetLayout,
  loadInsetGlass,
  loadAccentColor,
  loadChatBackgroundEmptyOpacity,
  loadChatBackgroundPath,
  loadChatBackgroundSessionOpacity,
  loadChatBackgroundScope,
  loadDiffPalette,
  loadNewThreadBackgroundEffect,
  loadThemeDarkLightness,
  loadThemePreference,
  loadSidebarBlur,
  loadSidebarOpacity,
  loadThemeHue,
  loadThemeSaturation,
  loadWorkspaceTheme,
  loadTranscriptLayout,
  loadTranscriptAnchor,
  saveBodyGlass,
  saveInsetLayout,
  saveInsetGlass,
  subscribeInsetLayout,
  saveAccentColor,
  saveChatBackgroundEmptyOpacity,
  saveChatBackgroundPath,
  saveChatBackgroundSessionOpacity,
  saveChatBackgroundScope,
  saveDiffPalette,
  setNewThreadBackgroundEffect,
  saveThemeDarkLightness,
  saveThemePreference,
  saveSidebarBlur,
  saveSidebarDensity,
  saveSidebarOpacity,
  saveThemeHue,
  saveThemeSaturation,
  saveWorkspaceTheme,
  useSidebarDensity,
  isLightScheme,
  saveTranscriptLayout,
  saveTranscriptAnchor,
  syncNativeGlass,
  TRANSCRIPT_ANCHOR_CHANGE_EVENT,
  loadShowExcludedFiles,
  saveShowExcludedFiles,
  SHOW_EXCLUDED_FILES_DEFAULT,
  SIDEBAR_BLUR_DEFAULT,
  SIDEBAR_BLUR_MAX,
  SIDEBAR_BLUR_MIN,
  SIDEBAR_DENSITY_DEFAULT,
  SIDEBAR_OPACITY_DEFAULT,
  SIDEBAR_OPACITY_MAX,
  SIDEBAR_OPACITY_MIN,
  THEME_DARK_LIGHTNESS_DEFAULT,
  THEME_DARK_LIGHTNESS_MAX,
  THEME_DARK_LIGHTNESS_MIN,
  THEME_HUE_DEFAULT,
  THEME_HUE_MAX,
  THEME_HUE_MIN,
  THEME_SATURATION_DEFAULT,
  THEME_SATURATION_MAX,
  THEME_SATURATION_MIN,
  type ThemePreference,
  type ChatBackgroundScope,
  DIFF_PALETTE_DEFAULT,
  type DiffPalette,
  NEW_THREAD_BACKGROUND_EFFECTS,
  NEW_THREAD_BACKGROUND_EFFECT_LABELS,
  NEW_THREAD_BACKGROUND_EFFECT_DESCRIPTIONS,
  NEW_THREAD_BACKGROUND_EFFECT_DEFAULT,
  type NewThreadBackgroundEffect,
  type TranscriptLayout,
} from "../model/appearance";
import {
  pickAndSaveChatBackground,
  removeChatBackground,
} from "../../projects/model/chatBackground";
import {
  applyUiScale,
  loadUiScale,
  saveUiScale,
  subscribeUiScale,
  UI_SCALE_DEFAULT,
  UI_SCALE_PERCENTS,
} from "../model/uiScale";
import {
  enforceHarnessIdleLimit,
} from "../../../integrations/harness/core/registry";
import { loginHarness } from "../../../integrations/harness/core/auth";
import {
  prettyCwd,
  projectKey,
  projectName,
} from "../../../shared/lib/paths";
import { IS_LINUX, IS_MAC, IS_WIN } from "../../../platform/tauri/platform";
import {
  loadArchivedProjects,
  looksLikeProject,
  subscribeArchivedProjects,
  type ArchivedProject,
  type RecentProject,
} from "../../projects/model/recents";
import {
  harnessTitle,
  sessionDisplayTitle,
} from "../../sessions/model/session";
import {
  newProviderAccount,
  providerAccounts,
  PROVIDER_ACCOUNT_PROVIDERS,
  removeProviderAccount,
  renameProviderAccount,
  saveProviderAccount,
  subscribeProviderAccounts,
  supportsAccountProfiles,
  type ProviderAccount,
  type ProviderAccountProvider,
} from "../../providers/model/providerAccounts";
import { removeProviderAccountCredentials } from "../../providers/model/providerAccountCredentials";
import {
  identityKey,
  identityOrganizationTag,
  useProviderAccountIdentities,
} from "../../providers/model/providerAccountIdentity";
import { ProviderAccountSubtitle } from "../../providers/ui/ProviderAccountSubtitle";
import {
  saveComposerAutocorrect,
  savePacedReveal,
  usePacedReveal,
  saveMaskEmails,
  saveNewLayoutPromptDismissed,
  saveRailMonosPinned,
  saveShowRemainingUsage,
  useComposerAutocorrect,
  useMaskEmails,
  useRailMonosPinned,
  useShowRemainingUsage,
} from "../model/displayPrefs";
import {
  accountStatus,
  accountUsageKey,
  useProviderAccountUsage,
} from "../../providers/model/accountUsage";
import { clearCachedRateLimits } from "../../providers/model/rateLimitsCache";
import {
  AccountStatusLabel,
  AccountUsageMeters,
  AccountUsageRefresh,
} from "../../providers/ui/ProviderAccountUsage";
import {
  loadSessionSidebarFilters,
  saveSessionSidebarFilters,
} from "../../sessions/model/sessionFilters";
import type { SessionSummary } from "../../sessions/data/sessionStore";
import {
  clearInboxCache,
  githubStatus,
  type GithubStatus,
} from "../../inbox/model/githubTasks";
import {
  disconnectGitlab,
  gitlabConnected,
  saveGitlabConfig,
} from "../../inbox/model/gitlab";
import {
  azureDevOpsConnected,
  disconnectAzureDevOps,
  saveAzureDevOpsConfig,
} from "../../inbox/model/azureDevOps";
import {
  disconnectLinear,
  LINEAR_CHANGE_EVENT,
  linearConnected,
  listLinearTeams,
  loadHiddenLinearTeamIds,
  notifyLinearChange,
  saveHiddenLinearTeamIds,
  saveLinearToken,
  type LinearTeam,
} from "../../inbox/model/linear";
import {
  loadTabGroupLabels,
  resolveTabGroupLabel,
} from "../../workspace/model/tabGroups";
import { PixelMascot } from "../../projects/ui/PixelMascot";
import {
  defaultMonoName,
  listMonos,
  monoLook,
  monoProjectsPhrase,
  monosSnapshot,
  subscribeMonos,
  updateMono,
  type Mono,
} from "../../monos/model/mono";
import { resetMonoDefaults } from "../../monos/model/monoFiles";
import { ConfirmReset } from "../../monos/ui/ConfirmReset";
import {
  savePowerMode,
  usePowerState,
  type PowerMode,
} from "../../power/model/powerMode";
import { KeepAwakeRow } from "./KeepAwakeRow";
import {
  filterKeybindings,
  currentKeybindings,
  loadClaudeHooks,
  loadIdleAgentLimit,
  BREAKER_OPTIONS,
  loadBreakerSetting,
  saveBreakerSetting,
  loadCloseToTray,
  loadCollapsedProjectRailMode,
  loadProjectRailSort,
  subscribeProjectRailSort,
  loadComposerRunner,
  loadDiffViewer,
  loadFileTabMode,
  loadFollowUpBehavior,
  loadFormatOnSave,
  loadGridArcadeEnabled,
  loadModelControls,
  loadMonosEnabled,
  loadMonoMenuBarIcon,
  loadKeybindingOverrides,
  saveMonoMenuBarIcon,
  subscribeMonoMenuBarIcon,
  loadQuickComposerEnabled,
  loadQuickComposerShortcut,
  loadTabAnimationsEnabled,
  saveClaudeHooks,
  saveIdleAgentLimit,
  IDLE_AGENT_LIMITS,
  type IdleAgentLimit,
  saveCloseToTray,
  saveCollapsedProjectRailMode,
  saveProjectRailSort,
  saveComposerRunner,
  saveDiffViewer,
  saveFileTabMode,
  saveFollowUpBehavior,
  saveFormatOnSave,
  saveGridArcadeEnabled,
  saveModelControls,
  saveMonosEnabled,
  subscribeMonosEnabled,
  saveKeybindingOverride,
  validateKeybindingShortcut,
  saveQuickComposerEnabled,
  saveQuickComposerShortcut,
  subscribeKeybindings,
  type KeybindingOverride,
  saveTabAnimationsEnabled,
  searchSettings,
  CLASSIC_LAYOUT_HIDDEN_SETTINGS,
  INSET_LAYOUT_HIDDEN_SETTINGS,
  SOLID_HIDDEN_SETTINGS,
  settingsSectionDescription,
  settingsSectionLabel,
  COLLAPSED_PROJECT_RAIL_MODE_DEFAULT,
  type CollapsedProjectRailMode,
  PROJECT_RAIL_SORT_DEFAULT,
  type ProjectRailSort,
  type DiffViewer,
  type FileTabMode,
  type FollowUpBehavior,
  type ModelControls,
  type SettingsSearchResult,
  type SettingsSectionId,
  loadAutosave,
  saveAutosave,
  subscribeAutosave,
} from "../model/settings";
import {
  setAutoAccount,
  useAutoAccount,
} from "../../providers/model/autoAccount";
import { setQuickComposerShortcut } from "../../quick-composer/model/quickComposer";
import {
  isGlobalShortcut,
  QUICK_COMPOSER_DEFAULT_SHORTCUT,
  quickComposerShortcutLabel,
  quickComposerShortcutPreview,
  shortcutFromKeyEvent,
} from "../../quick-composer/model/quickComposerShortcut";
import {
  installPendingUpdate,
  packageManagedInstall,
  packageManagerHint,
  readAppVersion,
  runUpdateFlow,
  subscribeMenuUpdates,
  type UpdaterSnapshot,
} from "../../../app/model/updater";

import { SkillsPage } from "../../skills/ui/SkillsPage";
import { FeaturesSettings } from "../../switches/ui/FeaturesSettings";
import { isFeatureOn } from "../../switches/model/featureSwitches";
import { WorktreesPage } from "../../source-control/ui/WorktreesPage";
import {
  removeWorktree,
  type RemoveWorktree,
} from "../../source-control/model/worktrees";
import type { Session } from "../../sessions/model/session";

/**
 * The `data-setting-id` Settings should reveal when it opens: one of the ids in
 * `SETTINGS_INDEX`. Inbox integrations pass their provider id.
 */
export type SettingsAnchor = string;

type Props = {
  section: SettingsSectionId;
  /** Card to scroll to; the General page is too long to land at the top. */
  anchor?: SettingsAnchor | null;
  /** Project to focus when opening notification settings from a quick action. */
  notificationProjectPath?: string | null;
  /** Changes for each quick action, including repeated requests for one project. */
  notificationSettingsRequest?: number;
  /** Project page to show, or its list for null. A new object is a new request. */
  projectRequest?: { path: string | null } | null;
  recents?: RecentProject[];
  cwd: string;
  sessions: SessionSummary[];
  liveSessions?: Session[];
  onRemoveWorktree?: RemoveWorktree;
  onCheckWorktreeRemoval?: RemoveWorktree;
  onDeleteWorktreeSessions?: (
    sessionIds: readonly string[],
  ) => Promise<boolean>;
  besideRail?: boolean;
  /**
   * The inset layout's title bar slot. When given, the breadcrumb and actions
   * render there in place of the tabs and the page drops its own header row;
   * `null` means the slot hasn't mounted yet, so neither shows for a frame.
   */
  headerHost?: HTMLElement | null;
  onClose: () => void;
  onReload: () => void;
  onShowSetup?: () => void;
  /** Lets search jump to a setting that lives on another page. */
  onSelectSection?: (section: SettingsSectionId) => void;
  onOpenSession: (sessionId: string) => void;
  onArchiveSession: (sessionId: string, archived: boolean) => void;
  onDeleteSession: (sessionId: string) => void;
  onArchiveProject?: (path: string) => void;
  onRestoreProject?: (path: string) => void;
  onDeleteProject?: (path: string) => void;
  onOpenWhatsNew: (version: string) => void;
  collapsedProjectRailMode?: CollapsedProjectRailMode;
  onCollapsedProjectRailModeChange?: (mode: CollapsedProjectRailMode) => void;
  projectRailSort?: ProjectRailSort;
  onProjectRailSortChange?: (sort: ProjectRailSort) => void;
};

/** Rows on the Projects list; the others belong to one project's page. */
const PROJECT_LIST_SETTINGS: ReadonlySet<string> = new Set([
  "project-list",
  "private-folders",
]);

export function SettingsView({
  section,
  anchor = null,
  notificationProjectPath = null,
  notificationSettingsRequest = 0,
  projectRequest = null,
  recents,
  cwd,
  sessions,
  liveSessions,
  onRemoveWorktree = removeWorktree,
  onCheckWorktreeRemoval,
  onDeleteWorktreeSessions,
  besideRail = false,
  headerHost,
  onClose,
  onReload,
  onShowSetup,
  onSelectSection,
  onOpenSession,
  onArchiveSession,
  onDeleteSession,
  onArchiveProject,
  onRestoreProject,
  onDeleteProject,
  onOpenWhatsNew,
  collapsedProjectRailMode,
  onCollapsedProjectRailModeChange,
  projectRailSort,
  onProjectRailSortChange,
}: Props) {
  const lockOverscroll = useLockOverscroll<HTMLDivElement>();
  const page = useRef<HTMLDivElement>(null);
  const [revealed, setRevealed] = useState<string | null>(anchor);
  // The project whose own page is open; null shows the list.
  const [openProject, setOpenProject] = useState<string | null>(
    projectRequest?.path ?? null,
  );
  const project = section === "projects" ? openProject : null;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const appearance = useAppearanceSettings(
    collapsedProjectRailMode,
    onCollapsedProjectRailModeChange,
    projectRailSort,
    onProjectRailSortChange,
  );

  useEffect(() => setRevealed(anchor), [anchor, notificationSettingsRequest]);

  useEffect(() => {
    if (projectRequest) setOpenProject(projectRequest.path);
  }, [projectRequest]);

  // Coming back to Projects later starts at the list again.
  const lastSection = useRef(section);
  useEffect(() => {
    if (lastSection.current === "projects" && section !== "projects") {
      setOpenProject(null);
    }
    lastSection.current = section;
  }, [section]);

  // Each page starts at its top. Before every effect that may scroll on, in
  // here or on the page itself.
  useLayoutEffect(() => {
    page.current?.parentElement?.scrollTo?.({ top: 0 });
  }, [section, project]);

  // Section is a dependency so a search result on another page scrolls once
  // that page has mounted the row.
  useEffect(() => {
    if (!revealed) return;
    const scroll = () => {
      const row = document.getElementById(settingDomId(revealed));
      row?.scrollIntoView?.({ block: "center" });
      return !!row;
    };
    // Some rows appear only once their saved settings are read.
    let waiting: MutationObserver | undefined;
    // A project quick action lets the project card focus itself after discovery.
    if (
      !(revealed === "project-notifications" && notificationProjectPath) &&
      !scroll() &&
      page.current
    ) {
      waiting = new MutationObserver(() => {
        if (scroll()) waiting?.disconnect();
      });
      waiting.observe(page.current, { childList: true, subtree: true });
    }
    const timer = window.setTimeout(() => setRevealed(null), 1800);
    return () => {
      waiting?.disconnect();
      window.clearTimeout(timer);
    };
  }, [
    revealed,
    section,
    project,
    notificationProjectPath,
    notificationSettingsRequest,
  ]);

  const onReveal = useCallback(
    (next: SettingsSectionId, settingId: string | null) => {
      if (next !== section) onSelectSection?.(next);
      let target = settingId;
      if (next === "projects") {
        const onList =
          settingId === null || PROJECT_LIST_SETTINGS.has(settingId);
        // A project's own setting opens the project you are looking at, or
        // the one behind Settings.
        const path = onList
          ? null
          : (project ?? (looksLikeProject(cwd) ? cwd : null));
        setOpenProject(path);
        if (!onList && !path) target = "project-list";
      }
      setRevealed(target);
    },
    [cwd, onSelectSection, project, section],
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
    };
    // Let dialogs and other Settings controls handle Escape first.
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // The breadcrumb and page actions, in the page's own header row or the
  // inset title bar. There the bar already sits 6px past the rail, and the
  // card ends 6px short of the window, so the padding keeps both ends 10px
  // inside the card's edges.
  const inTitleBar = headerHost !== undefined;
  const settingsHeader = (
    <>
      <div
        className={`flex min-w-0 flex-1 items-center gap-2 text-[13px] ${
          inTitleBar ? "pr-3 pl-1" : "px-3"
        }`}
      >
        <span className="shrink-0 text-content/45">Settings</span>
        <span aria-hidden className="shrink-0 text-content/25">
          /
        </span>
        {project ? (
          <>
            <button
              type="button"
              onClick={() => setOpenProject(null)}
              className="shrink-0 rounded text-content/45 hover:text-content focus-visible:outline-2 focus-visible:outline-accent"
              data-tauri-drag-region="false"
            >
              {settingsSectionLabel(section)}
            </button>
            <span aria-hidden className="shrink-0 text-content/25">
              /
            </span>
            <span className="min-w-0 truncate text-content">
              {projectLabel(project)}
            </span>
          </>
        ) : (
          <span className="min-w-0 truncate text-content">
            {settingsSectionLabel(section)}
          </span>
        )}
      </div>
      <div
        className={`flex shrink-0 items-center gap-1.5 ${
          inTitleBar ? "pr-4" : "pr-2"
        }`}
        data-tauri-drag-region="false"
      >
        {section === "appearance" ? (
          <button
            type="button"
            onClick={appearance.restoreDefaults}
            className="flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-[12px] text-content/50 hover:bg-content/10 hover:text-content"
          >
            <RotateCcw className="size-3.5" strokeWidth={1.75} />
            Restore defaults
          </button>
        ) : null}
        <SettingsSearch onReveal={onReveal} />
      </div>
    </>
  );

  return (
    <div
      role="region"
      aria-label="Settings"
      data-app-settings
      className="flex min-h-0 min-w-0 flex-1 flex-col text-content"
    >
      {headerHost !== undefined ? (
        headerHost &&
        createPortal(
          <div className="flex h-full min-w-0 flex-1 items-center">
            {settingsHeader}
          </div>,
          headerHost,
        )
      ) : (
        <div
          className="flex h-10 shrink-0 select-none items-center border-b border-stroke"
          data-tauri-drag-region="deep"
        >
          {IS_MAC && !besideRail ? <div className="w-[78px] shrink-0" /> : null}
          {settingsHeader}
          {IS_MAC ? null : <WindowControls />}
        </div>
      )}

      {section === "skills" ? (
        <SkillsPage
          key={cwd}
          cwd={cwd}
          header={
            <PageHeader
              title={settingsSectionLabel(section)}
              description={settingsSectionDescription(section)}
            />
          }
        />
      ) : (
        <RevealedSetting.Provider value={revealed}>
          <div
            ref={lockOverscroll}
            className="@container/settings min-h-0 flex-1 overflow-y-auto overscroll-none"
          >
            <div
              ref={page}
              className="mx-auto w-full max-w-3xl px-5 py-6 pb-16 @min-[560px]/settings:px-8 @min-[560px]/settings:py-8"
            >
              {project ? null : (
                <PageHeader
                  title={settingsSectionLabel(section)}
                  description={settingsSectionDescription(section)}
                />
              )}
              {section === "general" ? (
                <GeneralPage
                  onOpenWhatsNew={onOpenWhatsNew}
                  onReload={onReload}
                  onShowSetup={onShowSetup}
                />
              ) : null}
              {section === "features" ? <FeaturesSettings /> : null}
              {section === "connections" ? (
                <div className="flex flex-col gap-10">
                  <ConnectionsSettings />
                  <MobileSettings />
                  <Group
                    id="profile-sync"
                    title="Sync"
                    description="Keep settings, Monos and your project list the same on your computers. Accounts, chats, memory, habits and private projects stay on this one."
                  >
                    <SyncSettings Row={Row} Toggle={Toggle} Select={Select} />
                  </Group>
                </div>
              ) : null}
              {section === "notifications" ? (
                <NotificationsPage
                  cwd={cwd}
                  recents={recents}
                  notificationProjectPath={notificationProjectPath}
                  notificationSettingsRequest={notificationSettingsRequest}
                />
              ) : null}
              {section === "projects" ? (
                <ProjectsSettings
                  cwd={cwd}
                  recents={recents}
                  project={project}
                  onProjectChange={setOpenProject}
                  onArchiveProject={onArchiveProject}
                  onDeleteProject={onDeleteProject}
                >
                  {project ? (
                    <>
                      <AgentList project={project} />
                      <ProjectModelRoles project={project} />
                      <ProjectNotificationCard path={project} />
                    </>
                  ) : null}
                </ProjectsSettings>
              ) : null}
              {section === "appearance" ? (
                <AppearancePage appearance={appearance} />
              ) : null}
              {section === "learn" && isFeatureOn("learn") ? (
                <LearnSettingsSection {...learnSettingsControls} />
              ) : null}
              {section === "chat" ? <ChatPage /> : null}
              {section === "keybindings" ? <KeybindingsPage /> : null}
              {section === "monos" ? <MonosPage /> : null}
              {section === "models" ? (
                <ModelRolesSettings
                  onOpenProjects={() => onReveal("projects", "project-list")}
                />
              ) : null}
              {section === "mcp" ? (
                <McpSettings cwd={cwd} recents={recents} />
              ) : null}
              {section === "providers" ? (
                <ProvidersPage
                  onOpenSettings={(target) => onReveal(
                    target === "agents" ? "projects" : target,
                    target === "providers" ? "provider-accounts" : null,
                  )}
                />
              ) : null}
              {section === "model-providers" ? <ModelProvidersPage /> : null}
              {section === "added-agents" ? <AddedAgentsPage /> : null}
              {section === "worktrees" ? (
                <WorktreesPage
                  cwd={cwd}
                  recents={recents}
                  liveSessions={liveSessions}
                  onRemove={onRemoveWorktree}
                  onCheckRemove={onCheckWorktreeRemoval}
                  onDeleteSessions={onDeleteWorktreeSessions}
                />
              ) : null}
              {section === "inbox" ? (
                <InboxPage
                  onOpenFeature={(id) => onReveal("features", `feature-${id}`)}
                />
              ) : null}
              {section === "archive" ? (
                <ArchivePage
                  cwd={cwd}
                  sessions={sessions}
                  onOpenSession={onOpenSession}
                  onArchiveSession={onArchiveSession}
                  onDeleteSession={onDeleteSession}
                  onRestoreProject={onRestoreProject}
                  onDeleteProject={onDeleteProject}
                />
              ) : null}
            </div>
          </div>
        </RevealedSetting.Provider>
      )}
    </div>
  );
}

/** Jumps to any setting by name, including ones on another page. */
function SettingsSearch({
  onReveal,
}: {
  onReveal: (section: SettingsSectionId, settingId: string | null) => void;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const insetLayout = useSyncExternalStore(
    subscribeInsetLayout,
    loadInsetLayout,
    () => INSET_LAYOUT_DEFAULT,
  );
  const results = useMemo(
    () =>
      searchSettings(
        query,
        undefined,
        new Set([
          ...(insetLayout
            ? INSET_LAYOUT_HIDDEN_SETTINGS
            : CLASSIC_LAYOUT_HIDDEN_SETTINGS),
          ...(loadSolidTheme() ? SOLID_HIDDEN_SETTINGS : []),
        ]),
      ),
    [query, insetLayout],
  );
  const open = query.trim().length > 0;

  useEffect(() => setActive(0), [query]);

  const go = (result: SettingsSearchResult | undefined) => {
    if (!result) return;
    onReveal(result.section, result.settingId);
    setQuery("");
    input.current?.blur();
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((index) => Math.min(results.length - 1, index + 1));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((index) => Math.max(0, index - 1));
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      go(results[active]);
    }
  };

  return (
    <div ref={root} className="relative shrink-0">
      <label className="flex h-7 w-48 items-center gap-2 rounded-md border border-content/10 px-2 text-content/45 focus-within:border-content/20">
        <Search className="size-3.5 shrink-0" strokeWidth={1.75} />
        <input
          ref={input}
          role="combobox"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Search settings"
          aria-label="Search settings"
          aria-expanded={open}
          aria-controls={listId}
          spellCheck={false}
          autoComplete="off"
          className="min-w-0 flex-1 bg-transparent text-[12px] text-content outline-none placeholder:text-content/35"
        />
        {query ? (
          <button
            type="button"
            aria-label="Clear settings search"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              setQuery("");
              input.current?.focus();
            }}
            className="grid size-4 shrink-0 place-items-center rounded text-content/45 hover:text-content"
          >
            <X className="size-3" strokeWidth={2} />
          </button>
        ) : null}
      </label>
      {open ? (
        <Popover
          anchor={root}
          side="bottom"
          align="end"
          width={300}
          maxHeight={320}
          onDismiss={(reason) => {
            setQuery("");
            if (reason === "escape") input.current?.focus();
          }}
          id={listId}
          role="listbox"
          aria-label="Settings search results"
          className="overflow-y-auto overscroll-contain p-1"
        >
          {results.length === 0 ? (
            <p className="px-2 py-1.5 text-[12px] text-content/45">
              No matching settings
            </p>
          ) : (
            results.map((result, index) => (
              <button
                key={`${result.section}:${result.settingId ?? "*"}`}
                type="button"
                role="option"
                aria-selected={index === active}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActive(index)}
                onClick={() => go(result)}
                className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] ${
                  index === active
                    ? "bg-selection text-content"
                    : "text-content hover:bg-content/5"
                }`}
              >
                <span className="min-w-0 flex-1 truncate">{result.label}</span>
                <span className="shrink-0 text-[11px] text-content/40">
                  {result.settingId ? result.sectionLabel : "Page"}
                </span>
              </button>
            ))
          )}
        </Popover>
      ) : null}
    </div>
  );
}

function useSyncedPreferences(reload: () => void) {
  useEffect(() => {
    // Sync says so itself; another window changing one is a storage event.
    window.addEventListener(PREFERENCES_APPLIED, reload);
    window.addEventListener("storage", reload);
    return () => {
      window.removeEventListener(PREFERENCES_APPLIED, reload);
      window.removeEventListener("storage", reload);
    };
  }, [reload]);
}

function GeneralPage({
  onOpenWhatsNew,
  onReload,
  onShowSetup,
}: {
  onOpenWhatsNew: (version: string) => void;
  onReload: () => void;
  onShowSetup?: () => void;
}) {
  const [fileTabMode, setFileTabMode] = useState<FileTabMode>(loadFileTabMode);
  const autosave = useSyncExternalStore(
    subscribeAutosave,
    loadAutosave,
    loadAutosave,
  );
  const [formatOnSave, setFormatOnSave] = useState(loadFormatOnSave);
  const [diffViewer, setDiffViewer] = useState<DiffViewer>(loadDiffViewer);
  const [tabAnimationsEnabled, setTabAnimationsEnabled] = useState(
    loadTabAnimationsEnabled,
  );
  const [closeToTray, setCloseToTray] = useState(loadCloseToTray);
  const [quickComposerEnabled, setQuickComposerEnabled] = useState(
    loadQuickComposerEnabled,
  );
  useSyncedPreferences(() => {
    setFileTabMode(loadFileTabMode());
    setFormatOnSave(loadFormatOnSave());
    setDiffViewer(loadDiffViewer());
    setTabAnimationsEnabled(loadTabAnimationsEnabled());
    setCloseToTray(loadCloseToTray());
    setQuickComposerEnabled(loadQuickComposerEnabled());
  });
  const [quickComposerError, setQuickComposerError] = useState<string | null>(
    null,
  );

  const onQuickComposerEnabled = (next: boolean) => {
    saveQuickComposerEnabled(next);
    setQuickComposerEnabled(next);
    setQuickComposerError(null);
    void setQuickComposerShortcut(next).catch((error: unknown) => {
      // Another app already owns the combination. Leave the switch where the
      // user put it so the next launch tries again, but say why it is dead.
      setQuickComposerError(String(error));
    });
  };

  const onFileTabMode = (next: FileTabMode) => {
    saveFileTabMode(next);
    setFileTabMode(next);
  };

  const onAutosave = (next: boolean) => {
    const enabled = saveAutosave(next);
    // The File menu shows the same switch.
    if (IS_MAC) {
      void invoke("autosave_set_enabled", { enabled }).catch(() => {});
    }
  };

  const onFormatOnSave = (next: boolean) => {
    saveFormatOnSave(next);
    setFormatOnSave(next);
  };

  const onDiffViewer = (next: DiffViewer) => {
    saveDiffViewer(next);
    setDiffViewer(next);
  };

  const onTabAnimationsEnabled = (next: boolean) => {
    saveTabAnimationsEnabled(next);
    setTabAnimationsEnabled(next);
  };

  const onCloseToTray = (next: boolean) => {
    saveCloseToTray(next);
    setCloseToTray(next);
  };

  return (
    <>
      <Group title="Clupiler">
        <UpdateRow onOpenWhatsNew={onOpenWhatsNew} />
      </Group>

      <Group title="Files">
        <Row
          id="file-tabs"
          label="File tabs"
          description="Open files next to the chat, or as their own tabs in the top bar."
        >
          <Segmented
            label="File tabs"
            value={fileTabMode}
            options={[
              { value: "pane", label: "Beside chat" },
              { value: "workspace", label: "Top bar" },
            ]}
            onChange={onFileTabMode}
          />
        </Row>
        <Row
          id="autosave"
          label="Autosave"
          description="Save a file shortly after you stop typing."
        >
          <Toggle label="Autosave" on={autosave} onChange={onAutosave} />
        </Row>
        <Row
          id="format-on-save"
          label="Format on save"
          description="Tidy supported files with Prettier when you save. Off keeps exactly what you typed."
        >
          <Toggle
            label="Format on save"
            on={formatOnSave}
            onChange={onFormatOnSave}
          />
        </Row>
        <Row
          id="diff-view"
          label="Diff view"
          description="Read changes inside each file, or all changed files stacked on one page."
        >
          <Segmented
            label="Diff view"
            value={diffViewer}
            options={[
              { value: "editor", label: "Editor" },
              { value: "unified", label: "Unified" },
            ]}
            onChange={onDiffViewer}
          />
        </Row>
      </Group>

      <Group title="How the app behaves">
        <Row
          id="setup-guide"
          label="Setup guide"
          description="Set up an agent and start a new chat."
        >
          <SecondaryButton onClick={onShowSetup}>Show again</SecondaryButton>
        </Row>
        <PowerSavingRow />
        {IS_MAC && <KeepAwakeRow />}
        <Row
          id="tab-animations"
          label="Tab animations"
          description="Animate tabs as they open and close."
        >
          <Toggle
            label="Tab animations"
            on={tabAnimationsEnabled}
            onChange={onTabAnimationsEnabled}
          />
        </Row>
        {IS_MAC && (
          <Row
            id="quick-composer"
            label="Quick composer"
            description={`Press ${quickComposerShortcutLabel(loadQuickComposerShortcut())} in any app to start a chat without switching to Clupiler. Return starts it in the background, ⌘Return brings it forward. Change the keys in Shortcuts.`}
          >
            {quickComposerError ? (
              <span className="text-[12px] text-content/45">
                {quickComposerError}
              </span>
            ) : null}
            <Toggle
              label="Quick composer"
              on={quickComposerEnabled}
              onChange={onQuickComposerEnabled}
            />
          </Row>
        )}
        {IS_WIN && (
          <Row
            id="close-to-tray"
            label="Close to tray"
            description="Closing a window hides it in the system tray, so running agents keep going. Quit from the tray icon's menu."
          >
            <Toggle
              label="Close to tray"
              on={closeToTray}
              onChange={onCloseToTray}
            />
          </Row>
        )}
      </Group>

      <Group
        id="move-in"
        title="Move in"
        description="Bring over projects, chats, Monos and settings from the MonoCode you used before."
      >
        <MoveInPanel onReload={onReload} />
      </Group>
    </>
  );
}

function ChatPage() {
  const pacedReveal = usePacedReveal();
  const [transcriptLayout, setTranscriptLayout] =
    useState<TranscriptLayout>(loadTranscriptLayout);
  const [transcriptAnchor, setTranscriptAnchor] =
    useState(loadTranscriptAnchor);
  const [followUpBehavior, setFollowUpBehavior] =
    useState<FollowUpBehavior>(loadFollowUpBehavior);
  const [modelControls, setModelControls] =
    useState<ModelControls>(loadModelControls);
  const [composerRunner, setComposerRunner] = useState(loadComposerRunner);
  const composerAutocorrect = useComposerAutocorrect();
  const [gridArcadeEnabled, setGridArcadeEnabled] = useState(
    loadGridArcadeEnabled,
  );
  useSyncedPreferences(() => {
    setTranscriptLayout(loadTranscriptLayout());
    setTranscriptAnchor(loadTranscriptAnchor());
    setFollowUpBehavior(loadFollowUpBehavior());
    setModelControls(loadModelControls());
    setComposerRunner(loadComposerRunner());
    setGridArcadeEnabled(loadGridArcadeEnabled());
  });

  useEffect(() => {
    const onAnchor = (event: Event) => {
      setTranscriptAnchor((event as CustomEvent<boolean>).detail === true);
    };
    window.addEventListener(TRANSCRIPT_ANCHOR_CHANGE_EVENT, onAnchor);
    return () => {
      window.removeEventListener(TRANSCRIPT_ANCHOR_CHANGE_EVENT, onAnchor);
    };
  }, []);

  const onTranscriptLayout = (next: TranscriptLayout) => {
    saveTranscriptLayout(next);
    setTranscriptLayout(next);
  };

  const onTranscriptAnchor = (next: boolean) => {
    saveTranscriptAnchor(next);
    setTranscriptAnchor(next);
  };

  const onFollowUpBehavior = (next: FollowUpBehavior) => {
    saveFollowUpBehavior(next);
    setFollowUpBehavior(next);
  };

  const onModelControls = (next: ModelControls) => {
    saveModelControls(next);
    setModelControls(next);
  };

  const onComposerRunner = (next: boolean) => {
    saveComposerRunner(next);
    setComposerRunner(next);
  };

  const onGridArcadeEnabled = (next: boolean) => {
    saveGridArcadeEnabled(next);
    setGridArcadeEnabled(next);
  };

  return (
    <>
      <Group title="Reading">
        <Row
          id="transcript-layout"
          label="Transcript layout"
          description="Show your messages across the full width, or on the right like a messaging app."
        >
          <Segmented
            label="Transcript layout"
            value={transcriptLayout}
            options={[
              { value: "full", label: "Full width" },
              { value: "chat", label: "Chat" },
            ]}
            onChange={onTranscriptLayout}
          />
        </Row>
        <Row
          id="anchor-prompts"
          label="Anchor prompts to top"
          description="Your new message moves to the top and the reply fills the space below. Off keeps the latest text just above the composer."
        >
          <Toggle
            label="Anchor prompts to top"
            on={transcriptAnchor}
            onChange={onTranscriptAnchor}
          />
        </Row>
        <Row
          id="paced-reveal"
          label="Smooth text reveal"
          description="Replies appear smoothly instead of in bursts. Agents work at the same speed either way."
        >
          <Toggle
            label="Smooth text reveal"
            on={pacedReveal}
            onChange={savePacedReveal}
          />
        </Row>
      </Group>

      <Group title="Writing">
        <Row
          id="follow-up"
          label="Follow-up behavior"
          description="When you send while an agent is working: wait for it to finish, or steer it right away."
        >
          <Segmented
            label="Follow-up behavior"
            value={followUpBehavior}
            options={[
              { value: "queue", label: "Queue" },
              { value: "steer", label: "Steer" },
            ]}
            onChange={onFollowUpBehavior}
          />
        </Row>
        <Row
          id="model-controls"
          label="Model controls"
          description="Keep options like effort inside the model menu, or show them next to it."
        >
          <Segmented
            label="Model controls"
            value={modelControls}
            options={[
              { value: "menu", label: "Menu" },
              { value: "beside", label: "Beside" },
            ]}
            onChange={onModelControls}
          />
        </Row>
        <Row
          id="composer-autocorrect"
          label="Autocorrect"
          description="Check spelling and fix typos as you write."
        >
          <Toggle
            label="Autocorrect"
            on={composerAutocorrect}
            onChange={saveComposerAutocorrect}
          />
        </Row>
      </Group>

      <Group title="Long chats">
        <HandoffMarkRow />
      </Group>

      <Group title="Just for fun">
        <Row
          id="composer-mascot"
          label="Composer mascot"
          description="The project mascot runs along the composer while an agent works."
        >
          <Toggle
            label="Composer mascot"
            on={composerRunner}
            onChange={onComposerRunner}
          />
        </Row>
        <Row
          id="empty-session-games"
          label="Empty session games"
          description="Small games play in an empty chat. Hover to take over."
        >
          <Toggle
            label="Empty session games"
            on={gridArcadeEnabled}
            onChange={onGridArcadeEnabled}
          />
        </Row>
      </Group>
    </>
  );
}

/** When a long chat offers to carry on in a fresh one. */
function HandoffMarkRow() {
  const mark = usePreferenceValue(CONTEXT_MARK_KEY, handoffContextMark);
  const choices = CONTEXT_MARK_CHOICES.includes(mark)
    ? CONTEXT_MARK_CHOICES
    : [mark, ...CONTEXT_MARK_CHOICES];
  return (
    <Row
      id="handoff-mark"
      label="Offer a fresh chat"
      description="Long chats get slower and cost more. Past this size, Clupiler offers to carry on in a new chat with a written summary."
    >
      <Select
        label="Offer a fresh chat"
        value={String(mark)}
        options={choices.map((choice) => ({
          value: String(choice),
          label: Number.isFinite(choice)
            ? `At ${choice.toLocaleString("en-US")} tokens`
            : "Never",
        }))}
        onChange={(value) => saveHandoffContextMark(Number(value))}
      />
    </Row>
  );
}

const EXTRA_SERVICES = [
  ["integration.gitlab", "GitLab"],
  ["integration.azureDevops", "Azure DevOps"],
  ["integration.jira", "Jira"],
  ["integration.linear", "Linear"],
] as const;

function InboxPage({ onOpenFeature }: { onOpenFeature: (id: string) => void }) {
  const off = EXTRA_SERVICES.filter(([id]) => !isFeatureOn(id));
  return (
    <>
      <Group
        id="github"
        title={
          <span className="flex items-center gap-2">
            <InboxProviderMark provider="github" className="size-4 shrink-0" />
            GitHub
          </span>
        }
        description="Pull requests, reviews, and issues, read through the GitHub CLI."
      >
        <GithubSettings />
      </Group>

      {isFeatureOn("integration.gitlab") ? (
        <Group
          id="gitlab"
          title={
            <span className="flex items-center gap-2">
              <InboxProviderMark
                provider="gitlab"
                className="size-4 shrink-0"
              />
              GitLab
            </span>
          }
          description="Merge requests from GitLab.com or a self-managed instance."
        >
          <GitlabSettings />
        </Group>
      ) : null}

      {isFeatureOn("integration.azureDevops") ? (
        <Group
          id="azuredevops"
          title={
            <span className="flex items-center gap-2">
              <InboxProviderMark
                provider="azuredevops"
                className="size-4 shrink-0"
              />
              ADO
            </span>
          }
          description="Pull requests and Boards work items from your ADO organization."
        >
          <AzureDevOpsSettings />
        </Group>
      ) : null}

      {isFeatureOn("integration.jira") ? (
        <Group
          id="jira"
          title={
            <span className="flex items-center gap-2">
              <InboxProviderMark provider="jira" className="size-4 shrink-0" />
              Jira
            </span>
          }
          description="Jira Cloud issues from the projects you pick."
        >
          <JiraSettings />
        </Group>
      ) : null}

      {isFeatureOn("integration.linear") ? (
        <Group
          id="linear"
          title={
            <span className="flex items-center gap-2">
              <InboxProviderMark
                provider="linear"
                className="size-4 shrink-0"
              />
              Linear
            </span>
          }
          description="Issues assigned to you, from the teams you pick."
        >
          <LinearSettings />
        </Group>
      ) : null}

      {off.length > 0 ? (
        <Group title="More services">
          <Row
            label={off.map(([, name]) => name).join(", ")}
            description="Turn one on under Features, then connect it here."
          >
            <SecondaryButton onClick={() => onOpenFeature(off[0]![0])}>
              Open Features
            </SecondaryButton>
          </Row>
        </Group>
      ) : null}
    </>
  );
}

function GithubSettings() {
  const [status, setStatus] = useState<GithubStatus | null>(null);
  const [checking, setChecking] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);

  const checkStatus = useCallback(async () => {
    const generation = ++request.current;
    setChecking(true);
    setError(null);
    try {
      const next = await githubStatus();
      if (generation === request.current) setStatus(next);
    } catch (err: unknown) {
      if (generation === request.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (generation === request.current) setChecking(false);
    }
  }, []);

  useEffect(() => {
    void checkStatus();
    return () => {
      request.current += 1;
    };
  }, [checkStatus]);

  const description = status?.connected
    ? "GitHub CLI is installed and authenticated. Clupiler uses it for GitHub inbox items."
    : status?.installed
      ? "Run gh auth login in a terminal, complete the sign-in flow, then check again."
      : "Install GitHub CLI from cli.github.com, run gh auth login in a terminal, then check again.";
  const label = checking
    ? "Checking"
    : status?.connected
      ? "Connected"
      : status?.installed
        ? "Sign in required"
        : "Not installed";

  return (
    <>
      <Row label="Connection" description={description}>
        <span className="text-[12px] text-content/50">{label}</span>
        {!checking && !status?.installed ? (
          <SecondaryButton
            onClick={() => {
              void openUrl("https://cli.github.com/").catch(() => {});
            }}
          >
            Installation guide
          </SecondaryButton>
        ) : null}
        <SecondaryButton onClick={() => void checkStatus()} disabled={checking}>
          {checking ? "Checking" : "Check again"}
        </SecondaryButton>
      </Row>
      {error ? (
        <p className="border-b border-content/5 px-4 pb-3 text-[12px] text-red-400/90 last:border-b-0">
          {error}
        </p>
      ) : null}
    </>
  );
}

function GitlabSettings() {
  const [url, setUrl] = useState("https://gitlab.com");
  const [token, setToken] = useState("");
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void gitlabConnected()
      .then((status) => {
        if (cancelled) return;
        setConnected(status.connected);
        setUrl(status.url);
      })
      .catch((err: unknown) => {
        if (!cancelled)
          setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const onSave = async () => {
    if (!token.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const status = await saveGitlabConfig(url, token);
      setUrl(status.url);
      setToken("");
      setConnected(status.connected);
      clearInboxCache();
    } catch (err: unknown) {
      setConnected(false);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onDisconnect = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const status = await disconnectGitlab(url);
      setConnected(false);
      setUrl(status.url);
      clearInboxCache();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Row
        label="Connection"
        description="Connect GitLab.com or a self-managed GitLab instance. Use a personal access token with API access; the token is stored locally and Disconnect deletes it."
      >
        {connected ? (
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
            <span className="max-w-56 truncate text-[12px] text-content/50">
              {url}
            </span>
            <SecondaryButton
              onClick={() => void onDisconnect()}
              disabled={busy}
            >
              Disconnect
            </SecondaryButton>
          </div>
        ) : (
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
            <label className="flex h-7 w-52 max-w-full shrink-0 items-center rounded-md border border-content/10 px-2 focus-within:border-content/20">
              <input
                type="url"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="https://gitlab.com"
                aria-label="GitLab URL"
                autoComplete="url"
                spellCheck={false}
                className="min-w-0 flex-1 bg-transparent text-[12px] text-content outline-none placeholder:text-content/35"
              />
            </label>
            <label className="flex h-7 w-52 max-w-full shrink-0 items-center rounded-md border border-content/10 px-2 focus-within:border-content/20">
              <input
                type="password"
                value={token}
                onChange={(event) => setToken(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void onSave();
                }}
                placeholder="glpat-…"
                aria-label="GitLab access token"
                autoComplete="off"
                spellCheck={false}
                className="min-w-0 flex-1 bg-transparent text-[12px] text-content outline-none placeholder:text-content/35"
              />
            </label>
            <SecondaryButton
              onClick={() => void onSave()}
              disabled={busy || !token.trim()}
            >
              {busy ? "Saving" : "Connect"}
            </SecondaryButton>
          </div>
        )}
      </Row>
      {error ? (
        <p className="border-b border-content/5 px-4 pb-3 text-[12px] text-red-400/90 last:border-b-0">
          {error}
        </p>
      ) : null}
    </>
  );
}

function AzureDevOpsSettings() {
  const [url, setUrl] = useState("https://dev.azure.com/myorg");
  const [token, setToken] = useState("");
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void azureDevOpsConnected()
      .then((status) => {
        if (cancelled) return;
        setConnected(status.connected);
        if (status.url) setUrl(status.url);
      })
      .catch((err: unknown) => {
        if (!cancelled)
          setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const onSave = async () => {
    if (!token.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const status = await saveAzureDevOpsConfig(url, token);
      setUrl(status.url);
      setToken("");
      setConnected(status.connected);
      clearInboxCache();
    } catch (err: unknown) {
      setConnected(false);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onDisconnect = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const status = await disconnectAzureDevOps(url);
      setConnected(false);
      setUrl(status.url || url);
      clearInboxCache();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Row
        label="Connection"
        description="Connect your ADO organization with a personal access token (Boards + Repos read & write for comments). The token is stored locally and Disconnect deletes it."
      >
        {connected ? (
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
            <span className="max-w-56 truncate text-[12px] text-content/50">
              {url}
            </span>
            <SecondaryButton
              onClick={() => void onDisconnect()}
              disabled={busy}
            >
              Disconnect
            </SecondaryButton>
          </div>
        ) : (
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
            <label className="flex h-7 w-52 max-w-full shrink-0 items-center rounded-md border border-content/10 px-2 focus-within:border-content/20">
              <input
                type="url"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="https://dev.azure.com/myorg"
                aria-label="Azure DevOps organization URL"
                autoComplete="url"
                spellCheck={false}
                className="min-w-0 flex-1 bg-transparent text-[12px] text-content outline-none placeholder:text-content/35"
              />
            </label>
            <label className="flex h-7 w-52 max-w-full shrink-0 items-center rounded-md border border-content/10 px-2 focus-within:border-content/20">
              <input
                type="password"
                value={token}
                onChange={(event) => setToken(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void onSave();
                }}
                placeholder="PAT…"
                aria-label="Azure DevOps personal access token"
                autoComplete="off"
                spellCheck={false}
                className="min-w-0 flex-1 bg-transparent text-[12px] text-content outline-none placeholder:text-content/35"
              />
            </label>
            <SecondaryButton
              onClick={() => void onSave()}
              disabled={busy || !token.trim()}
            >
              {busy ? "Saving" : "Connect"}
            </SecondaryButton>
          </div>
        )}
      </Row>
      {error ? (
        <p className="border-b border-content/5 px-4 pb-3 text-[12px] text-red-400/90 last:border-b-0">
          {error}
        </p>
      ) : null}
    </>
  );
}

function LinearSettings() {
  const [token, setToken] = useState("");
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [teams, setTeams] = useState<LinearTeam[]>([]);
  const [hiddenTeamIds, setHiddenTeamIds] = useState(loadHiddenLinearTeamIds);

  const loadTeams = useCallback(async () => {
    try {
      const next = await listLinearTeams();
      setTeams(next);
    } catch {
      setTeams([]);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void linearConnected()
      .then((status) => {
        if (cancelled) return;
        setConnected(status.connected);
        if (status.connected) void loadTeams();
      })
      .catch(() => {
        if (!cancelled) setConnected(false);
      });
    return () => {
      cancelled = true;
    };
  }, [loadTeams]);

  // The inbox filter menu writes the same list, so follow it while both are mounted.
  useEffect(() => {
    const onChange = () => setHiddenTeamIds(loadHiddenLinearTeamIds());
    window.addEventListener(LINEAR_CHANGE_EVENT, onChange);
    return () => window.removeEventListener(LINEAR_CHANGE_EVENT, onChange);
  }, []);

  const onSave = async () => {
    if (!token.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await saveLinearToken(token);
      setToken("");
      setConnected(true);
      clearInboxCache();
      notifyLinearChange();
      await loadTeams();
    } catch (err: unknown) {
      setConnected(false);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onDisconnect = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await disconnectLinear();
      setConnected(false);
      setTeams([]);
      clearInboxCache();
      notifyLinearChange();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleTeam = (id: string) => {
    const next = new Set(hiddenTeamIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    const ids = [...next];
    setHiddenTeamIds(ids);
    saveHiddenLinearTeamIds(ids);
    clearInboxCache();
  };

  return (
    <>
      <Row
        label="API key"
        description="Create a personal API key in Linear → Settings → Security & Access. Disconnect deletes it."
      >
        {connected ? (
          <SecondaryButton onClick={() => void onDisconnect()} disabled={busy}>
            Disconnect
          </SecondaryButton>
        ) : (
          <div className="flex max-w-full flex-wrap items-center gap-2">
            <label className="flex h-7 w-52 max-w-full shrink-0 items-center rounded-md border border-content/10 px-2 focus-within:border-content/20">
              <input
                type="password"
                value={token}
                onChange={(event) => setToken(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void onSave();
                }}
                placeholder="lin_api_…"
                aria-label="Linear API key"
                autoComplete="off"
                spellCheck={false}
                className="min-w-0 flex-1 bg-transparent text-[12px] text-content outline-none placeholder:text-content/35"
              />
            </label>
            <SecondaryButton
              onClick={() => void onSave()}
              disabled={busy || !token.trim()}
            >
              {busy ? "Saving" : "Connect"}
            </SecondaryButton>
          </div>
        )}
      </Row>
      {error ? (
        <p className="border-b border-content/5 px-4 pb-3 text-[12px] text-red-400/90 last:border-b-0">
          {error}
        </p>
      ) : null}
      {connected && teams.length > 0 ? (
        <div className="border-b border-content/5 px-4 py-3.5 last:border-b-0">
          <div className="text-[13px] font-medium text-content">Teams</div>
          <p className="mt-1 text-[12px] leading-relaxed text-content/45">
            Unchecked teams stay out of the inbox.
          </p>
          <div className="-mx-2 mt-2 flex flex-col gap-0.5">
            {teams.map((team) => {
              const checked = !hiddenTeamIds.includes(team.id);
              return (
                <button
                  key={team.id}
                  type="button"
                  onClick={() => toggleTeam(team.id)}
                  className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-[13px] text-content hover:bg-content/5"
                >
                  <span className="min-w-0 flex-1 truncate">
                    {team.name}
                    {team.key ? (
                      <span className="ml-1.5 text-content/40">{team.key}</span>
                    ) : null}
                  </span>
                  {checked ? (
                    <Check className="size-3.5 shrink-0" strokeWidth={2.25} />
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </>
  );
}

function UpdateRow({
  onOpenWhatsNew,
}: {
  onOpenWhatsNew: (version: string) => void;
}) {
  const [snapshot, setSnapshot] = useState<UpdaterSnapshot>({
    phase: "idle",
    currentVersion: "…",
  });

  useEffect(() => subscribeMenuUpdates(setSnapshot), []);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([readAppVersion(), packageManagedInstall()]).then(
      ([currentVersion, packageManaged]) => {
        if (cancelled) return;
        setSnapshot((current) => ({
          ...current,
          currentVersion,
          packageManaged: packageManaged ?? undefined,
        }));
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const busy =
    snapshot.phase === "checking" || snapshot.phase === "downloading";
  const hasUpdate = snapshot.phase === "available";

  const onClick = async () => {
    if (busy) return;
    if (hasUpdate) {
      await installPendingUpdate(setSnapshot);
      return;
    }
    await runUpdateFlow(true, setSnapshot);
  };

  const status =
    snapshot.phase === "available"
      ? `Version ${snapshot.availableVersion} is available.`
      : snapshot.phase === "downloading"
        ? `Downloading${snapshot.progress != null ? ` ${snapshot.progress}%` : "…"}`
        : snapshot.phase === "checking"
          ? "Checking for updates…"
          : snapshot.phase === "current"
            ? "You're on the latest version."
            : snapshot.phase === "error"
              ? (snapshot.error ?? "Update check failed.")
              : snapshot.phase === "installed"
                ? `Version ${snapshot.availableVersion} is installed. It starts when you reopen Clupiler.`
                : snapshot.packageManaged
                  ? packageManagerHint(snapshot.packageManaged)
                  : "Clupiler updates itself from the release feed.";

  return (
    <Row
      id="update"
      label={
        <span className="flex items-baseline gap-2">
          Version
          <span className="font-mono text-[12px] text-content/45">
            {snapshot.currentVersion}
          </span>
        </span>
      }
      description={status}
    >
      <div className="flex items-center gap-2">
        <SecondaryButton
          onClick={() => onOpenWhatsNew(snapshot.currentVersion)}
          disabled={snapshot.currentVersion === "…"}
        >
          What's new
        </SecondaryButton>
        <SecondaryButton onClick={() => void onClick()} disabled={busy}>
          {busy ? (
            <Loader className="size-3.5 animate-spin" aria-hidden />
          ) : hasUpdate ? (
            <ArrowDownCircle className="size-3.5 text-accent" aria-hidden />
          ) : (
            <RefreshCw className="size-3.5" strokeWidth={1.75} aria-hidden />
          )}
          {hasUpdate ? "Download" : "Check for updates"}
        </SecondaryButton>
      </div>
    </Row>
  );
}

type AppearanceSettings = ReturnType<typeof useAppearanceSettings>;

function useAppearanceSettings(
  controlledCollapsedProjectRailMode?: CollapsedProjectRailMode,
  onControlledCollapsedProjectRailModeChange?: (
    mode: CollapsedProjectRailMode,
  ) => void,
  controlledProjectRailSort?: ProjectRailSort,
  onControlledProjectRailSortChange?: (sort: ProjectRailSort) => void,
) {
  const [themePreference, setThemePreference] =
    useState<ThemePreference>(loadThemePreference);
  const [accentColor, setAccentColor] = useState(loadAccentColor);
  const [workspaceTheme, setWorkspaceTheme] =
    useState<WorkspaceThemeId>(loadWorkspaceTheme);
  const [opacity, setOpacity] = useState(loadSidebarOpacity);
  const [blur, setBlur] = useState(loadSidebarBlur);
  const [themeHue, setThemeHue] = useState(loadThemeHue);
  const [themeSaturation, setThemeSaturation] = useState(loadThemeSaturation);
  const [themeDarkLightness, setThemeDarkLightness] = useState(
    loadThemeDarkLightness,
  );
  const [bodyGlass, setBodyGlass] = useState(loadBodyGlass);
  const [insetGlass, setInsetGlass] = useState(loadInsetGlass);
  const [solidTheme, setSolidTheme] = useState(loadSolidTheme);
  const [solidPalette, setSolidPalette] = useState(loadSolidPalette);
  const insetLayout = useSyncExternalStore(
    subscribeInsetLayout,
    loadInsetLayout,
    () => INSET_LAYOUT_DEFAULT,
  );
  const [showExcludedFiles, setShowExcludedFiles] = useState(
    loadShowExcludedFiles,
  );
  const [chatBackgroundPath, setChatBackgroundPath] = useState(
    loadChatBackgroundPath,
  );
  const [chatBackgroundEmptyOpacity, setChatBackgroundEmptyOpacity] = useState(
    loadChatBackgroundEmptyOpacity,
  );
  const [chatBackgroundSessionOpacity, setChatBackgroundSessionOpacity] =
    useState(loadChatBackgroundSessionOpacity);
  const [chatBackgroundScope, setChatBackgroundScope] =
    useState<ChatBackgroundScope>(loadChatBackgroundScope);
  const [diffPalette, setDiffPalette] = useState<DiffPalette>(loadDiffPalette);
  const [newThreadBackgroundEffect, setBackgroundEffect] =
    useState<NewThreadBackgroundEffect>(loadNewThreadBackgroundEffect);
  const [chatBackgroundBusy, setChatBackgroundBusy] = useState(false);
  const [chatBackgroundError, setChatBackgroundError] = useState<string | null>(
    null,
  );
  const [uiScale, setUiScale] = useState(loadUiScale);
  const [storedCollapsedProjectRailMode, setStoredCollapsedProjectRailMode] =
    useState<CollapsedProjectRailMode>(loadCollapsedProjectRailMode);
  const collapsedProjectRailMode =
    controlledCollapsedProjectRailMode ?? storedCollapsedProjectRailMode;
  const storedProjectRailSort = useSyncExternalStore(
    subscribeProjectRailSort,
    loadProjectRailSort,
    () => PROJECT_RAIL_SORT_DEFAULT,
  );
  const projectRailSort = controlledProjectRailSort ?? storedProjectRailSort;

  useEffect(() => subscribeUiScale(() => setUiScale(loadUiScale())), []);
  useSyncedPreferences(() => {
    setThemePreference(loadThemePreference());
    setWorkspaceTheme(loadWorkspaceTheme());
    setAccentColor(loadAccentColor());
    setOpacity(loadSidebarOpacity());
    setBlur(loadSidebarBlur());
    setThemeHue(loadThemeHue());
    setThemeSaturation(loadThemeSaturation());
    setThemeDarkLightness(loadThemeDarkLightness());
    setBodyGlass(loadBodyGlass());
    setInsetGlass(loadInsetGlass());
    setSolidTheme(loadSolidTheme());
    setSolidPalette(loadSolidPalette());
    setShowExcludedFiles(loadShowExcludedFiles());
    setChatBackgroundPath(loadChatBackgroundPath());
    setChatBackgroundEmptyOpacity(loadChatBackgroundEmptyOpacity());
    setChatBackgroundSessionOpacity(loadChatBackgroundSessionOpacity());
    setChatBackgroundScope(loadChatBackgroundScope());
    setDiffPalette(loadDiffPalette());
    setBackgroundEffect(loadNewThreadBackgroundEffect());
    setStoredCollapsedProjectRailMode(loadCollapsedProjectRailMode());
  });

  const onThemePreference = useCallback((next: ThemePreference) => {
    applyThemePreference(next);
    saveThemePreference(next);
    setThemePreference(next);
  }, []);

  const onAccentColor = useCallback((value: string | null) => {
    const next = applyAccentColor(value);
    saveAccentColor(next);
    setAccentColor(next);
  }, []);

  const onWorkspaceTheme = useCallback((value: WorkspaceThemeId) => {
    const next = applyWorkspaceTheme(value);
    saveWorkspaceTheme(next);
    setWorkspaceTheme(next);
  }, []);

  const onOpacity = useCallback((percent: number) => {
    const next = applySidebarOpacity(percent / 100);
    saveSidebarOpacity(next);
    setOpacity(next);
  }, []);

  const onBlur = useCallback((radius: number) => {
    const next = applySidebarBlur(radius);
    saveSidebarBlur(next);
    setBlur(next);
  }, []);

  const onTint = useCallback((hue: number, saturation: number) => {
    const next = applyThemeTint(hue, saturation);
    saveThemeHue(next.hue);
    saveThemeSaturation(next.saturation);
    setThemeHue(next.hue);
    setThemeSaturation(next.saturation);
  }, []);

  const onDarkLightness = useCallback((value: number) => {
    const next = applyThemeDarkLightness(value);
    saveThemeDarkLightness(next);
    setThemeDarkLightness(next);
  }, []);

  const onBodyGlass = useCallback((next: boolean) => {
    applyBodyGlass(next);
    saveBodyGlass(next);
    setBodyGlass(next);
    if (IS_LINUX) syncNativeGlass(isLightScheme() ? "light" : "dark");
  }, []);

  const onInsetLayout = useCallback((next: boolean) => {
    saveNewLayoutPromptDismissed(true);
    saveInsetLayout(next);
  }, []);

  const onInsetGlass = useCallback((next: boolean) => {
    saveInsetGlass(next);
    setInsetGlass(next);
    syncNativeGlass(isLightScheme() ? "light" : "dark");
  }, []);

  const onSolidTheme = useCallback((next: boolean) => {
    applySolidTheme(next, loadSolidPalette());
    saveSolidTheme(next);
    setSolidTheme(next);
  }, []);

  // The colours are kept while the theme is off, so turning it back on
  // brings the same palette.
  const onSolidPalette = useCallback((value: SolidPalette) => {
    const next = applySolidTheme(true, value) ?? value;
    saveSolidPalette(next);
    setSolidPalette(next);
  }, []);

  const onShowExcludedFiles = useCallback((next: boolean) => {
    saveShowExcludedFiles(next);
    setShowExcludedFiles(next);
  }, []);

  const onChooseChatBackground = useCallback(async () => {
    setChatBackgroundBusy(true);
    setChatBackgroundError(null);
    try {
      const path = await pickAndSaveChatBackground();
      if (!path) return;
      saveChatBackgroundPath(path);
      applyChatBackground(path);
      setChatBackgroundPath(path);
    } catch (error) {
      setChatBackgroundError(
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      setChatBackgroundBusy(false);
    }
  }, []);

  const onClearChatBackground = useCallback(async () => {
    setChatBackgroundBusy(true);
    setChatBackgroundError(null);
    try {
      await removeChatBackground();
      saveChatBackgroundPath(null);
      applyChatBackground(null);
      setChatBackgroundPath(null);
    } catch (error) {
      setChatBackgroundError(
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      setChatBackgroundBusy(false);
    }
  }, []);

  const onChatBackgroundEmptyOpacity = useCallback((percent: number) => {
    const next = applyChatBackgroundEmptyOpacity(percent / 100);
    saveChatBackgroundEmptyOpacity(next);
    setChatBackgroundEmptyOpacity(next);
  }, []);

  const onChatBackgroundSessionOpacity = useCallback((percent: number) => {
    const next = applyChatBackgroundSessionOpacity(percent / 100);
    saveChatBackgroundSessionOpacity(next);
    setChatBackgroundSessionOpacity(next);
  }, []);

  const onChatBackgroundScope = useCallback((next: ChatBackgroundScope) => {
    applyChatBackgroundScope(next);
    saveChatBackgroundScope(next);
    setChatBackgroundScope(next);
  }, []);

  const onDiffPalette = useCallback((next: DiffPalette) => {
    applyDiffPalette(next);
    saveDiffPalette(next);
    setDiffPalette(next);
  }, []);

  const onNewThreadBackgroundEffect = useCallback(
    (next: NewThreadBackgroundEffect) => {
      setNewThreadBackgroundEffect(next);
      setBackgroundEffect(next);
    },
    [],
  );

  const onUiScale = useCallback((percent: number) => {
    const next = saveUiScale(percent / 100);
    setUiScale(next);
    void applyUiScale(next);
  }, []);

  const onCollapsedProjectRailMode = useCallback(
    (next: CollapsedProjectRailMode) => {
      saveCollapsedProjectRailMode(next);
      setStoredCollapsedProjectRailMode(next);
      onControlledCollapsedProjectRailModeChange?.(next);
    },
    [onControlledCollapsedProjectRailModeChange],
  );

  const onProjectRailSort = useCallback(
    (next: ProjectRailSort) => {
      const saved = saveProjectRailSort(next);
      onControlledProjectRailSortChange?.(saved);
    },
    [onControlledProjectRailSortChange],
  );

  const restoreDefaults = useCallback(() => {
    onThemePreference(THEME_PREFERENCE_DEFAULT);
    onAccentColor(ACCENT_COLOR_DEFAULT);
    onWorkspaceTheme(WORKSPACE_THEME_DEFAULT);
    onOpacity(Math.round(SIDEBAR_OPACITY_DEFAULT * 100));
    onBlur(SIDEBAR_BLUR_DEFAULT);
    onTint(THEME_HUE_DEFAULT, THEME_SATURATION_DEFAULT);
    onDarkLightness(THEME_DARK_LIGHTNESS_DEFAULT);
    onBodyGlass(BODY_GLASS_DEFAULT);
    onInsetLayout(INSET_LAYOUT_DEFAULT);
    saveSidebarDensity(SIDEBAR_DENSITY_DEFAULT);
    onInsetGlass(INSET_GLASS_DEFAULT);
    // After the accent: turning Solid off repaints the saved one. Its
    // colours go back to the first palette too.
    saveSolidPalette(SOLID_DEFAULT_PALETTE);
    setSolidPalette(loadSolidPalette());
    onSolidTheme(SOLID_THEME_DEFAULT);
    onShowExcludedFiles(SHOW_EXCLUDED_FILES_DEFAULT);
    onChatBackgroundEmptyOpacity(
      Math.round(CHAT_BACKGROUND_EMPTY_OPACITY_DEFAULT * 100),
    );
    onChatBackgroundSessionOpacity(
      Math.round(CHAT_BACKGROUND_SESSION_OPACITY_DEFAULT * 100),
    );
    onChatBackgroundScope(CHAT_BACKGROUND_SCOPE_DEFAULT);
    onDiffPalette(DIFF_PALETTE_DEFAULT);
    onNewThreadBackgroundEffect(NEW_THREAD_BACKGROUND_EFFECT_DEFAULT);
    if (chatBackgroundPath) void onClearChatBackground();
    onUiScale(Math.round(UI_SCALE_DEFAULT * 100));
    onCollapsedProjectRailMode(COLLAPSED_PROJECT_RAIL_MODE_DEFAULT);
    onProjectRailSort(PROJECT_RAIL_SORT_DEFAULT);
  }, [
    chatBackgroundPath,
    onBlur,
    onBodyGlass,
    onInsetLayout,
    onInsetGlass,
    onSolidTheme,
    onChatBackgroundEmptyOpacity,
    onChatBackgroundSessionOpacity,
    onChatBackgroundScope,
    onDiffPalette,
    onNewThreadBackgroundEffect,
    onClearChatBackground,
    onAccentColor,
    onWorkspaceTheme,
    onShowExcludedFiles,
    onThemePreference,
    onOpacity,
    onTint,
    onDarkLightness,
    onUiScale,
    onCollapsedProjectRailMode,
    onProjectRailSort,
  ]);

  return {
    themePreference,
    accentColor,
    workspaceTheme,
    opacity,
    blur,
    themeHue,
    themeSaturation,
    themeDarkLightness,
    bodyGlass,
    insetGlass,
    solidTheme,
    solidPalette,
    insetLayout,
    showExcludedFiles,
    chatBackgroundPath,
    chatBackgroundEmptyOpacity,
    chatBackgroundSessionOpacity,
    chatBackgroundScope,
    diffPalette,
    newThreadBackgroundEffect,
    chatBackgroundBusy,
    chatBackgroundError,
    uiScale,
    collapsedProjectRailMode,
    projectRailSort,
    onThemePreference,
    onAccentColor,
    onWorkspaceTheme,
    onOpacity,
    onBlur,
    onTint,
    onDarkLightness,
    onBodyGlass,
    onInsetLayout,
    onInsetGlass,
    onSolidTheme,
    onSolidPalette,
    onShowExcludedFiles,
    onChooseChatBackground,
    onClearChatBackground,
    onChatBackgroundEmptyOpacity,
    onChatBackgroundSessionOpacity,
    onChatBackgroundScope,
    onDiffPalette,
    onNewThreadBackgroundEffect,
    onUiScale,
    onCollapsedProjectRailMode,
    onProjectRailSort,
    restoreDefaults,
  };
}

function AppearancePage({ appearance }: { appearance: AppearanceSettings }) {
  const sidebarDensity = useSidebarDensity();
  const percent = Math.round(appearance.opacity * 100);
  const glassDisabled = useColorScheme() === "light";
  // The inset workspace takes its colours from the workspace theme and has a
  // fixed tint and blur, so the tint and translucency groups only belong to
  // the classic layout. Its one glass switch lives with the theme instead.
  const inset = appearance.insetLayout;
  // Solid paints every area itself, so the tint, glass, workspace theme and
  // accent controls have nothing left to change while it is on.
  const solid = appearance.solidTheme;

  return (
    <>
      <Group
        title="Theme"
        description={
          solid
            ? "Solid fills each area with its own color."
            : inset
              ? "Each workspace theme has its own dark and light palette."
              : "Dark and light share the same tint, so the color settings below apply to both."
        }
      >
        <Row
          id="theme"
          label="Theme"
          description={
            solid
              ? "Solid picks dark or light from its chat color. Your choice returns when Solid is off."
              : "System follows the OS appearance."
          }
        >
          <Segmented
            label="Theme"
            value={appearance.themePreference}
            options={[
              { value: "system", label: "System" },
              { value: "dark", label: "Dark" },
              { value: "light", label: "Light" },
            ]}
            onChange={appearance.onThemePreference}
          />
        </Row>
        <Row
          id="solid-theme"
          label="Solid"
          description="Solid dark panels with soft corners. No glass, no hairlines."
        >
          <Toggle
            label="Solid"
            on={solid}
            onChange={appearance.onSolidTheme}
          />
        </Row>
        {solid ? (
          <Row
            id="solid-colors"
            label="Solid colors"
            description="Pick a palette, shuffle a new one, or change any area. Text switches between dark and light to stay readable."
          >
            <SolidPaletteEditor
              palette={appearance.solidPalette}
              onChange={appearance.onSolidPalette}
            />
          </Row>
        ) : null}
        {inset && !solid ? (
          <Row
            id="workspace-theme"
            label="Workspace theme"
            description="Colors for the inset workspace's shell, card, text and accent. Each theme has a dark and a light palette."
          >
            <div className="w-48">
              <Select
                label="Workspace theme"
                value={appearance.workspaceTheme}
                options={WORKSPACE_THEMES.map((theme) => ({
                  value: theme.id,
                  label: theme.label,
                  icon: (
                    <WorkspaceThemeSwatch
                      palette={glassDisabled ? theme.light : theme.dark}
                    />
                  ),
                }))}
                onChange={(value) => {
                  if (isWorkspaceThemeId(value))
                    appearance.onWorkspaceTheme(value);
                }}
              />
            </div>
          </Row>
        ) : null}
        {inset && !solid ? (
          <Row
            id="inset-glass"
            label="Transparent window"
            description={
              IS_LINUX
                ? "The window stays opaque on Linux."
                : glassDisabled
                  ? "Light mode keeps the window opaque. Your dark-mode choice is remembered."
                  : "Show the desktop through the window. Turn off to keep the window opaque."
            }
          >
            <Toggle
              label="Transparent window"
              on={appearance.insetGlass}
              onChange={appearance.onInsetGlass}
              disabled={glassDisabled || IS_LINUX}
            />
          </Row>
        ) : null}
        {solid ? null : (
          <Row
            id="accent-color"
            label="Accent color"
            description="Used for the composer send button and your message bubbles."
          >
            <AccentColorPicker
              value={appearance.accentColor}
              onChange={appearance.onAccentColor}
            />
          </Row>
        )}
        <Row
          id="diff-colors"
          label="Diff colors"
          description="Colors for added and removed lines. Colorblind and High contrast use blue and orange instead of green and red; High contrast adds stronger tints and text."
        >
          <Segmented
            label="Diff colors"
            value={appearance.diffPalette}
            options={[
              { value: "default", label: "Default" },
              { value: "colorblind", label: "Colorblind" },
              { value: "high-contrast", label: "High contrast" },
            ]}
            onChange={appearance.onDiffPalette}
          />
        </Row>
      </Group>

      {inset || solid ? null : (
        <>
          <Group
            title="Color"
            description="Hue and saturation tint every surface. Lightness only moves the dark theme."
          >
            <Row
              id="hue"
              label="Hue"
              description="Base hue for accents and tinted surfaces."
            >
              <Slider
                label="Hue"
                value={appearance.themeHue}
                display={`${appearance.themeHue}°`}
                min={THEME_HUE_MIN}
                max={THEME_HUE_MAX}
                onChange={(value) =>
                  appearance.onTint(value, appearance.themeSaturation)
                }
              />
            </Row>
            <Row
              id="saturation"
              label="Saturation"
              description="How strongly the hue tints the interface. Zero keeps it neutral."
            >
              <Slider
                label="Saturation"
                value={appearance.themeSaturation}
                display={`${appearance.themeSaturation}%`}
                min={THEME_SATURATION_MIN}
                max={THEME_SATURATION_MAX}
                onChange={(value) =>
                  appearance.onTint(appearance.themeHue, value)
                }
              />
            </Row>
            <Row
              id="dark-lightness"
              label="Dark-mode lightness"
              description={
                glassDisabled
                  ? "This only affects dark mode. Your dark-mode value is preserved."
                  : "Base brightness of the dark theme. Lower values are darker; zero is true black."
              }
            >
              <Slider
                label="Dark-mode lightness"
                value={appearance.themeDarkLightness}
                display={`${appearance.themeDarkLightness}%`}
                min={THEME_DARK_LIGHTNESS_MIN}
                max={THEME_DARK_LIGHTNESS_MAX}
                onChange={appearance.onDarkLightness}
                disabled={glassDisabled}
              />
            </Row>
          </Group>

          <Group
            title="Translucency"
            description={
              glassDisabled
                ? "Light mode always uses an opaque window, so these are off. Your dark-mode values are preserved."
                : "How much of the desktop shows through Clupiler. Blur costs more to composite the higher it goes."
            }
          >
            <Row
              id="sidebar-opacity"
              label="Sidebar opacity"
              description="Applies to the project rail and the other glass panes."
            >
              <Slider
                label="Sidebar opacity"
                value={percent}
                display={`${percent}%`}
                min={Math.round(SIDEBAR_OPACITY_MIN * 100)}
                max={Math.round(SIDEBAR_OPACITY_MAX * 100)}
                onChange={appearance.onOpacity}
                disabled={glassDisabled}
              />
            </Row>
            <Row
              id="blur"
              label="Blur radius"
              description="Background blur behind the window."
            >
              <Slider
                label="Blur radius"
                value={appearance.blur}
                display={String(appearance.blur)}
                min={SIDEBAR_BLUR_MIN}
                max={SIDEBAR_BLUR_MAX}
                onChange={appearance.onBlur}
                disabled={glassDisabled}
              />
            </Row>
            <Row
              id="main-pane-glass"
              label="Main pane glass"
              description="Extend the translucent treatment to the main pane behind sessions and editors."
            >
              <Toggle
                label="Main pane glass"
                on={appearance.bodyGlass}
                onChange={appearance.onBodyGlass}
                disabled={glassDisabled}
              />
            </Row>
          </Group>
        </>
      )}

      <ChatBackgroundCard appearance={appearance} />

      <Group title="Layout">
        <Row
          id="inset-layout"
          label="Layout"
          description="Classic keeps everything in one sidebar. Focused adds a project switcher, workspace tabs and a right panel."
        >
          <Segmented
            label="Layout"
            value={appearance.insetLayout ? "focused" : "classic"}
            options={[
              { value: "classic", label: "Classic" },
              { value: "focused", label: "Focused" },
            ]}
            onChange={(value) => appearance.onInsetLayout(value === "focused")}
          />
        </Row>
        {inset ? null : (
          <Row
            id="sidebar-density"
            label="Sidebar density"
            description="Compact shows one line per chat and Mono. Comfortable shows more detail."
          >
            <Segmented
              label="Sidebar density"
              value={sidebarDensity}
              options={[
                { value: "compact", label: "Compact" },
                { value: "comfortable", label: "Comfortable" },
              ]}
              onChange={saveSidebarDensity}
            />
          </Row>
        )}
        <Row
          id="collapsed-project-rail"
          label="Collapsed project rail"
          description="Keep project navigation available as a compact icon rail, or hide the rail completely."
        >
          <Segmented
            label="Collapsed project rail"
            value={appearance.collapsedProjectRailMode}
            options={[
              { value: "compact", label: "Icon rail" },
              { value: "hidden", label: "Hidden" },
            ]}
            onChange={appearance.onCollapsedProjectRailMode}
          />
        </Row>
        <Row
          id="project-rail-sort"
          label="Project order"
          description="Last used moves a project up when a chat runs there. Manual keeps the order you drag."
        >
          <Segmented
            label="Project order"
            optionIdPrefix="project-rail-sort"
            value={appearance.projectRailSort}
            options={[
              { value: "lastUsed", label: "Last used" },
              { value: "manual", label: "Manual" },
            ]}
            onChange={appearance.onProjectRailSort}
          />
        </Row>
        <Row
          id="interface-scale"
          label="Interface scale"
          description="Zoom the whole interface. You can also use Ctrl+=, Ctrl+-, and Ctrl+0 (Cmd on macOS)."
        >
          <Select
            label="Interface scale"
            value={String(Math.round(appearance.uiScale * 100))}
            options={UI_SCALE_PERCENTS.map((percent) => ({
              value: String(percent),
              label: `${percent}%`,
            }))}
            onChange={(value) => appearance.onUiScale(Number(value))}
          />
        </Row>
        <Row
          id="show-excluded-files"
          label="Show excluded files"
          description="Show files and folders Git excludes, such as build output and dependencies, in the explorer."
        >
          <Toggle
            label="Show excluded files"
            on={appearance.showExcludedFiles}
            onChange={appearance.onShowExcludedFiles}
          />
        </Row>
      </Group>
    </>
  );
}

function ChatBackgroundCard({
  appearance,
}: {
  appearance: AppearanceSettings;
}) {
  const src = chatBackgroundSrc(appearance.chatBackgroundPath);
  const hasImage = Boolean(appearance.chatBackgroundPath && src);
  const emptyVisibility = Math.round(
    appearance.chatBackgroundEmptyOpacity * 100,
  );
  const sessionVisibility = Math.round(
    appearance.chatBackgroundSessionOpacity * 100,
  );
  const busy = appearance.chatBackgroundBusy;

  return (
    <Group
      id="chat-background"
      title="Chat background"
      description="An image behind your chat panes. It stays on this device."
    >
      <div className="border-b border-content/5 p-4 last:border-b-0">
        <div className="overflow-hidden rounded-lg border border-content/10">
          {hasImage ? (
            <div
              className={`relative h-36 ${appearance.newThreadBackgroundEffect === "gradient-blur" ? "bg-background-base" : ""}`}
            >
              {appearance.newThreadBackgroundEffect === "gradient-blur" ? (
                <GradientBlurBackground
                  className="gradient-blur-preview absolute inset-0"
                  style={{ opacity: appearance.chatBackgroundEmptyOpacity }}
                />
              ) : (
                <div
                  aria-hidden
                  className="chat-background-fade size-full bg-cover bg-center bg-no-repeat"
                  style={{
                    backgroundImage: "var(--chat-background-image)",
                    opacity: appearance.chatBackgroundEmptyOpacity,
                  }}
                />
              )}
              <span className="pointer-events-none absolute bottom-2 left-2 text-[11px] text-content/40">
                Empty chat preview at {emptyVisibility}%
              </span>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => void appearance.onChooseChatBackground()}
              disabled={busy}
              className="flex h-36 w-full flex-col items-center justify-center gap-2 text-content/40 hover:bg-content/5 hover:text-content/70 disabled:cursor-default disabled:opacity-40"
            >
              {busy ? (
                <Loader className="size-5 animate-spin" aria-hidden />
              ) : (
                <ImagePlus className="size-5" aria-hidden />
              )}
              <span className="text-[12px]">Choose an image</span>
            </button>
          )}
        </div>
        {hasImage ? (
          <div className="mt-3 flex items-center justify-end gap-2">
            <SecondaryButton
              onClick={() => void appearance.onChooseChatBackground()}
              disabled={busy}
            >
              {busy ? (
                <Loader className="size-3.5 animate-spin" aria-hidden />
              ) : null}
              Change
            </SecondaryButton>
            <SecondaryButton
              onClick={() => void appearance.onClearChatBackground()}
              disabled={busy}
              danger
            >
              Remove
            </SecondaryButton>
          </div>
        ) : null}
        {appearance.chatBackgroundError ? (
          <p className="mt-2 text-[12px] text-red-400">
            {appearance.chatBackgroundError}
          </p>
        ) : null}
      </div>
      {hasImage ? (
        <>
          <Row
            label="Background effect"
            description={
              NEW_THREAD_BACKGROUND_EFFECT_DESCRIPTIONS[
                appearance.newThreadBackgroundEffect
              ]
            }
          >
            <Segmented
              label="Background effect"
              value={appearance.newThreadBackgroundEffect}
              options={NEW_THREAD_BACKGROUND_EFFECTS.map((effect) => ({
                value: effect,
                label: NEW_THREAD_BACKGROUND_EFFECT_LABELS[effect],
              }))}
              onChange={appearance.onNewThreadBackgroundEffect}
              optionIdPrefix="new-thread-background-effect"
            />
          </Row>
          <Row
            label="Show on"
            description="Empty sessions only, or every conversation."
          >
            <Segmented
              label="Show background on"
              value={appearance.chatBackgroundScope}
              options={[
                { value: "empty", label: "Empty only" },
                { value: "all", label: "All sessions" },
              ]}
              onChange={appearance.onChatBackgroundScope}
            />
          </Row>
          <Row
            label="Empty chat visibility"
            description="Background strength before a chat has messages."
          >
            <Slider
              label="Empty chat background visibility"
              value={emptyVisibility}
              display={`${emptyVisibility}%`}
              min={Math.round(CHAT_BACKGROUND_OPACITY_MIN * 100)}
              max={Math.round(CHAT_BACKGROUND_OPACITY_MAX * 100)}
              onChange={appearance.onChatBackgroundEmptyOpacity}
            />
          </Row>
          <Row
            label="Session visibility"
            description="Background strength once the conversation has messages."
          >
            <Slider
              label="Session background visibility"
              value={sessionVisibility}
              display={`${sessionVisibility}%`}
              min={Math.round(CHAT_BACKGROUND_OPACITY_MIN * 100)}
              max={Math.round(CHAT_BACKGROUND_OPACITY_MAX * 100)}
              onChange={appearance.onChatBackgroundSessionOpacity}
            />
          </Row>
        </>
      ) : null}
    </Group>
  );
}

type ShortcutModifier = "metaKey" | "ctrlKey" | "altKey" | "shiftKey";

function shortcutModifier(event: KeyboardEvent): ShortcutModifier | null {
  if (event.key === "Meta" || event.code.startsWith("Meta")) return "metaKey";
  if (event.key === "Control" || event.code.startsWith("Control"))
    return "ctrlKey";
  if (event.key === "Alt" || event.code.startsWith("Alt")) return "altKey";
  if (event.key === "Shift" || event.code.startsWith("Shift"))
    return "shiftKey";
  return null;
}

function ShortcutEditor({
  name,
  display,
  resetVisible,
  onApply,
  onDisable,
  onReset,
}: {
  name: string;
  display: string | null;
  resetVisible: boolean;
  onApply: (shortcut: string) => void | Promise<void>;
  onDisable: () => void | Promise<void>;
  onReset: () => void | Promise<void>;
}) {
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState("");
  const held = useRef({
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
  });

  const run = async (action: () => void | Promise<void>) => {
    setRecording(false);
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  };

  const beginRecording = () => {
    held.current = {
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    };
    setPreview("");
    setError(null);
    setRecording(true);
  };

  useEffect(() => {
    if (!recording) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const bare =
        !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
      // An unmodified Tab leaves the recorder instead of trapping focus.
      if (bare && event.code === "Tab") {
        setRecording(false);
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.code === "Escape") {
        setRecording(false);
        setError(null);
        return;
      }
      // Delete disables, but only on its own so Cmd+Delete still records.
      if (bare && (event.code === "Backspace" || event.code === "Delete")) {
        void run(onDisable);
        return;
      }
      const modifier = shortcutModifier(event);
      if (modifier) held.current[modifier] = true;
      const modifiers = {
        metaKey: event.metaKey || held.current.metaKey,
        ctrlKey: event.ctrlKey || held.current.ctrlKey,
        altKey: event.altKey || held.current.altKey,
        shiftKey: event.shiftKey || held.current.shiftKey,
      };
      setPreview(
        quickComposerShortcutPreview(
          modifiers,
          modifier ? undefined : event.code,
          event.key,
        ),
      );
      if (modifier) return;
      const next = shortcutFromKeyEvent({ ...modifiers, code: event.code });
      if (next) void run(() => onApply(next));
    };
    const onKeyUp = (event: KeyboardEvent) => {
      const modifier = shortcutModifier(event);
      if (!modifier) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      held.current[modifier] = false;
      const modifiers = {
        metaKey: event.metaKey || held.current.metaKey,
        ctrlKey: event.ctrlKey || held.current.ctrlKey,
        altKey: event.altKey || held.current.altKey,
        shiftKey: event.shiftKey || held.current.shiftKey,
      };
      modifiers[modifier] = false;
      setPreview(quickComposerShortcutPreview(modifiers));
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
    };
  }, [onApply, onDisable, recording]);

  return (
    <div className="relative w-40 shrink-0">
      <div className="flex items-center gap-0.5">
        <input
          type="text"
          readOnly
          aria-label={`Change ${name} shortcut`}
          data-shortcut-recorder-active={recording ? "true" : undefined}
          aria-busy={busy || undefined}
          value={
            recording || busy ? preview || "Record…" : (display ?? "Disabled")
          }
          onFocus={beginRecording}
          onClick={beginRecording}
          onBlur={() => setRecording(false)}
          className={`h-6 w-28 shrink-0 truncate rounded-md border bg-transparent px-1.5 py-0 font-mono text-[11px] leading-none outline-none focus:border-accent ${
            busy ? "opacity-50" : ""
          } ${
            display === null
              ? "border-dashed border-content/15 text-content/35"
              : "border-content/15 text-content/80 hover:bg-content/10"
          }`}
        />
        {resetVisible ? (
          <button
            type="button"
            aria-label={`Reset ${name} shortcut`}
            disabled={busy}
            onClick={() => void run(onReset)}
            className="rounded-md px-1 py-1 text-content/35 hover:bg-content/10 hover:text-content disabled:opacity-50"
          >
            <RotateCcw className="size-3.5" />
          </button>
        ) : null}
      </div>
      {recording ? (
        <p
          className="pointer-events-none absolute top-1/2 right-full z-40 mr-3 -translate-y-1/2 text-[10px] whitespace-nowrap text-content/50"
          aria-live="polite"
        >
          Del disables · Esc cancels
        </p>
      ) : null}
      {error ? (
        <p
          role="alert"
          className="absolute top-full left-0 z-40 mt-1.5 w-max max-w-64 rounded-md border border-content/10 bg-background-base/95 px-2 py-1 text-[11px] whitespace-nowrap text-red-400 shadow-lg"
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}

function QuickComposerShortcutEditor() {
  const [shortcut, setShortcut] = useState(loadQuickComposerShortcut);
  const [enabled, setEnabled] = useState(loadQuickComposerEnabled);
  useSyncedPreferences(() => {
    setShortcut(loadQuickComposerShortcut());
    setEnabled(loadQuickComposerEnabled());
  });
  const apply = async (next: string) => {
    if (!isGlobalShortcut(next))
      throw new Error("Quick Composer needs ⌘ or Ctrl as a global hotkey");
    // Validate before the native call: a rejected chord must not leave the OS
    // holding a registered global hotkey that settings does not know about.
    validateKeybindingShortcut("App: Quick Composer", next);
    // Recording while the feature is off must not silently switch it back on.
    if (enabled) await setQuickComposerShortcut(true, next);
    saveQuickComposerShortcut(next);
    setShortcut(next);
  };
  const reset = async () => {
    // Reset restores the whole default state, including the enabled flag.
    validateKeybindingShortcut(
      "App: Quick Composer",
      QUICK_COMPOSER_DEFAULT_SHORTCUT,
    );
    await setQuickComposerShortcut(true, QUICK_COMPOSER_DEFAULT_SHORTCUT);
    saveQuickComposerEnabled(true);
    saveQuickComposerShortcut(QUICK_COMPOSER_DEFAULT_SHORTCUT);
    setShortcut(QUICK_COMPOSER_DEFAULT_SHORTCUT);
    setEnabled(true);
  };
  return (
    <ShortcutEditor
      name="quick composer"
      display={enabled ? quickComposerShortcutLabel(shortcut) : null}
      resetVisible={
        enabled !== true || shortcut !== QUICK_COMPOSER_DEFAULT_SHORTCUT
      }
      onApply={apply}
      onDisable={async () => {
        await setQuickComposerShortcut(false);
        saveQuickComposerEnabled(false);
        setEnabled(false);
      }}
      onReset={reset}
    />
  );
}

function KeybindingShortcutEditor({
  command,
  display,
  modified,
  onSave,
}: {
  command: string;
  display: string | null;
  modified: boolean;
  onSave: (
    command: string,
    override: KeybindingOverride,
  ) => void | Promise<void>;
}) {
  return (
    <ShortcutEditor
      name={command}
      display={display}
      resetVisible={modified}
      onApply={(shortcut) => onSave(command, { shortcut })}
      onDisable={() => onSave(command, { disabled: true })}
      onReset={() => onSave(command, {})}
    />
  );
}

function KeybindingsPage() {
  const [query, setQuery] = useState("");
  const [overrides, setOverrides] = useState(loadKeybindingOverrides);
  useEffect(
    () => subscribeKeybindings(() => setOverrides(loadKeybindingOverrides())),
    [],
  );
  const rows = useMemo(
    () => filterKeybindings(currentKeybindings(), query),
    [query, overrides],
  );

  const save = async (command: string, override: KeybindingOverride) => {
    const next = saveKeybindingOverride(command, override);
    if (IS_MAC) await invoke("keybindings_set_overrides", { overrides: next });
  };

  return (
    <Group
      title="All shortcuts"
      description="Click one, then press the new keys. Press Delete instead to turn it off."
      action={
        <div className="flex items-center gap-3">
          <span className="shrink-0 text-[12px] text-content/40 tabular-nums">
            {rows.length} {rows.length === 1 ? "binding" : "bindings"}
          </span>
          <label className="flex h-7 w-44 shrink-0 items-center gap-2 rounded-md border border-content/10 px-2 text-content/45 focus-within:border-content/20">
            <Search className="size-3.5 shrink-0" strokeWidth={1.75} />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Filter"
              aria-label="Filter keybindings"
              spellCheck={false}
              autoComplete="off"
              className="min-w-0 flex-1 bg-transparent text-[12px] text-content outline-none placeholder:text-content/35"
            />
          </label>
        </div>
      }
    >
      <div className="flex items-center border-b border-stroke bg-content/5 px-4 py-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-content/40">
        <span className="min-w-0 flex-1">Command</span>
        <span className="w-40 shrink-0">Keybinding</span>
        <span className="w-28 shrink-0">When</span>
      </div>
      {rows.length === 0 ? (
        <p className="px-4 py-3 text-[12px] text-content/45">
          No matching bindings
        </p>
      ) : (
        rows.map((row) => {
          const override = overrides[row.command];
          const disabled = override?.disabled === true;
          return (
            <div
              key={row.command}
              className="flex h-11 items-center border-b border-content/5 px-4 text-[12px] last:border-b-0"
            >
              <span
                className={`min-w-0 flex-1 truncate ${disabled ? "text-content/45" : ""}`}
              >
                {row.command}
              </span>
              {row.fixed ? (
                <span className="w-40 shrink-0">
                  <span className="inline-block h-6 w-28 truncate rounded-md border border-content/10 px-1.5 font-mono text-[11px] leading-6 text-content/60">
                    {row.keys}
                  </span>
                </span>
              ) : row.command === "App: Quick Composer" ? (
                <QuickComposerShortcutEditor />
              ) : (
                <KeybindingShortcutEditor
                  command={row.command}
                  display={disabled ? null : row.keys}
                  modified={Boolean(override)}
                  onSave={save}
                />
              )}
              <span className="w-28 shrink-0 font-mono text-[11px] text-content/40">
                {row.when}
              </span>
            </div>
          );
        })
      )}
    </Group>
  );
}

function ProvidersPage({
  onOpenSettings,
}: {
  onOpenSettings: (section: HealthSection) => void;
}) {
  const [claudeHooks, setClaudeHooks] = useState(loadClaudeHooks);
  const [idleAgentLimit, setIdleAgentLimit] =
    useState<IdleAgentLimit>(loadIdleAgentLimit);
  const [breaker, setBreaker] = useState(loadBreakerSetting);
  const [breakerSaveFailed, setBreakerSaveFailed] = useState(false);
  useSyncedPreferences(() => {
    setClaudeHooks(loadClaudeHooks());
    setIdleAgentLimit(loadIdleAgentLimit());
    setBreaker(loadBreakerSetting());
  });

  const onClaudeHooks = (next: boolean) => {
    saveClaudeHooks(next);
    setClaudeHooks(next);
  };

  const onIdleAgentLimit = (next: string) => {
    const limit = Number(next) as IdleAgentLimit;
    saveIdleAgentLimit(limit);
    setIdleAgentLimit(limit);
    // A lower limit takes effect now, not at the next finished turn.
    enforceHarnessIdleLimit();
  };

  return (
    <>
      <ProviderAccountsSettings />
      <AccountHealthSettings
        {...accountHealthControls}
        onOpenSettings={onOpenSettings}
      />
      <AgentList />
      <UsageDisplaySettings />

      <Group title="Advanced">
        <Row
          id="idle-agents"
          label="Keep idle agents ready"
          description="Finished chats stay warm for a few minutes, so a follow-up starts at once. Each one uses a few hundred MB of memory. Pick None if your computer is short on it."
        >
          <Segmented
            label="Keep idle agents ready"
            value={String(idleAgentLimit)}
            options={IDLE_AGENT_LIMITS.map((limit) => ({
              value: String(limit),
              label: limit === 0 ? "None" : String(limit),
            }))}
            onChange={onIdleAgentLimit}
          />
        </Row>
        <Row
          id="chat-memory-limit"
          label="Stop a chat that uses too much memory"
          description="Clupiler stops the chat and keeps it. Your next message wakes it."
        >
          <div className="[overflow-wrap:anywhere]">
            <Segmented
              label="Stop a chat that uses too much memory"
              value={breaker}
              options={BREAKER_OPTIONS}
              onChange={(next) => {
                const saved = saveBreakerSetting(next);
                setBreakerSaveFailed(!saved);
                if (saved) {
                  setBreaker(next);
                }
              }}
            />
            {breakerSaveFailed && (
              <p role="alert" className="mt-1 text-[12px] text-red-500 dark:text-red-400">
                Couldn't save the memory limit. Try again.
              </p>
            )}
          </div>
        </Row>
        <Row
          id="claude-hooks"
          label="Claude Code hooks"
          description="Run the hooks from your Claude settings.json files, as the Claude Code CLI does. Turn off if a hook is getting in the way. Applies from the next turn."
        >
          <Toggle
            label="Claude Code hooks"
            on={claudeHooks}
            onChange={onClaudeHooks}
          />
        </Row>
      </Group>
    </>
  );
}

/** Automatic account choice for new chats, per agent that supports it. */
function AutoAccountRow() {
  const claude = useAutoAccount("claude");
  const codex = useAutoAccount("codex");
  return (
    <Row
      id="auto-account"
      label="Pick the best account for me"
      description="New chats start on the account with the best plan that still has room."
    >
      {([
        ["claude", claude],
        ["codex", codex],
      ] as const).map(([provider, on]) => (
        <span
          key={provider}
          className="flex items-center gap-2 text-[12px] text-content/60"
        >
          {harnessTitle(provider)}
          <Toggle
            label={`Pick the best ${harnessTitle(provider)} account for me`}
            on={on}
            onChange={(next) => setAutoAccount(provider, next)}
          />
        </span>
      ))}
    </Row>
  );
}

function UsageDisplaySettings() {
  const showRemainingUsage = useShowRemainingUsage();
  const resume = usePreferenceValue(RESUME_AT_RESET_DEFAULT_KEY, resumeAtResetDefault);
  const maskEmails = useMaskEmails();
  return (
    <Group title="Usage and privacy">
      <Row
        id="show-remaining-usage"
        label="Show remaining usage"
        description="Usage meters show what is left instead of what is used."
      >
        <Toggle
          label="Show remaining usage"
          on={showRemainingUsage}
          onChange={saveShowRemainingUsage}
        />
      </Row>
      <Row
        id="resume-at-reset"
        label="Continue limited chats at reset"
        description="When a chat hits a usage limit, try again once after it resets. You can cancel in the chat."
      >
        <Toggle
          label="Continue limited chats at reset"
          on={resume}
          onChange={setResumeAtResetDefault}
        />
      </Row>
      <Row
        id="mask-emails"
        label="Mask account emails"
        description="Blur account emails until you click one, so they stay out of screenshots."
      >
        <Toggle
          label="Mask account emails"
          on={maskEmails}
          onChange={saveMaskEmails}
        />
      </Row>
    </Group>
  );
}

type AccountEditor = {
  provider: ProviderAccountProvider;
  accountId?: string;
  label: string;
};

function ProviderAccountsSettings() {
  const [version, setVersion] = useState(0);
  const [editor, setEditor] = useState<AccountEditor | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const [pendingLoginId, setPendingLoginId] = useState<string>();
  const [error, setError] = useState<string | null>(null);

  useEffect(
    () => subscribeProviderAccounts(() => setVersion((value) => value + 1)),
    [],
  );

  const startAdd = (provider: ProviderAccountProvider) => {
    setError(null);
    setEditor({ provider, label: "" });
  };

  const startRename = (account: ProviderAccount) => {
    setError(null);
    setEditor({
      provider: account.provider,
      accountId: account.id,
      label: account.label,
    });
  };

  const submitEditor = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!editor || !editor.label.trim() || working) return;
    const key = editor.accountId
      ? `rename:${editor.provider}:${editor.accountId}`
      : `add:${editor.provider}`;
    setWorking(key);
    setError(null);
    try {
      if (editor.accountId) {
        renameProviderAccount(editor.provider, editor.accountId, editor.label);
      } else {
        const account = newProviderAccount(editor.provider, editor.label);
        setPendingLoginId(account.id);
        await loginHarness(editor.provider, account.id);
        saveProviderAccount(account);
        void recheckHealth({ force: true, login: { harness: editor.provider, accountId: account.id } });
      }
      setEditor(null);
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Could not save this account",
      );
    } finally {
      setPendingLoginId(undefined);
      setWorking(null);
    }
  };

  const removeAccount = async (account: ProviderAccount) => {
    if (account.isDefault || working) return;
    const confirmed = await ask(
      `Remove “${account.label}”? Its stored credentials will be deleted and any running turns for this account will stop. Existing conversations stay in history, but cannot continue until you switch accounts.`,
      {
        title: `Remove ${harnessTitle(account.provider)} account`,
        kind: "warning",
        okLabel: "Remove account",
        cancelLabel: "Cancel",
      },
    );
    if (!confirmed) return;
    const key = `remove:${account.provider}:${account.id}`;
    setWorking(key);
    setError(null);
    try {
      await removeProviderAccountCredentials(account.provider, account.id);
      removeProviderAccount(account.provider, account.id);
      clearCachedRateLimits(account.provider, account.id);
      void recheckHealth();
      if (
        editor?.provider === account.provider &&
        editor.accountId === account.id
      ) {
        setEditor(null);
      }
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Could not remove this account",
      );
    } finally {
      setWorking(null);
    }
  };

  const identities = useProviderAccountIdentities(
    PROVIDER_ACCOUNT_PROVIDERS.flatMap(providerAccounts),
    version,
  );
  const usage = useProviderAccountUsage(version);

  return (
    <Group
      id="provider-accounts"
      title="Accounts"
      description="Each sign-in keeps its own login and usage. Switch between them from the usage meter at the bottom of the window."
      action={<AccountUsageRefresh usage={usage} />}
    >
      {PROVIDER_ACCOUNT_PROVIDERS.map((provider) => {
        const accounts = providerAccounts(provider);
        const adding = editor?.provider === provider && !editor.accountId;
        return (
          <div
            key={provider}
            className="border-b border-content/5 last:border-b-0"
          >
            <div className="flex items-center gap-4 px-4 py-3.5">
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-content/[0.05] ring-1 ring-inset ring-content/[0.06]">
                  <HarnessIcon harness={provider} className="size-4" />
                </span>
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-content">
                    {harnessTitle(provider)}
                  </div>
                  <div className="mt-0.5 text-[11px] text-content/40">
                    {accounts.length}{" "}
                    {accounts.length === 1 ? "account" : "accounts"}
                  </div>
                </div>
              </div>
              {supportsAccountProfiles(provider) ? (
                <button
                  type="button"
                  disabled={Boolean(working)}
                  onClick={() => startAdd(provider)}
                  className="flex shrink-0 items-center gap-1.5 rounded-md border border-content/10 px-2.5 py-1 text-[12px] text-content/70 transition-transform duration-150 hover:bg-content/10 hover:text-content active:scale-[0.97] disabled:cursor-default disabled:opacity-40"
                >
                  <Plus className="size-3.5" strokeWidth={1.75} aria-hidden />
                  Add account
                </button>
              ) : null}
            </div>
            <div className="border-t border-content/5 bg-content/[0.015] pl-10">
              {accounts.map((account) => {
                const editing =
                  editor?.provider === provider &&
                  editor.accountId === account.id;
                const removing = working === `remove:${provider}:${account.id}`;
                const identity = identities[identityKey(account)];
                const orgTag = identityOrganizationTag(identity);
                const limits = usage.usage[accountUsageKey(account)];
                return editing ? (
                  <ProviderAccountEditor
                    key={account.id}
                    editor={editor}
                    working={Boolean(working)}
                    onLabel={(label) =>
                      setEditor((current) =>
                        current ? { ...current, label } : current,
                      )
                    }
                    onCancel={() => setEditor(null)}
                    onSubmit={submitEditor}
                  />
                ) : (
                  <div
                    key={account.id}
                    className="flex h-12 items-center gap-3 border-b border-content/5 px-4 py-2 last:border-b-0"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-[12px] text-content/85">
                          {account.label}
                        </span>
                        {orgTag ? (
                          <span className="max-w-[8rem] shrink-0 truncate rounded bg-content/[0.07] px-1 text-[9px] leading-4 text-content/50">
                            {orgTag}
                          </span>
                        ) : null}
                      </div>
                      <div className="mt-0.5 flex min-w-0 items-center gap-2.5 text-[10px]">
                        <AccountStatusLabel
                          status={accountStatus(limits, usage.now)}
                          className="shrink-0"
                        />
                        <ProviderAccountSubtitle
                          identity={identity}
                          fallback={
                            account.isDefault
                              ? "Provider CLI profile"
                              : "Isolated profile"
                          }
                          className="truncate text-content/30"
                        />
                      </div>
                    </div>
                    <AccountUsageMeters limits={limits} now={usage.now} />
                    <div className="flex w-24 shrink-0 items-center justify-end gap-1">
                      {account.isDefault ? (
                        <span className="mr-1 text-[10px] font-medium uppercase tracking-wide text-content/30">
                          Default
                        </span>
                      ) : null}
                      <button
                        type="button"
                        disabled={Boolean(working)}
                        aria-label={`Rename ${account.label}`}
                        title="Rename account"
                        onClick={() => startRename(account)}
                        className="grid size-7 place-items-center rounded-md text-content/40 transition-transform duration-150 hover:bg-content/10 hover:text-content active:scale-[0.96] disabled:opacity-35"
                      >
                        <Pencil className="size-3.5" strokeWidth={1.75} />
                      </button>
                      {!account.isDefault ? (
                        <button
                          type="button"
                          disabled={Boolean(working)}
                          aria-label={`Remove ${account.label}`}
                          title="Remove account"
                          onClick={() => void removeAccount(account)}
                          className="grid size-7 place-items-center rounded-md text-content/35 transition-transform duration-150 hover:bg-red-400/10 hover:text-red-400 active:scale-[0.96] disabled:opacity-35"
                        >
                          {removing ? (
                            <Loader className="size-3.5 animate-spin" />
                          ) : (
                            <Trash2 className="size-3.5" strokeWidth={1.75} />
                          )}
                        </button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
              {adding && editor ? (
                <ProviderAccountEditor
                  editor={editor}
                  working={Boolean(working)}
                  pendingLoginId={pendingLoginId}
                  onLabel={(label) =>
                    setEditor((current) =>
                      current ? { ...current, label } : current,
                    )
                  }
                  onCancel={() => setEditor(null)}
                  onSubmit={submitEditor}
                />
              ) : null}
            </div>
          </div>
        );
      })}
      <AutoAccountRow />
      {error ? (
        <p
          className="border-t border-content/5 px-4 py-2.5 text-[11px] leading-4 text-red-400"
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </Group>
  );
}

function ProviderAccountEditor({
  editor,
  working,
  pendingLoginId,
  onLabel,
  onCancel,
  onSubmit,
}: {
  editor: AccountEditor;
  working: boolean;
  /** The new account whose browser sign-in is waiting. */
  pendingLoginId?: string;
  onLabel: (label: string) => void;
  onCancel: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}) {
  const adding = !editor.accountId;
  return (
    <div className="border-b border-content/5 last:border-b-0">
      <form
        className="flex h-12 items-center px-4 py-2"
        onSubmit={onSubmit}
      >
        <div
          data-provider-account-editor-field
          className="flex items-center pr-1 h-8 min-w-0 flex-1 overflow-hidden rounded-md border border-content/10 bg-content/[0.04] focus-within:border-accent/45"
        >
          <label className="h-full min-w-0 flex-1">
            <span className="sr-only">Account name</span>
            <input
              autoFocus
              type="text"
              maxLength={48}
              value={editor.label}
              disabled={working}
              placeholder="Work or Personal"
              aria-label={`${adding ? "New" : "Rename"} ${harnessTitle(editor.provider)} account`}
              onChange={(event) => onLabel(event.target.value)}
              className="h-full w-full bg-transparent px-2.5 text-[12px] text-content outline-none placeholder:text-content/25 disabled:opacity-50"
            />
          </label>
          <button
            type="button"
            disabled={working}
            onClick={onCancel}
            className="flex h-6 shrink-0 items-center rounded-[4.5px] bg-content/[0.05] px-2.5 text-[11px] text-content/45 transition-transform duration-150 hover:bg-content/10 hover:text-content active:scale-[0.97] disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={working || !editor.label.trim()}
            className="ml-1 flex h-6 shrink-0 items-center gap-1.5 rounded-[4.5px] bg-content px-2.5 text-[11px] font-medium text-background-base transition-transform duration-150 hover:bg-content/85 active:scale-[0.97] disabled:cursor-default disabled:opacity-40"
          >
            {working ? <Loader className="size-3 animate-spin" /> : null}
            {adding
              ? working
                ? "Waiting for browser…"
                : "Sign in and add"
              : "Save"}
          </button>
        </div>
      </form>
      {working && pendingLoginId ? (
        <div className="px-4 pb-2.5">
          <ReopenBrowserButton
            harness={editor.provider}
            accountId={pendingLoginId}
          />
        </div>
      ) : null}
    </div>
  );
}

function useArchivedProjects(): ArchivedProject[] {
  const [items, setItems] = useState(loadArchivedProjects);
  useEffect(
    () => subscribeArchivedProjects(() => setItems(loadArchivedProjects())),
    [],
  );
  return items;
}

function projectLabel(path: string): string {
  return resolveTabGroupLabel(
    projectKey(path),
    loadTabGroupLabels(),
    projectName(path),
  );
}

function ArchivePage({
  cwd,
  sessions,
  onOpenSession,
  onArchiveSession,
  onDeleteSession,
  onRestoreProject,
  onDeleteProject,
}: {
  cwd: string;
  sessions: SessionSummary[];
  onOpenSession: (sessionId: string) => void;
  onArchiveSession: (sessionId: string, archived: boolean) => void;
  onDeleteSession: (sessionId: string) => void;
  onRestoreProject?: (path: string) => void;
  onDeleteProject?: (path: string) => void;
}) {
  const [filters, setFilters] = useState(loadSessionSidebarFilters);
  useSyncedPreferences(() => setFilters(loadSessionSidebarFilters()));
  const [deleting, setDeleting] = useState<ArchivedProject | null>(null);
  const archivedProjects = useArchivedProjects();
  const archived = useMemo(
    () =>
      sessions
        .filter((session) => session.archived)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [sessions],
  );

  const onShowArchived = (showArchived: boolean) => {
    const next = { ...filters, showArchived };
    saveSessionSidebarFilters(next);
    setFilters(next);
  };

  return (
    <>
      <Group
        title="Archived projects"
        description="Archive a project from the rail to keep its chats without listing it in the sidebar."
      >
        {archivedProjects.length === 0 ? (
          <p className="px-4 py-3.5 text-[12px] text-content/45">
            No archived projects.
          </p>
        ) : (
          archivedProjects.map((project) => (
            <div
              key={project.path}
              className="flex items-center gap-3 border-b border-content/5 px-4 py-2.5 last:border-b-0"
            >
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px]">
                  {projectLabel(project.path)}
                </div>
                <div className="truncate text-[11px] text-content/40">
                  {prettyCwd(project.path)}
                </div>
              </div>
              {onRestoreProject ? (
                <SecondaryButton onClick={() => onRestoreProject(project.path)}>
                  Restore
                </SecondaryButton>
              ) : null}
              {onDeleteProject ? (
                <SecondaryButton danger onClick={() => setDeleting(project)}>
                  Delete
                </SecondaryButton>
              ) : null}
            </div>
          ))
        )}
      </Group>

      <Group
        title={
          looksLikeProject(cwd)
            ? `Archived in ${projectName(cwd)}`
            : "Archived conversations"
        }
      >
        <Row
          id="show-archived"
          label="Show archived in the sidebar"
          description="Keep archived conversations listed alongside the active ones."
        >
          <Toggle
            label="Show archived in the sidebar"
            on={filters.showArchived}
            onChange={onShowArchived}
          />
        </Row>
        {!looksLikeProject(cwd) ? (
          <p className="px-4 py-3.5 text-[12px] text-content/45">
            Open a project to see its archived conversations.
          </p>
        ) : archived.length === 0 ? (
          <p className="px-4 py-3.5 text-[12px] text-content/45">
            No archived conversations in this project.
          </p>
        ) : (
          archived.map((session) => (
            <div
              key={session.id}
              className="flex items-center gap-3 border-b border-content/5 px-4 py-2.5 last:border-b-0"
            >
              <HarnessIcon
                harness={session.harness}
                className="size-3.5 shrink-0"
              />
              <button
                type="button"
                onClick={() => onOpenSession(session.id)}
                className="min-w-0 flex-1 truncate text-left text-[13px] hover:text-content"
              >
                {sessionDisplayTitle(session.title, session.harness)}
              </button>
              <span className="shrink-0 text-[11px] text-content/35 tabular-nums">
                {formatDate(session.updatedAt)}
              </span>
              <SecondaryButton
                onClick={() => onArchiveSession(session.id, false)}
              >
                Unarchive
              </SecondaryButton>
              <SecondaryButton
                danger
                onClick={() => onDeleteSession(session.id)}
              >
                Delete
              </SecondaryButton>
            </div>
          ))
        )}
      </Group>

      {deleting ? (
        <RemoveProjectDialog
          name={projectLabel(deleting.path)}
          path={deleting.path}
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            onDeleteProject?.(deleting.path);
            setDeleting(null);
          }}
        />
      ) : null}
    </>
  );
}

function formatDate(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "";
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
    }).format(new Date(value));
  } catch {
    return "";
  }
}

/** Monos on or off, and each Mono the user has. */
function MonosPage() {
  const enabled = useSyncExternalStore(
    subscribeMonosEnabled,
    loadMonosEnabled,
    () => true,
  );
  const menuBarIcon = useSyncExternalStore(
    subscribeMonoMenuBarIcon,
    loadMonoMenuBarIcon,
    () => true,
  );
  const railPinned = useRailMonosPinned();
  const snapshot = useSyncExternalStore(subscribeMonos, monosSnapshot);
  const monos = useMemo(() => listMonos(), [snapshot]);

  return (
    <>
      <Group title="Monos">
        <Row
          id="monos-enabled"
          label="Show monos"
          description="Agents of your own on the project rail. Each works on the projects you give it, remembers what matters and picks up habits it runs on its own. Turn this off to hide them."
        >
          <Toggle label="Show monos" on={enabled} onChange={saveMonosEnabled} />
        </Row>
        <Row
          id="rail-monos-pinned"
          label="Pin monos to the icon rail"
          description="When the project rail is collapsed to icons, show each Mono at the top of the rail, above a divider, instead of inside the project picker."
        >
          <Toggle
            label="Pin monos to the icon rail"
            on={railPinned}
            onChange={saveRailMonosPinned}
            disabled={!enabled}
          />
        </Row>
        {IS_MAC && (
          <Row
            id="mono-menu-bar-icon"
            label="Menu bar icon"
            description="Chat with a Mono or open the quick composer from the macOS menu bar. Turn this off to hide the icon."
          >
            <Toggle
              label="Menu bar icon"
              on={menuBarIcon}
              onChange={saveMonoMenuBarIcon}
            />
          </Row>
        )}
      </Group>
      <Group
        id="mono-list"
        title="Your monos"
        description="Choose whether new sessions started by each Mono appear in the sidebar. Hidden sessions remain saved and can be opened from the Mono's chat. Add a Mono with the plus on the rail and choose its projects from its details."
      >
        {monos.length ? (
          monos.map((mono) => <MonoRow key={mono.id} mono={mono} />)
        ) : (
          <p className="px-4 py-3.5 text-[12px] text-content/45">
            No monos yet.
          </p>
        )}
      </Group>
    </>
  );
}

function MonoRow({ mono }: { mono: Mono }) {
  const look = monoLook(mono);
  return (
    <Row
      label={
        <span className="flex min-w-0 items-center gap-2">
          <PixelMascot
            name={look.mascot}
            color={look.color}
            still
            className="size-4 shrink-0"
          />
          <span className="truncate">{look.name}</span>
        </span>
      }
      description={
        look.projects.length
          ? `Works on ${monoProjectsPhrase(look.projects)}`
          : "No projects yet"
      }
    >
      <span className="text-[12px] leading-5 text-content/50">
        Show its chats in the sidebar
      </span>
      <Toggle
        label={`Show sessions started by ${look.name} in sidebar`}
        on={mono.showStartedSessionsInSidebar === true}
        onChange={(on) =>
          updateMono(mono.id, (entry) => ({
            ...entry,
            showStartedSessionsInSidebar: on,
          }))
        }
      />
      <ConfirmReset
        label="Reset Mono"
        title={`Reset ${look.name} to its defaults?`}
        body={`Its soul goes back to the default and its name to ${defaultMonoName(look.mascot)}. Changes to its soul can't be recovered.`}
        kept="Its conversation, projects, memory and habits will be kept."
        failure="Could not reset the Mono."
        onConfirm={() => resetMonoDefaults(mono.id)}
      >
        {(open, ref) => (
          <button
            ref={ref}
            type="button"
            title="Reset to defaults"
            aria-label={`Reset ${look.name} to defaults`}
            onClick={open}
            className="grid size-7 place-items-center rounded-md text-content/40 transition-transform duration-150 hover:bg-content/10 hover:text-content active:scale-[0.96]"
          >
            <RotateCcw className="size-3.5" strokeWidth={1.75} />
          </button>
        )}
      </ConfirmReset>
    </Row>
  );
}

const learnSettingsControls = { Group, Row, Toggle, Segmented };
export type LearnSettingsControls = typeof learnSettingsControls;
export const accountHealthControls = { Group, Row, Toggle, Select };
export type AccountHealthControls = typeof accountHealthControls;

/** Power saving: Follow system, Always or Never, and whether it is on now. */
function PowerSavingRow() {
  const power = usePowerState();
  const now = power.saving
    ? power.mode === "always"
      ? "On now."
      : "On now: Low Power Mode is on."
    : power.mode === "never"
      ? "Off now."
      : power.systemLowPower
        ? "Off now."
        : "Off now: Low Power Mode is off.";
  return (
    <Row
      id="power-saving"
      label="Power saving"
      description={`Does less in the background, so the battery lasts longer. Chats stay as fast. Follow system uses macOS Low Power Mode. ${now}`}
    >
      <Segmented<PowerMode>
        label="Power saving"
        value={power.mode}
        optionIdPrefix="power-mode"
        options={[
          { value: "follow", label: "Follow system" },
          { value: "always", label: "Always" },
          { value: "never", label: "Never" },
        ]}
        onChange={savePowerMode}
      />
    </Row>
  );
}

/** The shell, the card inside it and the accent, at the size of a menu icon. */
function WorkspaceThemeSwatch({ palette }: { palette: WorkspacePalette }) {
  return (
    <span
      aria-hidden
      className="relative block size-4 overflow-hidden rounded-[4px] border border-content/15"
      style={{ background: palette.surface }}
    >
      <span
        className="absolute inset-y-[3px] right-0 left-[5px] rounded-l-[2px]"
        style={{ background: palette.panelSolid }}
      />
      <span
        className="absolute top-[6px] left-[8px] size-[5px] rounded-full"
        style={{ background: palette.accent }}
      />
    </span>
  );
}

const ACCENT_COLOR_PRESETS = [
  "#4da3f5",
  "#8b5cf6",
  "#ec4899",
  "#ef4444",
  "#f59e0b",
  "#10b981",
] as const;

function AccentColorPicker({
  value,
  onChange,
}: {
  value: string | null;
  onChange: (value: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const colorIndex = value
    ? ACCENT_COLOR_PRESETS.indexOf(
        value as (typeof ACCENT_COLOR_PRESETS)[number],
      )
    : -1;
  const presetIndex = value == null ? 0 : colorIndex >= 0 ? colorIndex + 1 : -1;

  return (
    <div ref={root} className="w-48">
      <ColorSwatchRow
        colors={["var(--color-content)", ...ACCENT_COLOR_PRESETS]}
        labels={["Default", "Blue", "Violet", "Pink", "Red", "Orange", "Green"]}
        colorIndex={presetIndex >= 0 ? presetIndex : undefined}
        customColor={presetIndex < 0 ? (value ?? undefined) : undefined}
        customPickerOpen={open}
        onPickIndex={(index) => {
          setOpen(false);
          onChange(
            index === 0
              ? ACCENT_COLOR_DEFAULT
              : (ACCENT_COLOR_PRESETS[index - 1] ?? ACCENT_COLOR_PRESETS[0]),
          );
        }}
        onToggleCustom={() => setOpen((current) => !current)}
      />
      {open ? (
        <Popover
          anchor={root}
          side="bottom"
          align="end"
          width={248}
          onDismiss={() => setOpen(false)}
          className="px-2 pb-2"
        >
          <ColorPickerPopover
            value={value ?? ACCENT_COLOR_PRESETS[0]}
            onChange={onChange}
          />
        </Popover>
      ) : null}
    </div>
  );
}
