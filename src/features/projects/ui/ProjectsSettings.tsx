import { useEffect, useRef, useState, type ReactNode } from "react";
import { VERIFY_COMMAND_MAX } from "../../../app/shell/VerifyCommandForm";
import { pickFolders, revealPath } from "../../../platform/tauri/fs";
import { IS_MAC, IS_WIN } from "../../../platform/tauri/platform";
import { isEqualOrInside, pathKey, prettyCwd } from "../../../shared/lib/paths";
import { ArrowLeft, ChevronRight, FolderPlus } from "../../../shared/ui/icons";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import {
  useOperatorPolicy,
  type OperatorPolicyChange,
} from "../../agent-app/hooks/useOperatorPolicy";
import {
  withProjectOperator,
  withProjectPrivate,
  withProjectVerifyCommand,
  type OperatorPolicy,
} from "../../agent-app/model/operatorPolicy";
import { remoteProjectFor } from "../../connections/model/remoteProjects";
import { windowProjectClient, windowRealPath } from "../../orchestration/model/modelAvailability";
import {
  loadProjectProviderSettings,
  projectChatsUseWorktrees,
  setProjectChatsUseWorktrees,
  setProjectFullAccess,
  subscribeProjectProviders,
} from "../../sessions/model/projectProviders";
import { Group, Row, Toggle } from "../../settings/ui/settingsControls";
import { subscribeTabGroupAppearance, subscribeTabGroupLabels } from "../../workspace/model/tabGroups";
import { usePrivateProject } from "../hooks/usePrivateProject";
import { useProjectAccess } from "../hooks/useProjectAccess";
import { setProjectGroupAssignment, subscribeProjectGroups } from "../model/projectGroups";
import {
  collectRailProjects,
  isRemoteProjectPath,
  loadPinnedProjects,
  subscribeProjectRailOrder,
  type RecentProject,
} from "../model/recents";
import { ProjectIcon, ProjectLookSettings, useProjectLook, type ProjectLook } from "./ProjectLookSettings";
import { ProjectModelsDialog } from "./ProjectModelsDialog";
import { RemoveProjectDialog } from "./RemoveProjectDialog";

export type ProjectsSettingsProps = {
  cwd: string;
  recents?: RecentProject[];
  /** The open project's path; null shows the list. */
  project: string | null;
  onProjectChange: (path: string | null) => void;
  onArchiveProject?: (path: string) => void;
  onDeleteProject?: (path: string) => void;
  /** Extra cards for the open project, rendered between "New chats" and "Look". */
  children?: ReactNode;
};

const REVEAL_LABEL = IS_MAC
  ? "Reveal in Finder"
  : IS_WIN
    ? "Reveal in File Explorer"
    : "Open Containing Folder";

const INPUT =
  "min-w-0 rounded-md border border-content/10 bg-content/5 px-2.5 py-1.5 text-[12px] text-content outline-none focus:ring-1 focus:ring-accent";
const EMPTY = "px-4 py-3.5 text-[12px] text-content/50";

type ProjectPolicy = ReturnType<typeof useProjectPolicy>;

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function useProjectPolicy() {
  const { policy, error, update } = useOperatorPolicy();
  const [actionError, setActionError] = useState<string | null>(null);

  /** True once saved. A failure is shown on the page and leaves the file as it was. */
  const apply = async (change: OperatorPolicyChange) => {
    setActionError(null);
    try {
      await update(change);
      return true;
    } catch (failure) {
      setActionError(`Could not save: ${errorText(failure)}`);
      return false;
    }
  };

  const setPrivate = (path: string, on: boolean) =>
    apply((current) => withProjectPrivate(current, path, on, windowProjectClient));

  return { policy, apply, setPrivate, error: actionError ?? error, setActionError };
}

/**
 * A switch kept in the policy file. Until the file is read there is no answer
 * to show, and an off switch would say "not private".
 */
function PolicySwitch({
  label,
  on,
  error,
  onChange,
}: {
  label: string;
  on: boolean | null;
  error: string | null;
  onChange: (on: boolean) => void;
}) {
  if (on === null) {
    return (
      <span role="status" className="text-[12px] text-content/50">
        {error ? "Can't tell" : <span className="sr-only">Checking</span>}
      </span>
    );
  }
  return <Toggle label={label} on={on} onChange={onChange} />;
}

