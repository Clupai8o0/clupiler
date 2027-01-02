import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
} from "react";
import { InboxNotificationMenu } from "../../features/inbox/ui/InboxNotificationMenu";
import {
  listMonos,
  MONO_STATUS_LABEL,
  monoLook,
  monosSnapshot,
  subscribeMonos,
  type MonoStatus,
} from "../../features/monos/model/mono";
import { MonoRailMascot } from "../../features/monos/ui/MonoRailMascot";
import {
  collectRailProjects,
  sameProjectPath,
  type RecentProject,
} from "../../features/projects/model/recents";
import {
  CurrentProjectIcon,
  useProjectLabel,
} from "../../features/projects/ui/CurrentProjectIcon";
import {
  SearchableProjectPicker,
  type PickerMonos,
} from "../../features/projects/ui/SearchableProjectPicker";
import type {
  RightPanelTab,
  SidebarTabId,
} from "../../features/settings/model/appearance";
import { useRailMonosPinned } from "../../features/settings/model/displayPrefs";
import {
  keybindingShortcutLabel,
  subscribeKeybindings,
} from "../../features/settings/model/settings";
import { MOD, SHIFT } from "../../platform/tauri/platform";
import {
  Chatting,
  ChevronLeft,
  ChevronRight,
  FileScript,
  GitBranch,
  Inbox,
  PanelLeft,
  Plus,
  Search,
  Settings,
  StickyNote,
  Zap,
  type IconComponent,
} from "../../shared/ui/icons";
import {
  unreadBadge,
  unreadLabel,
  type MonoRailProps,
} from "./MonoRailSection";
import { useRailTooltip } from "./RailTooltip";
import type { Props } from "./Sidebar";
import { IconButton } from "./TitleBar";
import { useProjectMenu } from "./useProjectMenu";

export type SidebarTab = SidebarTabId;

export const TAB_LABELS: Record<SidebarTab | RightPanelTab, string> = {
  sessions: "Sessions",
  inbox: "Inbox",
  files: "Explorer",
  changes: "Changes",
  graph: "History",
};

const COMPACT_TAB_ICONS: Record<SidebarTab, typeof PanelLeft> = {
  sessions: Chatting,
  inbox: Inbox,
  files: FileScript,
  changes: GitBranch,
};

export function projectPathBusy(
  paths: Iterable<string> | undefined,
  cwd: string,
): boolean {
  if (!paths) return false;
  for (const path of paths) {
    if (sameProjectPath(path, cwd)) return true;
  }
  return false;
}

export type SidebarNavItem = {
  label: string;
  icon: IconComponent;
  shortcut?: string;
  badge?: number;
  active?: boolean;
  dot?: boolean;
  onClick: () => void;
  onOpenContextMenu?: (x: number, y: number) => void;
};

/** Project picker whose rows open the shared project context menu. */
function SearchableProjectPickerWithMenu({
  onRemoveProject,
  onOpenNotificationSettings,
  ...pickerProps
}: Omit<
  ComponentProps<typeof SearchableProjectPicker>,
  "onProjectContextMenu" | "projectMenuActive"
> & {
  onRemoveProject?: Props["onRemoveProject"];
  onOpenNotificationSettings?: (projectPath?: string) => void;
}) {
  const projectMenu = useProjectMenu({
    onRemoveProject,
    onOpenNotificationSettings,
  });
  return (
    <>
      <SearchableProjectPicker
        {...pickerProps}
        onProjectContextMenu={projectMenu.open}
        projectMenuActive={projectMenu.isActive}
      />
      {projectMenu.element}
    </>
  );
}

function RailBadge({ count }: { count?: number }) {
  return count ? (
    <span aria-hidden className="absolute -right-1 -top-1 grid h-3.5 min-w-3.5 place-items-center rounded-full bg-background-base px-0.5 text-[9px] font-medium text-content/80 tabular-nums ring-1 ring-content/15">
      {count > 99 ? "99+" : count}
    </span>
  ) : null;
}

