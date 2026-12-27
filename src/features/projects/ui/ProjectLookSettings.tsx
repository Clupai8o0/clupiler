import { useEffect, useRef, useState } from "react";
import { normalizeHex } from "../../../shared/lib/colorUtils";
import { projectKey, projectName } from "../../../shared/lib/paths";
import { ColorPickerPopover, ColorSwatchRow } from "../../../shared/ui/ColorPickerPopover";
import { Popover } from "../../../shared/ui/Popover";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { Group, Row, Select, Toggle } from "../../settings/ui/settingsControls";
import {
  TAB_GROUP_COLORS,
  loadTabGroupColors,
  loadTabGroupCustomColors,
  loadTabGroupLabels,
  loadTabGroupMascots,
  resolveTabGroupColor,
  resolveTabGroupColorIndex,
  resolveTabGroupCustomColor,
  resolveTabGroupLabel,
  resolveTabGroupLogo,
  resolveTabGroupMascot,
  saveTabGroupColor,
  saveTabGroupCustomColor,
  saveTabGroupLabel,
  saveTabGroupMascot,
} from "../../workspace/model/tabGroups";
import { useTabGroupLogos } from "../hooks/useTabGroupLogos";
import {
  createProjectGroup,
  loadProjectGroupAssignments,
  loadProjectGroups,
  projectGroupIdForPath,
  saveProjectGroups,
  setProjectGroupAssignment,
} from "../model/projectGroups";
import { clearProjectLogo, pickAndSetProjectLogo } from "../model/projectLogos";
import { PROJECT_MASCOTS, projectMascot } from "../model/projectMascots";
import { toggleProjectPin } from "../model/recents";
import { ProjectBackgroundDialog } from "./ProjectBackgroundDialog";
import { ProjectLogoIcon } from "./ProjectLogoIcon";
import { ProjectMascot } from "./ProjectMascot";

/** Read each appearance map once for the whole list. */
export function useProjectLook() {
  const logos = useTabGroupLogos();
  const labels = loadTabGroupLabels();
  const colors = loadTabGroupColors();
  const custom = loadTabGroupCustomColors();
  const mascots = loadTabGroupMascots();
  return (path: string) => {
    const key = projectKey(path);
    const folder = projectName(path);
    return {
      path,
      key,
      folder,
      name: resolveTabGroupLabel(key, labels, folder),
      logo: resolveTabGroupLogo(key, logos),
      mascot: resolveTabGroupMascot(key, mascots),
      color: resolveTabGroupColor(key, colors, custom, folder),
      colorIndex: resolveTabGroupColorIndex(key, colors, custom),
      customColor: resolveTabGroupCustomColor(key, custom),
    };
  };
}

export type ProjectLook = ReturnType<ReturnType<typeof useProjectLook>>;

export function ProjectIcon({ look }: { look: ProjectLook }) {
  return look.logo ? (
    <ProjectLogoIcon path={look.logo} className="size-5 shrink-0" />
  ) : (
    <ProjectMascot project={look.folder} name={look.mascot} color={look.color} className="size-5 shrink-0" />
  );
}

function ProjectNameInput({ look }: { look: ProjectLook }) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft !== null && draft.trim() !== look.name) {
      saveTabGroupLabel(look.key, draft);
    }
    setDraft(null);
  };

  return (
    <input
      aria-label="Name"
      placeholder={look.folder}
      value={draft ?? look.name}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setDraft(null);
        } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          commit();
        }
      }}
      className="w-56 max-w-full rounded-md border border-content/10 bg-content/5 px-2.5 py-1.5 text-[12px] text-content outline-none focus:ring-1 focus:ring-accent"
    />
  );
}