function usePrivateFolder(policy: OperatorPolicy | null, path: string, isPrivate: boolean | null) {
  const [linked, setLinked] = useState<{ policy: OperatorPolicy; path: string; folder: string }>();
  const key = pathKey(path);
  const own =
    policy &&
    (policy.projects[key] ??
      Object.entries(policy.projects).find(([other]) => other.toLowerCase() === key.toLowerCase())?.[1]);
  const inherited = isPrivate && own?.client === undefined;
  const direct =
    inherited &&
    policy?.clientFolders.find((folder) => isEqualOrInside(path.toLowerCase(), folder.toLowerCase()));

  useEffect(() => {
    if (!policy || !inherited || direct) return;
    let active = true;
    // A linked path need not contain the name of the folder it inherits from.
    const findFolder = async () => {
      for (const folder of policy.clientFolders) {
        const onlyFolder = { ...policy, projects: {}, clientFolders: [folder] };
        const inside = await windowProjectClient(onlyFolder, path).catch(() => false);
        if (!active) return;
        if (inside) {
          setLinked({ policy, path, folder });
          return;
        }
      }
    };
    void findFolder();
    return () => {
      active = false;
    };
  }, [policy, path, inherited, direct]);

  return direct || (inherited && linked?.policy === policy && linked.path === path && linked.folder);
}

function isRemote(path: string) {
  return !!remoteProjectFor(path) || isRemoteProjectPath(path);
}

export function ProjectsSettings(props: ProjectsSettingsProps): ReactNode {
  const settings = useProjectPolicy();
  const lookFor = useProjectLook();
  const [, setRevision] = useState(0);
  useEffect(() => {
    const update = () => setRevision((revision) => revision + 1);
    const stops = [
      // Also hears pins and paths changed in other windows.
      subscribeProjectRailOrder(update),
      subscribeProjectProviders(update),
      subscribeTabGroupLabels(update),
      subscribeTabGroupAppearance(update),
      subscribeProjectGroups(update),
    ];
    return () => stops.forEach((stop) => stop());
  }, []);

  const pins = loadPinnedProjects();
  const pinned = new Set(pins.map(pathKey));
  const { cwd, recents, project, onProjectChange } = props;
  const listed = [...collectRailProjects(recents ?? [], cwd, pins).values()];
  const listedKeys = new Set(listed.map(({ path }) => pathKey(path).toLowerCase()));
  // A closed project keeps its rule, so it stays reachable here.
  const unlisted = Object.keys(settings.policy?.projects ?? {}).filter(
    (path) => !listedKeys.has(pathKey(path).toLowerCase()),
  );
  return (
    <>
      {settings.error && (
        <p role="alert" className="mb-3 text-xs text-red-400">
          {settings.error}
        </p>
      )}
      {project === null ? (
        <>
          <ProjectList
            projects={listed}
            pinned={pinned}
            lookFor={lookFor}
            settings={settings}
            onOpen={onProjectChange}
          />
          <PrivateFolders settings={settings} />
          {unlisted.length > 0 && (
            <Group
              title="Not in your list"
              description="Projects you closed that still have their own settings."
            >
              <ProjectRows
                looks={unlisted.map(lookFor)}
                pinned={pinned}
                settings={settings}
                onOpen={onProjectChange}
              />
            </Group>
          )}
        </>
      ) : (
        <ProjectDetail
          key={project}
          {...props}
          look={lookFor(project)}
          pinned={pinned.has(pathKey(project))}
          settings={settings}
        />
      )}
    </>
  );
}

function ProjectList({
  projects,
  pinned,
  lookFor,
  settings,
  onOpen,
}: {
  projects: RecentProject[];
  pinned: Set<string>;
  lookFor: (path: string) => ProjectLook;
  settings: ProjectPolicy;
  onOpen: (path: string) => void;
}) {
  const [filter, setFilter] = useState("");
  const searchable = projects.length > 8;
  const query = searchable ? filter.trim().toLowerCase() : "";
  const shown = projects
    .map(({ path, openedAt }) => ({ look: lookFor(path), openedAt, pinned: pinned.has(pathKey(path)) }))
    .filter(({ look }) =>
      [look.name, look.path, prettyCwd(look.path)].some((text) => text.toLowerCase().includes(query)),
    )
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.openedAt - a.openedAt)
    .map(({ look }) => look);

  return (
    <Group
      id="project-list"
      title="Your projects"
      description="Pick a project to change how it works. Private keeps its chats away from your other projects."
    >
      {searchable && (
        <div className="px-4 pt-3">
          <input
            aria-label="Find a project"
            placeholder="Find a project"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setFilter("");
              }
            }}
            className={`${INPUT} w-full`}
          />
        </div>
      )}
      {shown.length === 0 && (
        <p className={EMPTY}>
          {projects.length ? "No project matches." : "Open a project and it will show up here."}
        </p>
      )}
      <ProjectRows looks={shown} pinned={pinned} settings={settings} onOpen={onOpen} />
    </Group>
  );
}