export function SidebarProjectPicker({
  cwd,
  recents,
  busy,
  onSelectProject,
  onOpenProject,
  onRemoveProject,
  onNew,
  onSearch,
  onOpenInbox,
  onOpenNotificationSettings,
  onOpenNotes,
  onOpenAutomations,
  learningItems,
  searchActive = false,
  inboxActive = false,
  notesActive = false,
  automationsActive = false,
  inboxUnseen = false,
}: {
  cwd: string;
  recents: RecentProject[];
  busy: boolean;
  onSelectProject: (path: string) => void;
  onOpenProject?: () => void;
  onRemoveProject?: Props["onRemoveProject"];
  onNew?: () => string | void;
  onSearch?: () => void;
  onOpenInbox?: () => void;
  onOpenNotificationSettings?: (projectPath?: string) => void;
  onOpenNotes?: () => void;
  onOpenAutomations?: () => void;
  learningItems: SidebarNavItem[];
  searchActive?: boolean;
  inboxActive?: boolean;
  notesActive?: boolean;
  automationsActive?: boolean;
  inboxUnseen?: boolean;
}) {
  const [inboxMenu, setInboxMenu] = useState<{ x: number; y: number } | null>(
    null,
  );
  const inboxTrigger = useRef<HTMLElement | null>(null);
  return (
    <div
      className="flex h-9 items-center gap-0.5 border-b border-stroke px-2"
      data-tauri-drag-region="deep"
    >
      <SearchableProjectPickerWithMenu
        cwd={cwd}
        recents={recents}
        busy={busy}
        className="flex-1"
        onSelectProject={onSelectProject}
        onOpenProject={onOpenProject}
        onRemoveProject={onRemoveProject}
        onOpenNotificationSettings={onOpenNotificationSettings}
      />
      <div className="ml-auto flex items-center">
        {onNew ? (
          <IconButton label={`New tab (${MOD}T)`} onClick={onNew}>
            <Plus className="size-3.5" strokeWidth={1.75} />
          </IconButton>
        ) : null}
        {onSearch ? (
          <IconButton
            label={`Search (${MOD}K)`}
            active={searchActive}
            onClick={onSearch}
          >
            <Search className="size-3.5" strokeWidth={1.75} />
          </IconButton>
        ) : null}
        {onOpenInbox ? (
          <IconButton
            label={inboxUnseen ? "Inbox, new items" : "Inbox"}
            active={inboxActive}
            onClick={onOpenInbox}
            onOpenContextMenu={(x, y) => {
              inboxTrigger.current =
                document.activeElement instanceof HTMLElement
                  ? document.activeElement
                  : null;
              setInboxMenu({ x, y });
            }}
          >
            <span className="relative">
              <Inbox className="size-3.5" strokeWidth={1.75} />
              {inboxUnseen ? (
                <span
                  aria-hidden
                  className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-accent"
                />
              ) : null}
            </span>
          </IconButton>
        ) : null}
        {onOpenNotes ? (
          <IconButton label="Notes" active={notesActive} onClick={onOpenNotes}>
            <StickyNote className="size-3.5" strokeWidth={1.75} />
          </IconButton>
        ) : null}
        {onOpenAutomations ? (
          <IconButton
            label="Automations"
            active={automationsActive}
            onClick={onOpenAutomations}
          >
            <Zap className="size-3.5" strokeWidth={1.75} />
          </IconButton>
        ) : null}
        {learningItems.map(({ label, icon: Icon, active, onClick, badge }) => (
          <IconButton key={label} label={label} active={active} onClick={onClick}>
            <span className="relative">
              <Icon className="size-3.5" />
              <RailBadge count={badge} />
            </span>
          </IconButton>
        ))}
      </div>
      {inboxMenu ? (
        <InboxNotificationMenu
          {...inboxMenu}
          projectPaths={[...collectRailProjects(recents, cwd).keys()]}
          onOpenSettings={onOpenNotificationSettings}
          onClose={() => {
            setInboxMenu(null);
            inboxTrigger.current?.focus();
          }}
        />
      ) : null}
    </div>
  );
}

