import { useEffect, useRef, useState } from "react";
import { refreshHarnessCatalogs } from "../../../integrations/harness/core/registry";
import { isHarnessAvailable } from "../../../integrations/harness/core/availability";
import { powerTimer } from "../../power/model/powerTimers";
import { subscribeRoutingMeters, windowRouting } from "../../providers/model/routingMeters";
import { ChevronDown, ChevronUp, X } from "../../../shared/ui/icons";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { useOperatorPolicy, type OperatorPolicyChange } from "../../agent-app/hooks/useOperatorPolicy";
import {
  operatorModelRoles,
  withProjectAccess,
  withProjectRule,
  type OperatorPolicy,
} from "../../agent-app/model/operatorPolicy";
import { usePrivateProject } from "../../projects/hooks/usePrivateProject";
import { installedModelChoices, windowRealPath } from "../../orchestration/model/modelAvailability";
import {
  DEFAULT_WEIGHT,
  MODEL_ROLE_LABEL,
  MODEL_ROLES,
  defaultModelRoleTable,
  pickForRole,
  type ModelRole,
  type ModelRoleEntry,
  type ModelRoleTable,
} from "../../orchestration/model/modelRoles";
import {
  DEFAULT_ROUTING,
  parseRoutingSettings,
  rankForRole,
  stateWord,
  usageText,
  type RoutingSettings,
} from "../../orchestration/model/routingPolicy";
import {
  setContinueElsewhereAuto,
  useContinueElsewhereAuto,
} from "../../sessions/model/continueElsewhere";
import { modelsFor } from "../../sessions/model/models";
import {
  everyHarness,
  HARNESSES,
  harnessTitle,
  type HarnessId,
} from "../../sessions/model/session";
import { HarnessIcon } from "../../sessions/ui/HarnessIcon";
import { isHarnessFeatureEnabled } from "../../switches/model/featureSwitches";
import { Group, Row, Toggle } from "./settingsControls";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function ordinal(rank: number): string {
  const mod100 = rank % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${rank}th`;
  const mod10 = rank % 10;
  if (mod10 === 1) return `${rank}st`;
  if (mod10 === 2) return `${rank}nd`;
  if (mod10 === 3) return `${rank}rd`;
  return `${rank}th`;
}

function modelLabel(harness: HarnessId, modelId: string): string {
  return modelsFor(harness).find((item) => item.id === modelId)?.name ?? modelId;
}

type InstalledChoice = {
  harness: HarnessId;
  id: string;
  name: string;
};

function allInstalledChoices(): {
  installed: ReturnType<typeof installedModelChoices>;
  choices: InstalledChoice[];
} {
  const installed = installedModelChoices();
  const choices: InstalledChoice[] = [];
  for (const item of installed) {
    const names = new Map(
      modelsFor(item.harness).map((model) => [model.id, model.name]),
    );
    for (const model of item.models) {
      choices.push({
        harness: item.harness,
        id: model.id,
        name: names.get(model.id) ?? model.id,
      });
    }
  }
  return { installed, choices };
}

const numberClass = "w-14 rounded-md border border-content/10 bg-content/5 px-2 py-1 text-right text-[12px] tabular-nums text-content outline-none focus:border-content/25";
const selectClass = "h-7 max-w-xs rounded-md border border-content/10 bg-content/5 px-2 text-[12px] text-content/75 outline-none hover:border-content/20 focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-default disabled:opacity-40";

function UsageNumber({
  label, value, change, disabled, hours,
}: {
  label: string;
  value: number;
  change: (value: number) => void;
  disabled?: boolean;
  hours?: boolean;
}) {
  const [draft, setDraft] = useState<string>();
  return (
    <input
      aria-label={label} type="number" min={hours ? 1 : 0} max={hours ? 336 : 100}
      step={hours ? "any" : 1} className={numberClass} disabled={disabled}
      value={draft ?? value}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={(event) => {
        const next = event.currentTarget.valueAsNumber;
        setDraft(undefined);
        if (draft && Number.isFinite(next) && next !== value) change(next);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}
    />
  );
}

function Usage({
  routing, change,
}: {
  routing: ReturnType<typeof windowRouting>;
  /** Gets the settings as saved now, so another window's edit is kept. */
  change: (edit: (settings: RoutingSettings) => RoutingSettings) => void;
}) {
  const { settings, stateOf } = routing;
  const { burn, reserve } = settings;
  const setBurn = (patch: Partial<RoutingSettings["burn"]>) =>
    change((saved) => ({ ...saved, burn: { ...saved.burn, ...patch } }));
  const setKeep = (harness: HarnessId, keep?: number) =>
    change((saved) => {
      const next = { ...saved.reserve };
      if (keep === undefined) delete next[harness];
      else next[harness] = { keep };
      return { ...saved, reserve: next };
    });
  // An agent that is off is not listed, but keeps its reserve for later.
  const agents = HARNESSES.filter(isHarnessFeatureEnabled);
  const addable = agents.filter((h) => !reserve[h]);
  const live = agents.filter((h) => isHarnessAvailable(h) && !stateOf(h).unknown);
  const burnLabel = "Use up a plan before it resets";
  const paceLabel = "Balance by pace";

  return (
    <Group
      id="usage-routing"
      title="Making the most of your plans"
      description="How much is left on each plan can change which model goes first."
    >
      <Row
        label={burnLabel}
        description="Work goes to that plan first, so what is left is not wasted."
      >
        <Toggle label={burnLabel} on={burn.enabled} onChange={(enabled) => setBurn({ enabled })} />
        {burn.enabled ? (
          <div className="flex w-full flex-wrap items-center justify-end gap-x-2 gap-y-1 text-[12px] text-content/60">
            <label>within <UsageNumber
              label="Hours before reset" hours value={burn.hours}
              change={(hours) => setBurn({ hours })}
            /> hours</label>
            <label>with at least <UsageNumber
              label="Minimum percent left" value={burn.minLeft}
              change={(minLeft) => setBurn({ minLeft })}
            />% left</label>
          </div>
        ) : null}
      </Row>
      <Row
        label={paceLabel}
        description="Plans with more left than expected get more of the work."
      >
        <Toggle label={paceLabel} on={settings.pace} onChange={(pace) => change((saved) => ({ ...saved, pace }))} />
      </Row>
      <Row
        label="Keep some in reserve"
        description="Clupiler stops picking an agent once only this much is left."
      >
        <select
          aria-label="Add to reserve" className={selectClass} value="" disabled={!addable.length}
          onChange={(event) => setKeep(event.target.value as HarnessId, 50)}
        >
          <option value="" disabled>Add…</option>
          {addable.map((h) => <option key={h} value={h}>{harnessTitle(h)}</option>)}
        </select>
        {agents.map((h) => reserve[h] && (
          <div key={h} className="flex w-full items-center justify-end gap-2 text-[12px] text-content">
            <HarnessIcon harness={h} className="size-3.5 shrink-0 text-content/65" />
            {harnessTitle(h)}
            <label><UsageNumber
              label={`Keep ${harnessTitle(h)} in reserve`} value={reserve[h]!.keep}
              change={(keep) => setKeep(h, keep)}
            />%</label>
            <button
              type="button" aria-label={`Remove ${harnessTitle(h)} from reserve`}
              onClick={() => setKeep(h)}
              className="grid size-7 place-items-center rounded-md text-content/45 hover:bg-red-400/10 hover:text-red-400 focus-visible:outline-2 focus-visible:outline-accent"
            >
              <X className="size-3.5" strokeWidth={1.75} />
            </button>
          </div>
        ))}
        {reserve.cursor && (
          <p className="w-full text-right text-[12px] text-content/45">Grok access depends on Cursor usage</p>
        )}
      </Row>
      {live.length > 0 && (
        <ul aria-label="Current usage" className="space-y-1.5 px-4 py-3.5 text-[12px] text-content/65">
          {live.map((h) => {
            const state = stateOf(h);
            return (
              <li key={h} className="flex flex-wrap items-center justify-between gap-x-3">
                <span>{[harnessTitle(h), state.plan, usageText(state, routing.now)].filter(Boolean).join(" · ")}</span>
                <span className="font-medium text-content">{stateWord(state)}</span>
              </li>
            );
          })}
        </ul>
      )}
    </Group>
  );
}

/**
 * The policy as it looks with the edits still being saved, so typing a weight
 * shows at once. Saves take turns with every other card on the same file.
 */
function usePolicyEdits() {
  const { policy: saved, error, update } = useOperatorPolicy();
  const [draft, setDraft] = useState<OperatorPolicy | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const pending = useRef(0);
  const current = draft ?? saved;

  /** `save` is for a change that has to look something up first. */
  const apply = (
    change: (policy: OperatorPolicy) => OperatorPolicy,
    save: OperatorPolicyChange = change,
  ) => {
    if (!current) return;
    setActionError(null);
    setDraft((shown) => change(shown ?? current));
    pending.current += 1;
    void update(save)
      .catch((failure: unknown) => {
        setActionError(`Could not save: ${errorText(failure)}`);
      })
      .finally(() => {
        pending.current -= 1;
        if (pending.current === 0) setDraft(null);
      });
  };

  return { current, apply, error: actionError ?? error };
}

/** What the role lists need to know about this Mac: its models and plan usage. */
function useRoleModels(current: OperatorPolicy | null, project?: string) {
  // Installed harnesses whose model list was never read have nothing to add.
  const [, setCatalogsRead] = useState(0);
  useEffect(() => {
    let live = true;
    const unread = everyHarness().filter(
      (harness) => isHarnessAvailable(harness) && modelsFor(harness).length === 0,
    );
    if (unread.length === 0) return;
    void refreshHarnessCatalogs(unread)
      .catch(() => undefined)
      .then(() => {
        if (live) setCatalogsRead((count) => count + 1);
      });
    return () => {
      live = false;
    };
  }, []);
  const [, refreshUsage] = useState(0);
  useEffect(() => {
    const refresh = () => refreshUsage((count) => count + 1);
    const unsubscribe = subscribeRoutingMeters(refresh);
    const stop = powerTimer(refresh, 60_000, "clock");
    return () => { unsubscribe(); stop(); };
  }, []);

  const isPrivate = usePrivateProject(current, project ?? null);
  const { installed, choices } = allInstalledChoices();
  const routing = windowRouting(project ?? "", Date.now(), current?.routing ?? DEFAULT_ROUTING);
  return {
    choices,
    defaults: defaultModelRoleTable(installed),
    routing,
    availability: {
      installed, routing,
      // Until it is known, only what a private project may run.
      client: !!project && isPrivate !== false,
      quotaUntil: routing.quotaUntil,
    },
  };
}

type RoleModels = ReturnType<typeof useRoleModels>;

function Failure({ text }: { text: string | null }) {
  return text ? (
    <p role="alert" className="pb-3 text-[12px] text-red-400">{text}</p>
  ) : null;
}

/** Settings → Models and roles: which model does which job, in every project. */
export function ModelRolesSettings({ onOpenProjects }: { onOpenProjects?: () => void }) {
  const { current, apply, error } = usePolicyEdits();
  const models = useRoleModels(current);
  const elsewhere = useContinueElsewhereAuto();

  return (
    <>
      <p className="max-w-xl pb-5 text-[13px] leading-relaxed text-content/60">
        A higher weight gives a model more of the work. The number beside it is
        who goes next, after the usage each plan has left. These lists apply to
        every project.
        {onOpenProjects ? (
          <>
            {" "}
            <button
              type="button"
              onClick={onOpenProjects}
              className="rounded text-content underline decoration-content/30 underline-offset-2 hover:decoration-content focus-visible:outline-2 focus-visible:outline-accent"
            >
              Pick a project
            </button>{" "}
            to give it its own.
          </>
        ) : null}
      </p>
      <Failure text={error} />
      {current ? (
        <>
          <div id="setting-role-models" data-setting-id="role-models">
            {MODEL_ROLES.map((role) => {
              const stored = current.models?.[role];
              return (
                <Group
                  key={role}
                  title={
                    <span className="flex items-center gap-2">
                      {MODEL_ROLE_LABEL[role]}
                      {stored ? null : (
                        <span className="rounded-full bg-content/10 px-1.5 py-0.5 text-[10px] font-medium text-content/50">
                          Default
                        </span>
                      )}
                    </span>
                  }
                >
                  <RoleList
                    role={role}
                    entries={stored ?? models.defaults[role] ?? []}
                    isDefault={!stored}
                    models={models}
                    onChange={(entries) =>
                      apply((policy) => ({
                        ...policy,
                        models: { ...policy.models, [role]: entries },
                      }))
                    }
                  />
                </Group>
              );
            })}
          </div>
          <div className="pt-8">
            <Usage
              routing={models.routing}
              change={(edit) =>
                apply((policy) => ({
                  ...policy,
                  routing: parseRoutingSettings(edit(policy.routing ?? DEFAULT_ROUTING)),
                }))
              }
            />
          </div>
        </>
      ) : error ? null : (
        <p className="text-[12px] text-content/45">Loading…</p>
      )}
      <div className="pt-8">
        <Group title="When you hit a limit">
          <Row
            id="continue-elsewhere"
            label="Switch agent at a limit"
            description="When a chat runs out of usage and no other account can take over, it carries on in a new chat with another agent. Private projects only switch between Claude Code and Codex."
          >
            <Toggle
              label="Switch agent at a limit"
              on={elsewhere}
              onChange={setContinueElsewhereAuto}
            />
          </Row>
        </Group>
      </div>
    </>
  );
}

/** One project's own role lists. A role it leaves alone follows the lists above. */
export function ProjectModelRoles({ project }: { project: string }) {
  const { current, apply, error } = usePolicyEdits();
  const models = useRoleModels(current, project);
  const roles = current ? operatorModelRoles(current, project) : null;

  const setRole = (role: ModelRole, entries: ModelRoleEntry[] | undefined) => {
    const change = (policy: OperatorPolicy) => {
      const next: ModelRoleTable = { ...operatorModelRoles(policy, project).project };
      if (entries) {
        next[role] = entries;
      } else {
        delete next[role];
      }
      return { models: Object.keys(next).length > 0 ? next : undefined };
    };
    apply(
      (policy) => withProjectRule(policy, project, change(policy)),
      (policy) => withProjectAccess(policy, project, change(policy), windowRealPath),
    );
  };

  return (
    <Group
      id="project-roles"
      title="Models for this project"
      description="Which model does which job here. Leave a job alone to use your usual list."
    >
      {error ? <div className="px-4 pt-3"><Failure text={error} /></div> : null}
      {roles ? MODEL_ROLES.map((role) => {
        const own = roles.project?.[role];
        const usual = roles.global?.[role] ?? models.defaults[role] ?? [];
        const label = MODEL_ROLE_LABEL[role];
        return own ? (
          <div key={role} role="group" aria-label={label}>
            <div className="flex items-center justify-between gap-4 px-4 pt-3.5">
              <span className="text-[13px] font-medium text-content">{label}</span>
              <SecondaryButton
                aria-label={`Use the usual list for ${label}`}
                onClick={() => setRole(role, undefined)}
              >
                Use the usual list
              </SecondaryButton>
            </div>
            <RoleList
              role={role}
              entries={own}
              models={models}
              onChange={(entries) => setRole(role, entries)}
            />
          </div>
        ) : (
          <Row
            key={role}
            label={label}
            description={
              usual.length > 0
                ? `Usual list: ${usual.map((entry) => modelLabel(entry.harness, entry.model)).join(", ")}`
                : "Usual list: empty"
            }
          >
            <SecondaryButton
              aria-label={`Change ${label} for this project`}
              onClick={() => setRole(role, usual.map((entry) => ({ ...entry })))}
            >
              Change
            </SecondaryButton>
          </Row>
        );
      }) : error ? null : (
        <p className="px-4 py-3.5 text-[12px] text-content/45">Loading…</p>
      )}
    </Group>
  );
}

/** One role's models in order, with their weights and a way to add another. */
function RoleList({
  role,
  entries,
  isDefault = false,
  models,
  onChange,
}: {
  role: ModelRole;
  entries: ModelRoleEntry[];
  isDefault?: boolean;
  models: RoleModels;
  onChange: (entries: ModelRoleEntry[]) => void;
}) {
  const { choices, routing, availability } = models;
  const roleLabel = MODEL_ROLE_LABEL[role];
  const ranked = rankForRole(entries, routing.stateOf);
  const { pick, why } = pickForRole(entries, availability);
  const existingKeys = new Set(
    entries.map((entry) => `${entry.harness}\u0000${entry.model}`),
  );
  const addableChoices = choices.filter(
    (choice) =>
      !existingKeys.has(`${choice.harness}\u0000${choice.id}`),
  );

  const updateWeight = (index: number, value: string) => {
    const parsed = Number(value);
    const weight = Number.isFinite(parsed)
      ? Math.min(100, Math.max(0, Math.round(parsed)))
      : 0;
    const next = entries.map((item, i) =>
      i === index ? { ...item, weight } : { ...item },
    );
    onChange(next);
  };

  const moveEntry = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= entries.length) return;
    const next = entries.map((item) => ({ ...item }));
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    onChange(next);
  };

  const removeEntry = (index: number) => {
    const next = entries
      .filter((_, i) => i !== index)
      .map((item) => ({ ...item }));
    onChange(next);
  };

  const addEntry = (encoded: string) => {
    if (!encoded) return;
    const sep = encoded.indexOf("\u0000");
    if (sep === -1) return;
    const harness = encoded.slice(0, sep) as HarnessId;
    const model = encoded.slice(sep + 1);
    const next = [
      ...entries.map((item) => ({ ...item })),
      { harness, model, weight: DEFAULT_WEIGHT },
    ];
    onChange(next);
  };

  return (
    <div className="p-2">
      {entries.length === 0 ? (
        <p className="px-2.5 py-2 text-[12px] text-content/45">
          No models configured for this role.
        </p>
      ) : (
        <ul
          aria-label={`${roleLabel} models`}
          className={`space-y-1 ${isDefault ? "opacity-65" : ""}`}
        >
          {entries.map((entry, index) => {
            const rank = ranked.indexOf(entry) + 1;
            const name = modelLabel(entry.harness, entry.model);
            return (
              <li
                key={`${entry.harness}\u0000${entry.model}`}
                className="flex items-center gap-3 rounded-lg px-2.5 py-1.5 transition-colors hover:bg-content/[0.03]"
              >
                <span
                  className={`w-8 shrink-0 rounded-full py-0.5 text-center text-[10px] font-medium tabular-nums ${
                    rank === 1
                      ? "bg-content/10 text-content/80"
                      : "bg-content/5 text-content/45"
                  }`}
                >
                  {rank ? ordinal(rank) : "Held"}
                </span>
                <HarnessIcon
                  harness={entry.harness}
                  className="size-3.5 shrink-0 text-content/65"
                />
                <div className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium text-content">
                    {name}
                  </span>
                  <span className="block truncate text-[11px] text-content/45">
                    {harnessTitle(entry.harness)}
                  </span>
                  {pick === entry && why && (
                    <span className="block text-[11px] text-content/65">{why}</span>
                  )}
                </div>
                <label className="flex shrink-0 items-center gap-1.5">
                  <span className="text-[11px] text-content/40">
                    Weight
                  </span>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    value={entry.weight}
                    aria-label={`Weight for ${name} as ${roleLabel}`}
                    onChange={(event) =>
                      updateWeight(index, event.target.value)
                    }
                    className={numberClass}
                  />
                </label>
                <div className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    aria-label="Move up"
                    disabled={index === 0}
                    onClick={() => moveEntry(index, -1)}
                    className="grid size-7 place-items-center rounded-md text-content/50 hover:bg-content/10 hover:text-content focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-default disabled:opacity-30 disabled:hover:bg-transparent"
                  >
                    <ChevronUp
                      className="size-3.5"
                      strokeWidth={1.75}
                    />
                  </button>
                  <button
                    type="button"
                    aria-label="Move down"
                    disabled={index === entries.length - 1}
                    onClick={() => moveEntry(index, 1)}
                    className="grid size-7 place-items-center rounded-md text-content/50 hover:bg-content/10 hover:text-content focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-default disabled:opacity-30 disabled:hover:bg-transparent"
                  >
                    <ChevronDown
                      className="size-3.5"
                      strokeWidth={1.75}
                    />
                  </button>
                  <button
                    type="button"
                    aria-label="Remove"
                    onClick={() => removeEntry(index)}
                    className="grid size-7 place-items-center rounded-md text-content/45 hover:bg-red-400/10 hover:text-red-400 focus-visible:outline-2 focus-visible:outline-accent"
                  >
                    <X className="size-3.5" strokeWidth={1.75} />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <div className="px-2.5 pb-1 pt-2">
        <select
          aria-label={`Add a model to ${roleLabel}`}
          value=""
          disabled={addableChoices.length === 0}
          onChange={(event) => addEntry(event.target.value)}
          className={selectClass}
        >
          <option value="">
            {choices.length === 0
              ? "No installed models"
              : addableChoices.length === 0
                ? "All installed models added"
                : "Add model…"}
          </option>
          {addableChoices.map((choice) => (
            <option
              key={`${choice.harness}\u0000${choice.id}`}
              value={`${choice.harness}\u0000${choice.id}`}
            >
              {harnessTitle(choice.harness)} · {choice.name}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}