function ProjectRows({
  looks,
  pinned,
  settings,
  onOpen,
}: {
  looks: ProjectLook[];
  pinned: Set<string>;
  settings: ProjectPolicy;
  onOpen: (path: string) => void;
}) {
  return (
    <div className="[&_.settings-row]:relative [&_.settings-row]:flex-row! [&_.settings-row]:items-center">
      {looks.map((look) => (
        <ProjectRow
          key={look.key}
          look={look}
          pinned={pinned.has(pathKey(look.path))}
          settings={settings}
          onOpen={onOpen}
        />
      ))}
    </div>
  );
}

type ProjectInfo = { look: ProjectLook; pinned: boolean; settings: ProjectPolicy };

function ProjectRow({ look, pinned, settings, onOpen }: ProjectInfo & { onOpen: (path: string) => void }) {
  const { path, name } = look;
  const { policy, setPrivate } = settings;
  const isPrivate = usePrivateProject(policy, path);
  const access = useProjectAccess(policy, path);
  const badges = [
    pinned && "Pinned",
    loadProjectProviderSettings(path).askForApprovals && "Asks first",
    !isRemote(path) && !projectChatsUseWorktrees(path) && "Works in folder",
    access && !access.operator && "Kept to itself",
  ];

  return (
    <Row
      label={
        <button
          type="button"
          aria-label={`Open ${name}`}
          title={path}
          onClick={() => onOpen(path)}
          className="group flex w-full items-center gap-3 rounded-md text-left focus-visible:outline-2 focus-visible:outline-accent"
        >
          <ProjectIcon look={look} />
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-1.5">
              <span className="truncate group-hover:text-accent">{name}</span>
              {badges.map(
                (badge) =>
                  badge && (
                    <span
                      key={badge}
                      className="rounded bg-content/5 px-1.5 py-0.5 text-[10px] font-normal text-content/55"
                    >
                      {badge}
                    </span>
                  ),
              )}
            </span>
            <span className="mt-0.5 block truncate text-[12px] font-normal text-content/50" title={path}>
              {prettyCwd(path)}
            </span>
          </span>
          <span className="absolute inset-y-0 right-2 grid w-8 place-items-center text-content/45 group-hover:text-content">
            <ChevronRight className="size-4" />
          </span>
        </button>
      }
    >
      <div role="group" aria-label={path} className="mr-8 flex items-center gap-2">
        <span className="text-[11px] text-content/55">Private</span>
        <PolicySwitch
          label={`Private: ${name}`}
          on={isPrivate}
          error={settings.error}
          onChange={(on) => setPrivate(path, on)}
        />
      </div>
    </Row>
  );
}

function PrivateFolders({ settings }: { settings: ProjectPolicy }) {
  const { policy, apply, setActionError } = settings;
  const addFolders = async () => {
    setActionError(null);
    try {
      const picked = await pickFolders("Add private folder");
      void apply((current) => {
        const seen = new Set(current.clientFolders.map(pathKey));
        const added: string[] = [];
        for (const folder of picked) {
          const key = pathKey(folder);
          if (!seen.has(key)) {
            seen.add(key);
            added.push(folder);
          }
        }
        return added.length ? { ...current, clientFolders: [...current.clientFolders, ...added] } : current;
      });
    } catch (failure) {
      setActionError(`Could not open the folder picker: ${errorText(failure)}`);
    }
  };

  return (
    <Group
      id="private-folders"
      title="Private folders"
      description="Every project inside these folders is private, unless you turn it off for that project."
      action={
        <SecondaryButton disabled={!policy} onClick={addFolders}>
          <FolderPlus className="size-3.5" strokeWidth={1.75} />
          Add folder…
        </SecondaryButton>
      }
    >
      {!policy && !settings.error && <p className={EMPTY}>Loading…</p>}
      {policy?.clientFolders.length === 0 && <p className={EMPTY}>No private folders.</p>}
      {policy?.clientFolders.map((folder) => (
        <Row
          key={pathKey(folder)}
          label={
            <span className="block truncate font-mono text-[12px] text-content/80" title={folder}>
              {prettyCwd(folder)}
            </span>
          }
        >
          <SecondaryButton
            aria-label={`Remove ${prettyCwd(folder)}`}
            onClick={() =>
              apply((current) => ({
                ...current,
                clientFolders: current.clientFolders.filter((item) => pathKey(item) !== pathKey(folder)),
              }))
            }
          >
            Remove
          </SecondaryButton>
        </Row>
      ))}
    </Group>
  );
}