export function CompactProjectRail({
  cwd,
  recents,
  busy,
  tabs,
  activeTab,
  tabShown,
  changesLabel,
  changeAdditions,
  changeDeletions,
  hasChanges,
  hasUnseenFinished,
  inboxUnseen,
  onSelectProject,
  onOpenProject,
  onRemoveProject,
  onTabChange,
  onSearch,
  searchActive,
  onOpenInbox,
  inboxActive,
  onOpenNotificationSettings,
  onOpenNotes,
  notesActive,
  onOpenAutomations,
  automationsActive,
  learningItems,
  onOpenSettings,
  onTogglePanel,
  onLeaveActive,
  titleBarAbove,
  monos,
  monoViewActive = false,
}: {
  cwd: string;
  recents: RecentProject[];
  busy: boolean;
  tabs: SidebarTab[];
  activeTab: SidebarTab;
  tabShown: boolean;
  changesLabel: string;
  changeAdditions: number;
  changeDeletions: number;
  hasChanges: boolean;
  /** A session here finished a reply the user has not opened. */
  hasUnseenFinished: boolean;
  inboxUnseen: boolean;
  onSelectProject?: (path: string) => void;
  onOpenProject?: () => void;
  onRemoveProject?: Props["onRemoveProject"];
  onTabChange: (tab: SidebarTab) => void;
  onSearch?: () => void;
  searchActive: boolean;
  onOpenInbox?: () => void;
  inboxActive: boolean;
  onOpenNotificationSettings?: (projectPath?: string) => void;
  onOpenNotes?: () => void;
  notesActive: boolean;
  onOpenAutomations?: () => void;
  learningItems: SidebarNavItem[];
  automationsActive: boolean;
  onOpenSettings?: () => void;
  onTogglePanel?: () => void;
  onLeaveActive?: () => void;
  titleBarAbove: boolean;
  /** Monos have no row here, so the project button lists them too. */
  monos?: MonoRailProps;
  /** A Mono fills the main area: no workspace tab is the current one. */
  monoViewActive?: boolean;
}) {
  const monosSnap = useSyncExternalStore(subscribeMonos, monosSnapshot);
  const monosPinned = useRailMonosPinned();
  const monoItems = useMemo(() => {
    if (!monos) return [];
    return listMonos().map((mono) => ({
      id: mono.id,
      ...monoLook(mono),
      status: monos.states.get(mono.id)?.status ?? "idle",
    }));
    // The roster is read through its snapshot.
  }, [monos, monosSnap]);
  const pickerMonos = useMemo((): PickerMonos | undefined => {
    if (!monos) return undefined;
    return {
      // Pinned Monos have their own buttons; the picker keeps "New mono".
      items: monosPinned ? [] : monoItems,
      activeId: monos.activeId,
      onOpen: monos.onOpen,
      onCreate: monos.onCreate,
    };
  }, [monos, monoItems, monosPinned]);
  const [inboxMenu, setInboxMenu] = useState<{ x: number; y: number } | null>(
    null,
  );
  const inboxTrigger = useRef<HTMLElement | null>(null);
  const action = (active: boolean, open?: () => void) =>
    active && onLeaveActive ? onLeaveActive : open;
  const workspaceActive =
    !searchActive &&
    !inboxActive &&
    !notesActive &&
    !automationsActive &&
    !learningItems.some((item) => item.active) &&
    !monoViewActive;
  const openWorkspaceTab = (nextTab: SidebarTab) => {
    if (!workspaceActive) onLeaveActive?.();
    onTabChange(nextTab);
  };
  const railTooltip = useRailTooltip();

  return (
    <nav
      aria-label="Project shortcuts"
      data-compact-project-rail
      {...railTooltip.handlers}
      className="sidebar-glass relative flex h-full w-12 shrink-0 flex-col items-center"
    >
      {titleBarAbove ? null : (
        <div
          className="h-10 w-full shrink-0 border-b border-stroke"
          data-tauri-drag-region="deep"
        />
      )}
      <span
        aria-hidden
        data-compact-rail-divider
        className={`pointer-events-none absolute bottom-0 right-0 w-px bg-stroke ${
          titleBarAbove ? "top-0" : "top-10"
        }`}
      />
      <div
        data-compact-rail-actions
        className="flex w-full shrink-0 flex-col items-center gap-1.5 py-1.5"
      >
        <CompactRailAction
          label="Expand projects"
          tooltip={false}
          icon={PanelLeft}
          onClick={onTogglePanel}
        />
        {monos && monosPinned && monoItems.length ? (
          <>
            <div
              role="group"
              aria-label="Monos"
              data-compact-rail-monos
              className="flex flex-col items-center gap-1.5"
            >
              {monoItems.map((mono) => (
                <CompactRailMono
                  key={mono.id}
                  name={mono.name}
                  job={mono.job}
                  mascot={mono.mascot}
                  color={mono.color}
                  status={mono.status}
                  active={mono.id === monos.activeId}
                  unseen={
                    mono.id === monos.activeId
                      ? 0
                      : (monos.unseenCounts?.get(mono.id) ?? 0)
                  }
                  onClick={() => monos.onOpen(mono.id)}
                />
              ))}
            </div>
            <span
              aria-hidden
              data-compact-rail-monos-divider
              className="h-px w-6 shrink-0 bg-stroke"
            />
          </>
        ) : null}
        {onSelectProject ? (
          <SearchableProjectPickerWithMenu
            cwd={cwd}
            recents={recents}
            busy={busy}
            compact
            className="w-full justify-center"
            onSelectProject={onSelectProject}
            onOpenProject={onOpenProject}
            onRemoveProject={onRemoveProject}
            onOpenNotificationSettings={onOpenNotificationSettings}
            monos={pickerMonos}
          />
        ) : null}
        <div
          role="tablist"
          aria-label="Workspace"
          aria-orientation="vertical"
          className="flex flex-col items-center gap-1.5"
        >
          {tabs.map((itemId) => (
            <CompactRailAction
              key={itemId}
              tab
              label={
                itemId === "changes"
                  ? changesLabel
                  : itemId === "sessions" && hasUnseenFinished
                    ? "Sessions, new replies"
                    : TAB_LABELS[itemId]
              }
              tipLabel={TAB_LABELS[itemId]}
              diff={
                itemId === "changes"
                  ? { additions: changeAdditions, deletions: changeDeletions }
                  : undefined
              }
              icon={COMPACT_TAB_ICONS[itemId]}
              active={workspaceActive && tabShown && activeTab === itemId}
              dot={
                (itemId === "changes" && hasChanges) ||
                (itemId === "sessions" && hasUnseenFinished)
              }
              onClick={() => openWorkspaceTab(itemId)}
            />
          ))}
        </div>
        <CompactRailAction
          label="Search"
          shortcut={`${MOD}K`}
          icon={Search}
          active={searchActive}
          onClick={action(searchActive, onSearch)}
        />
        <CompactRailAction
          label={inboxUnseen ? "Inbox, new items" : "Inbox"}
          icon={Inbox}
          active={inboxActive}
          dot={inboxUnseen}
          onClick={action(inboxActive, onOpenInbox)}
          onOpenContextMenu={(x, y) => {
            inboxTrigger.current =
              document.activeElement instanceof HTMLElement
                ? document.activeElement
                : null;
            setInboxMenu({ x, y });
          }}
        />
        {onOpenNotes ? (
          <CompactRailAction
            label="Notes"
            icon={StickyNote}
            active={notesActive}
            onClick={action(notesActive, onOpenNotes)}
          />
        ) : null}
        <CompactRailAction
          label="Automations"
          icon={Zap}
          active={automationsActive}
          onClick={action(automationsActive, onOpenAutomations)}
        />
        {learningItems.map(({ label, icon, active, badge, onClick }) => (
          <CompactRailAction
            key={label}
            label={label}
            icon={icon}
            active={active}
            badge={badge}
            onClick={action(!!active, onClick)}
          />
        ))}
      </div>
      <div className="min-h-2 flex-1" />
      <div className="flex w-full flex-col items-center gap-1 py-1.5">
        <CompactRailAction
          label="Settings"
          shortcut={`${MOD},`}
          tooltip={false}
          icon={Settings}
          onClick={onOpenSettings}
        />
      </div>
      {inboxMenu ? (
        <InboxNotificationMenu
          {...inboxMenu}
          projectPaths={[...collectRailProjects(recents, cwd).keys()]}
          onOpenSettings={onOpenNotificationSettings}
          onClose={() => {
            setInboxMenu(null);
            inboxTrigger.current?.focus();
          }}
        />
      ) : null}
      {railTooltip.tooltip}
    </nav>
  );
}