function IconChoices({ look }: { look: ProjectLook }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const selected = projectMascot(look.folder, look.mascot).name;

  const changePicture = async () => {
    setBusy(true);
    setError(null);
    try {
      if (look.logo) {
        await clearProjectLogo(look.key);
      } else {
        await pickAndSetProjectLogo(look.path);
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="flex flex-wrap items-center gap-1">
        {PROJECT_MASCOTS.map(({ name }) => (
          <button
            key={name}
            type="button"
            title={name}
            aria-label={`Mascot ${name}`}
            aria-pressed={selected === name}
            onClick={() => saveTabGroupMascot(look.key, name)}
            className="grid size-6 place-items-center rounded-md text-content/75 hover:bg-content/10 focus-visible:outline-2 focus-visible:outline-accent aria-pressed:bg-selection aria-pressed:ring-1 aria-pressed:ring-content/50"
          >
            <ProjectMascot project={look.folder} name={name} className="size-3.5" />
          </button>
        ))}
      </div>
      <SecondaryButton disabled={busy} onClick={changePicture}>
        {look.logo ? "Remove picture" : "Use a picture…"}
      </SecondaryButton>
      {error && (
        <p role="alert" className="text-xs text-red-400">
          {error}
        </p>
      )}
    </>
  );
}

function ColorChoices({ look }: { look: ProjectLook }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) {
      queueMicrotask(() => picker.current?.querySelector("input")?.focus());
    }
  }, [open]);

  return (
    <div ref={anchor} className="max-w-full">
      <ColorSwatchRow
        className="flex flex-wrap items-center gap-1"
        colors={TAB_GROUP_COLORS}
        colorIndex={look.colorIndex}
        customColor={look.customColor}
        customPickerOpen={open}
        onPickIndex={(index) => {
          setOpen(false);
          saveTabGroupColor(look.key, index === 0 ? null : index);
        }}
        onToggleCustom={() => setOpen((shown) => !shown)}
      />
      {open && (
        <Popover
          ref={picker}
          anchor={anchor}
          align="end"
          width={260}
          role="dialog"
          aria-label="Custom color"
          className="overflow-y-auto px-2 pb-2"
          onDismiss={(reason) => {
            setOpen(false);
            if (reason === "escape") {
              anchor.current?.querySelector<HTMLButtonElement>("button[aria-expanded]")?.focus();
            }
          }}
        >
          <ColorPickerPopover
            value={look.customColor ?? normalizeHex(look.color)}
            onChange={(color) => saveTabGroupCustomColor(look.key, color)}
          />
        </Popover>
      )}
    </div>
  );
}

function GroupSelect({ path }: { path: string }) {
  const groups = loadProjectGroups();
  const assigned = projectGroupIdForPath(path, loadProjectGroupAssignments(groups));
  const [error, setError] = useState(false);

  // Popover measures while hidden, when the browser ignores its initial focus.
  const focusOptions = () => {
    queueMicrotask(() => {
      document
        .querySelector<HTMLElement>('[role="listbox"][aria-label="Group"]')
        ?.focus({ preventScroll: true });
    });
  };

  const assign = (value: string) => {
    setError(false);
    if (value === "new") {
      const current = loadProjectGroups();
      const group = createProjectGroup(current);
      if (!saveProjectGroups([...current, group])) {
        setError(true);
        return;
      }
      setProjectGroupAssignment(path, group.id);
    } else {
      setProjectGroupAssignment(path, value ? value.slice("group:".length) : null);
    }
  };

  return (
    <div className="max-w-full rounded-md focus-within:ring-1 focus-within:ring-accent">
      <Select
        label="Group"
        onOpen={focusOptions}
        value={assigned ? `group:${assigned}` : ""}
        options={[
          { value: "", label: "No group" },
          ...groups.map(({ id, name }) => ({ value: `group:${id}`, label: name })),
          { value: "new", label: "New group…" },
        ]}
        onChange={assign}
      />
      {error && (
        <p role="alert" className="text-xs text-red-400">
          Could not save the group.
        </p>
      )}
    </div>
  );
}

export function ProjectLookSettings({ look, pinned }: { look: ProjectLook; pinned: boolean }) {
  const [background, setBackground] = useState(false);
  const choose = useRef<HTMLButtonElement>(null);

  return (
    <Group title="Look">
      <Row id="project-name" label="Name">
        <ProjectNameInput look={look} />
      </Row>
      <Row id="project-icon" label="Icon">
        <IconChoices look={look} />
      </Row>
      <Row id="project-color" label="Color">
        <ColorChoices look={look} />
      </Row>
      <Row id="project-background" label="Background" description="A picture behind this project's chats.">
        <SecondaryButton ref={choose} onClick={() => setBackground(true)}>
          Choose…
        </SecondaryButton>
        {background && (
          <ProjectBackgroundDialog
            project={look.key}
            name={look.name}
            onClose={() => {
              setBackground(false);
              choose.current?.focus();
            }}
          />
        )}
      </Row>
      <Row id="project-group" label="Group">
        <GroupSelect path={look.path} />
      </Row>
      <Row
        id="project-pin"
        label="Keep at the top"
        description="Pins the project to the top of the project list."
      >
        <Toggle label="Keep at the top" on={pinned} onChange={() => toggleProjectPin(look.path)} />
      </Row>
    </Group>
  );
}