function ProjectDetail({
  look,
  pinned,
  settings,
  children,
  onProjectChange,
  onArchiveProject,
  onDeleteProject,
}: ProjectInfo & ProjectsSettingsProps) {
  const { path, name } = look;
  const remote = isRemote(path);

  return (
    <div className="wrap-anywhere">
      <header className="pb-4">
        <button
          type="button"
          className="mb-4 flex items-center gap-1.5 rounded text-xs text-content/60 hover:text-content focus-visible:outline-2 focus-visible:outline-accent"
          onClick={() => onProjectChange(null)}
        >
          <ArrowLeft className="size-3.5" />
          All projects
        </button>
        <div className="flex items-center gap-2.5">
          <ProjectIcon look={look} />
          <h1 className="truncate text-[20px] font-semibold leading-tight text-content" title={name}>
            {name}
          </h1>
        </div>
        <p className="mt-1.5 truncate text-[12px] text-content/50" title={path}>
          {prettyCwd(path)}
        </p>
      </header>
      <PrivacyAndAccess path={path} settings={settings} />
      <NewChats look={look} remote={remote} settings={settings} />
      {children}
      <ProjectLookSettings look={look} pinned={pinned} />
      <ManageProject
        look={look}
        remote={remote}
        onArchiveProject={onArchiveProject}
        onDeleteProject={onDeleteProject}
        onProjectChange={onProjectChange}
      />
    </div>
  );
}

function PrivacyAndAccess({ path, settings }: { path: string; settings: ProjectPolicy }) {
  const { policy, apply, setPrivate } = settings;
  const isPrivate = usePrivateProject(policy, path);
  const access = useProjectAccess(policy, path);
  const folder = usePrivateFolder(policy, path, isPrivate);

  return (
    <Group title="Privacy and access">
      <Row
        id="project-private"
        label="Private project"
        description={
          "For client or sensitive work. Other projects can't see its chats, and only Claude Code and Codex run here." +
          (folder ? ` On because it is inside ${prettyCwd(folder)}.` : "")
        }
      >
        <PolicySwitch
          label="Private project"
          on={isPrivate}
          error={settings.error}
          onChange={(on) => setPrivate(path, on)}
        />
      </Row>
      <Row
        id="project-operator"
        label="Let chats run other chats"
        description={
          isPrivate
            ? "Agents here can see, message and start chats in this project only, because it is private."
            : "Agents here can see, message and start your other chats. Private projects stay out of reach."
        }
      >
        <PolicySwitch
          label="Let chats run other chats"
          on={access && access.operator}
          error={settings.error}
          onChange={(on) =>
            apply((current) => withProjectOperator(current, path, on, windowRealPath))
          }
        />
      </Row>
      <Row
        id="project-full-access"
        label="Full access for new chats"
        description="New chats run commands and change files without asking. Turn off to approve each step."
      >
        <Toggle
          label="Full access for new chats"
          on={!loadProjectProviderSettings(path).askForApprovals}
          onChange={(on) => setProjectFullAccess(path, on)}
        />
      </Row>
    </Group>
  );
}