function CompactRailMono({
  name,
  job,
  mascot,
  color,
  status,
  active,
  unseen,
  onClick,
}: {
  name: string;
  /** What it does, in one line. */
  job?: string;
  mascot: string;
  color: string;
  status: MonoStatus;
  active: boolean;
  /** Replies the user has not read. */
  unseen: number;
  onClick: () => void;
}) {
  const label = [name, job, MONO_STATUS_LABEL[status]]
    .filter(Boolean)
    .join(", ");
  // An idle Mono says what it does; a busy one, how it is going.
  const tip = status === "idle" && job ? job : MONO_STATUS_LABEL[status];
  return (
    <button
      type="button"
      data-rail-tip={name}
      data-rail-tip-detail={unseen ? `${tip} · ${unreadLabel(unseen)}` : tip}
      aria-label={unseen ? `${label}, ${unreadLabel(unseen)}` : label}
      aria-current={active ? "true" : undefined}
      data-compact-rail-mono
      onClick={onClick}
      className={`relative grid size-8 shrink-0 place-items-center rounded-md active:scale-[0.97] ${
        active
          ? "bg-selection"
          : "opacity-65 hover:bg-content/10 hover:opacity-100"
      }`}
    >
      <MonoRailMascot name={mascot} color={color} status={status} />
      {unseen ? (
        <span
          aria-hidden
          data-mono-unread={unseen}
          className="absolute -right-0.5 -top-0.5 grid h-3.5 min-w-3.5 place-items-center rounded-full bg-background-base px-0.5 text-[9px] font-medium tabular-nums leading-none text-content/80 ring-1 ring-content/15"
        >
          {unreadBadge(unseen)}
        </span>
      ) : null}
    </button>
  );
}

function CompactRailAction({
  label,
  shortcut,
  tooltip = true,
  tipLabel = label,
  diff,
  icon: Icon,
  tab = false,
  active = false,
  dot = false,
  badge,
  onClick,
  onOpenContextMenu,
}: {
  label: string;
  shortcut?: string;
  tooltip?: boolean;
  /** The tooltip's name, when the accessible label carries more. */
  tipLabel?: string;
  /** Colored +n -n beside the tooltip's name. */
  diff?: { additions: number; deletions: number };
  icon: typeof PanelLeft;
  tab?: boolean;
  active?: boolean;
  dot?: boolean;
  badge?: number;
  onClick?: () => void;
  onOpenContextMenu?: (x: number, y: number) => void;
}) {
  return (
    <button
      type="button"
      role={tab ? "tab" : undefined}
      data-rail-tip={tooltip ? tipLabel : undefined}
      data-rail-tip-detail={tooltip ? shortcut : undefined}
      data-rail-tip-additions={
        tooltip && diff?.additions ? diff.additions : undefined
      }
      data-rail-tip-deletions={
        tooltip && diff?.deletions ? diff.deletions : undefined
      }
      aria-label={shortcut ? `${label} (${shortcut})` : label}
      aria-selected={tab ? active : undefined}
      aria-pressed={tab ? undefined : active}
      disabled={!onClick}
      onClick={onClick}
      onContextMenu={
        onOpenContextMenu
          ? (event) => {
              event.preventDefault();
              event.stopPropagation();
              event.currentTarget.focus();
              onOpenContextMenu(event.clientX, event.clientY);
            }
          : undefined
      }
      onKeyDown={
        onOpenContextMenu
          ? (event) => {
              if (
                event.key !== "ContextMenu" &&
                !(event.shiftKey && event.key === "F10")
              )
                return;
              event.preventDefault();
              event.stopPropagation();
              event.currentTarget.focus();
              const rect = event.currentTarget.getBoundingClientRect();
              onOpenContextMenu(rect.right, rect.top);
            }
          : undefined
      }
      className={`relative grid size-8 shrink-0 place-items-center rounded-md active:scale-[0.97] ${
        active
          ? "bg-selection text-content"
          : "text-content/50 hover:bg-content/10 hover:text-content"
      } disabled:cursor-default disabled:opacity-35`}
    >
      <Icon
        className={`size-4 ${dot ? "compact-rail-icon-with-dot" : ""}`}
        strokeWidth={1.75}
      />
      <RailBadge count={badge} />
      {dot ? (
        <span
          aria-hidden
          className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-accent"
        />
      ) : null}
    </button>
  );
}