function CheckCommand({ path, settings }: { path: string; settings: ProjectPolicy }) {
  const { policy, apply } = settings;
  const access = useProjectAccess(policy, path);
  const saved = access?.verifyCommand ?? "";
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const value = draft ?? saved;
  const command = value.trim();
  const tooLong = command.length > VERIFY_COMMAND_MAX;
  const save = async () => {
    if (!access || saving || tooLong || value === saved) return;
    setSaving(true);
    const success = await apply((current) =>
      withProjectVerifyCommand(current, path, command, windowRealPath),
    );
    if (success) setDraft((text) => (text === value ? null : text));
    setSaving(false);
  };

  return (
    <Row
      id="project-verify"
      label="Check command"
      description="Runs before a worker's task counts as done. Leave empty to skip."
    >
      <input
        className={`${INPUT} w-52 max-w-full font-mono`}
        aria-label="Check command"
        placeholder="npm test"
        spellCheck={false}
        autoComplete="off"
        aria-invalid={tooLong}
        disabled={!access}
        value={value}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            setDraft(null);
          } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void save();
          }
        }}
      />
      {value !== saved && (
        <SecondaryButton disabled={saving || tooLong} onClick={save}>
          Save
        </SecondaryButton>
      )}
      {tooLong && (
        <p role="alert" className="w-full text-right text-xs text-red-400">
          Keep the command to {VERIFY_COMMAND_MAX.toLocaleString("en-US")} characters or fewer.
        </p>
      )}
    </Row>
  );
}

function NewChats({
  look,
  remote,
  settings,
}: {
  look: ProjectLook;
  remote: boolean;
  settings: ProjectPolicy;
}) {
  const [models, setModels] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const { path, name } = look;

  return (
    <Group title="New chats">
      <Row
        id="project-own-copy"
        label="Own copy of the code per chat"
        description={
          remote
            ? "Only for projects on this computer. This one is on another machine."
            : "Each new chat works in its own git worktree, so chats don't clash. Turn off to work right in the project folder."
        }
      >
        {!remote && (
          <Toggle
            label="Own copy of the code per chat"
            on={projectChatsUseWorktrees(path)}
            onChange={(on) => setProjectChatsUseWorktrees(path, on)}
          />
        )}
      </Row>
      <CheckCommand path={path} settings={settings} />
      <Row
        id="project-models"
        label="What can run here"
        description="See every model and whether this project allows it."
      >
        <SecondaryButton ref={trigger} disabled={!settings.policy} onClick={() => setModels(true)}>
          See models
        </SecondaryButton>
        {models && settings.policy && (
          <ProjectModelsDialog
            path={path}
            name={name}
            policy={settings.policy}
            onClose={() => {
              setModels(false);
              trigger.current?.focus();
            }}
          />
        )}
      </Row>
    </Group>
  );
}

function ManageProject({
  look,
  remote,
  onProjectChange,
  onArchiveProject,
  onDeleteProject,
}: Pick<ProjectsSettingsProps, "onProjectChange" | "onArchiveProject" | "onDeleteProject"> & {
  look: ProjectLook;
  remote: boolean;
}) {
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const { path, name } = look;

  return (
    <Group title="Manage">
      <Row
        id="project-folder"
        label="Folder"
        description={remote ? `${path}, on another machine.` : path}
      >
        {!remote && (
          <SecondaryButton
            onClick={() => {
              setError(null);
              void revealPath(path).catch((failure: unknown) => setError(errorText(failure)));
            }}
          >
            {REVEAL_LABEL}
          </SecondaryButton>
        )}
        {error && (
          <p role="alert" className="text-xs text-red-400">
            {error}
          </p>
        )}
      </Row>
      {onArchiveProject && (
        <Row
          id="project-archive"
          label="Archive"
          description="Hides the project. Its chats are kept, and you can bring it back from Archive."
        >
          <SecondaryButton
            onClick={() => {
              onArchiveProject(path);
              onProjectChange(null);
            }}
          >
            Archive
          </SecondaryButton>
        </Row>
      )}
      {onDeleteProject && (
        <Row
          id="project-delete"
          label="Delete"
          description="Removes the project and its saved chats from MonoCode. Your files stay on disk."
        >
          <SecondaryButton ref={trigger} danger onClick={() => setRemoving(true)}>
            Delete…
          </SecondaryButton>
          {removing && (
            <RemoveProjectDialog
              path={path}
              name={name}
              onCancel={() => {
                setRemoving(false);
                trigger.current?.focus();
              }}
              onConfirm={() => {
                setRemoving(false);
                setProjectGroupAssignment(path, null);
                onDeleteProject(path);
                onProjectChange(null);
              }}
            />
          )}
        </Row>
      )}
    </Group>
  );
}