/** Zen-style spaces at the foot of the inset sidebar: each project's logo or
 * mascot, the current one lifted, and a way to open another. */
/** Projects the spaces bar shows at once; the chevrons page through more. */
const SPACES_SHOWN = 5;

export function ProjectSpacesBar({
  projects,
  cwd,
  busyProjectPaths,
  onSelectProject,
  onProjectContextMenu,
}: {
  projects: readonly string[];
  cwd: string;
  busyProjectPaths?: Iterable<string>;
  onSelectProject: (path: string) => void;
  onProjectContextMenu: (
    path: string,
    x: number,
    y: number,
    trigger: HTMLElement,
  ) => void;
}) {
  const projectTooltip = useRailTooltip("top");
  const shortcuts = useSyncExternalStore(subscribeKeybindings, () =>
    [
      keybindingShortcutLabel("Project: Previous", `${MOD}${SHIFT}←`),
      keybindingShortcutLabel("Project: Next", `${MOD}${SHIFT}→`),
    ]
      .filter(Boolean)
      .join(" / "),
  );
  const shown = Math.min(projects.length, SPACES_SHOWN);
  const lastStart = Math.max(0, projects.length - shown);
  const activeIndex = projects.findIndex((path) => sameProjectPath(path, cwd));
  const [start, setStart] = useState(() =>
    Math.min(lastStart, Math.max(0, activeIndex - shown + 1)),
  );
  // Bring the current project into view when it changes from elsewhere,
  // moving the window no further than it needs to.
  useEffect(() => {
    if (activeIndex < 0) return;
    setStart((current) =>
      activeIndex < current
        ? activeIndex
        : activeIndex >= current + shown
          ? activeIndex - shown + 1
          : current,
    );
  }, [activeIndex, shown]);
  const first = Math.min(start, lastStart);
  const visible = projects.slice(first, first + shown);
  const rowRef = useRef<HTMLDivElement>(null);
  const step = (direction: -1 | 1) => {
    const next = Math.min(lastStart, Math.max(0, first + direction));
    if (next === first) return;
    setStart(next);
    // A short slide in from the side the new project comes from.
    const row = rowRef.current;
    if (
      !row ||
      typeof row.animate !== "function" ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    )
      return;
    row.animate(
      [
        { transform: `translateX(${direction * 12}px)`, opacity: 0.4 },
        { transform: "none", opacity: 1 },
      ],
      { duration: 200, easing: "cubic-bezier(0.32, 0.72, 0, 1)" },
    );
  };
  const chevron = (direction: -1 | 1) => {
    const disabled = direction < 0 ? first <= 0 : first >= lastStart;
    const Icon = direction < 0 ? ChevronLeft : ChevronRight;
    const label = direction < 0 ? "Previous projects" : "More projects";
    return (
      <button
        type="button"
        title={label}
        aria-label={label}
        disabled={disabled}
        data-tauri-drag-region="false"
        onClick={() => step(direction)}
        className="grid size-5 shrink-0 place-items-center rounded-md text-content/50 hover:bg-content/10 hover:text-content disabled:pointer-events-none disabled:opacity-30"
      >
        <Icon className="size-3.5" strokeWidth={1.75} />
      </button>
    );
  };
  return (
    // As tall as the usage footer beside it, so the two read as one strip.
    // A mini carousel: up to five spaces spread evenly, chevrons either side.
    // Its edges line up with the rows above, and its controls with the usage
    // footer's; each space takes an equal share.
    <div
      {...projectTooltip.handlers}
      data-project-strip
      className="flex h-[30px] shrink-0 items-center gap-1 px-2 pb-0.5"
    >
      {chevron(-1)}
      <div className="min-w-0 flex-1 overflow-hidden">
        <div
          ref={rowRef}
          role="tablist"
          aria-label="Projects"
          className="flex w-full items-center gap-1"
        >
          {visible.map((path) => (
            <ProjectSpaceButton
              key={path}
              path={path}
              active={sameProjectPath(path, cwd)}
              busy={projectPathBusy(busyProjectPaths, path)}
              shortcuts={shortcuts}
              onSelect={() => onSelectProject(path)}
              onContextMenu={(x, y, trigger) =>
                onProjectContextMenu(path, x, y, trigger)
              }
            />
          ))}
        </div>
      </div>
      {chevron(1)}
      {projectTooltip.tooltip}
    </div>
  );
}

function ProjectSpaceButton({
  path,
  active,
  busy,
  shortcuts,
  onSelect,
  onContextMenu,
}: {
  path: string;
  active: boolean;
  busy: boolean;
  shortcuts: string;
  onSelect: () => void;
  onContextMenu: (x: number, y: number, trigger: HTMLElement) => void;
}) {
  const label = useProjectLabel(path);
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      aria-label={busy ? `${label}, working` : label}
      data-rail-tip={label}
      data-rail-tip-detail={shortcuts || undefined}
      data-tauri-drag-region="false"
      onClick={active ? undefined : onSelect}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.focus();
        onContextMenu(event.clientX, event.clientY, event.currentTarget);
      }}
      onKeyDown={(event) => {
        if (
          event.key !== "ContextMenu" &&
          !(event.shiftKey && event.key === "F10")
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        onContextMenu(rect.left, rect.bottom, event.currentTarget);
      }}
      className={`relative grid h-5 min-w-0 flex-1 place-items-center rounded-md transition-[opacity,background-color] duration-200 ease-out motion-reduce:transition-none ${
        active
          ? "bg-content/10 opacity-100"
          : "opacity-45 hover:bg-content/5 hover:opacity-100"
      }`}
    >
      <CurrentProjectIcon
        cwd={path}
        busy={busy}
        className="size-3"
        mascotClassName="size-2.5"
      />
      {busy && !active ? (
        <span
          aria-hidden
          className="absolute right-1 top-0.5 size-1.5 rounded-full bg-accent"
        />
      ) : null}
    </button>
  );
}
