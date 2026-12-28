/**
 * Who may see whom through the Operator CLI (`monocode app`).
 *
 * Shared by the app's dispatcher and the background engine, so it imports
 * nothing from React, Tauri or the DOM. The policy is a JSON file kept by
 * Rust (`operator_policy.rs`); both sides read the same file.
 *
 * Rules:
 * - Sessions in the same project always reach each other.
 * - A client project is walled off: its sessions reach only their own
 *   project, and no other project's session reaches into it.
 * - A project with Operator switched off is walled off the same way. A desktop
 *   session can still report its own model runs without project access.
 * - Personal projects reach each other.
 */
import {
  parseModelRoleTable,
  type ModelRoleTable,
} from "../../orchestration/model/modelRoles";
import { parseRoutingSettings, type RoutingSettings } from "../../orchestration/model/routingPolicy";
import {
  isEqualOrInside,
  pathKey,
  projectName,
} from "../../../shared/lib/paths";

export const OPERATOR_POLICY_VERSION = 1;

export type OperatorProjectRule = {
  /** Overrides the client-folder default when set. */
  client?: boolean;
  /** false switches Operator off for this project. Default on. */
  operator?: boolean;
  /** Shell command that decides a worker task is done, run in its checkout. */
  verifyCommand?: string;
  /** Slot 8b: per-role lists for this project; a role set here replaces the global one. */
  models?: ModelRoleTable;
};

export type OperatorPolicy = {
  version: typeof OPERATOR_POLICY_VERSION;
  /** Projects inside these folders are client projects unless a rule says otherwise. */
  clientFolders: string[];
  /** Keyed by `pathKey(projectPath)`. */
  projects: Record<string, OperatorProjectRule>;
  /** Slot 8b: Settings → Models and roles, the global lists. */
  models?: ModelRoleTable;
  routing?: RoutingSettings;
};

export type OperatorProject = {
  path: string;
  name: string;
  client: boolean;
  operator: boolean;
  verifyCommand?: string;
};

export type OperatorDenialCode =
  "source-client" | "target-client" | "source-off" | "target-off";

export type OperatorDenial = {
  code: OperatorDenialCode;
  /** Shown to the agent as the error text. Names the project, never its path. */
  message: string;
};

export const EMPTY_OPERATOR_POLICY: OperatorPolicy = {
  version: OPERATOR_POLICY_VERSION,
  clientFolders: [],
  projects: {},
};

/**
 * Checks a stored policy. Missing fields fall back to the empty policy; a
 * wrong type or an unknown version throws with a reason (never silently
 * empties a policy that walls client projects off).
 */
export function parseOperatorPolicy(raw: unknown): OperatorPolicy {
  const malformed = (what: string): never => {
    throw new Error(`Operator policy is malformed: ${what}`);
  };
  if (raw == null) {
    return {
      version: OPERATOR_POLICY_VERSION,
      clientFolders: [],
      projects: {},
    };
  }
  if (!isObject(raw)) {
    return malformed("expected an object");
  }
  if (raw.version !== undefined && raw.version !== OPERATOR_POLICY_VERSION) {
    return malformed("version must be 1");
  }
  const clientFolders =
    raw.clientFolders === undefined ? [] : raw.clientFolders;
  if (
    !Array.isArray(clientFolders) ||
    clientFolders.some((path) => typeof path !== "string")
  ) {
    return malformed("clientFolders must be an array of strings");
  }
  const projects = raw.projects === undefined ? {} : raw.projects;
  if (!isObject(projects)) {
    return malformed("projects must be an object of objects");
  }
  const rules = Object.entries(projects).map(([path, value]) => {
    if (!isObject(value)) {
      return malformed(`projects[${path}] must be an object`);
    }
    const rule: OperatorProjectRule = {};
    for (const field of ["client", "operator"] as const) {
      if (value[field] !== undefined) {
        if (typeof value[field] !== "boolean") {
          return malformed(`projects[${path}].${field} must be a boolean`);
        }
        rule[field] = value[field];
      }
    }
    if (value.verifyCommand !== undefined) {
      if (typeof value.verifyCommand !== "string") {
        return malformed(`projects[${path}].verifyCommand must be a string`);
      }
      const command = value.verifyCommand.trim();
      if (command.length > 2000) {
        return malformed(
          `projects[${path}].verifyCommand exceeds 2000 characters`,
        );
      }
      if (command) {
        rule.verifyCommand = command;
      }
    }
    // Lenient: a bad row is dropped, never the whole policy.
    if (value.models !== undefined) {
      const models = parseModelRoleTable(value.models);
      if (Object.keys(models).length) {
        rule.models = models;
      }
    }
    return [pathKey(path), rule];
  });
  const models =
    raw.models === undefined ? undefined : parseModelRoleTable(raw.models);
  return {
    version: OPERATOR_POLICY_VERSION,
    clientFolders: [...clientFolders],
    projects: Object.fromEntries(rules),
    ...(models && Object.keys(models).length ? { models } : {}),
    ...(raw.routing !== undefined ? { routing: parseRoutingSettings(raw.routing) } : {}),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The rule for a path. An exact key wins; otherwise a key that differs only
 * in letter case applies, because macOS and Windows folders ignore case and
 * an agent could otherwise dodge a rule by retyping the path.
 */
function ruleFor(policy: OperatorPolicy, path: string): OperatorProjectRule {
  const key = pathKey(path);
  const exact = policy.projects[key];
  if (exact) {
    return exact;
  }
  const folded = key.toLowerCase();
  for (const [other, rule] of Object.entries(policy.projects)) {
    if (other.toLowerCase() === folded) {
      return rule;
    }
  }
  return {};
}

/** Every key a rule for this path is kept under, whatever its letter case. */
function spellings(policy: OperatorPolicy, path: string): string[] {
  const folded = pathKey(path).toLowerCase();
  return Object.keys(policy.projects).filter(
    (key) => key.toLowerCase() === folded,
  );
}

/** Rust's `policy_key`: Windows device prefixes (`//?/`, `//?/UNC/`) are dropped. */
function verifyKey(path: string): string {
  const windows =
    /^[A-Za-z]:[\\/]/.test(path) ||
    path.startsWith("\\\\") ||
    path.startsWith("//");
  let key = windows ? path.replace(/\\/g, "/") : path;
  if (/^\/\/\?\/unc\//i.test(key)) {
    key = `//${key.slice(8)}`;
  } else if (/^\/\/\?\/[A-Za-z]:\//.test(key)) {
    key = key.slice(4);
  }
  key = key.replace(/\/+$/, "") || "/";
  return windows || /^[A-Za-z]:$/.test(key) ? key.toLowerCase() : key;
}

/**
 * The verify command Rust runs for a project: the rule at the path itself wins,
 * even without a command, and a rule at its real location applies only when
 * there is none. Keys are tried in Rust's sorted order.
 */
export async function operatorVerifyCommand(
  policy: OperatorPolicy,
  project: string,
  canonical: (path: string) => string | Promise<string>,
): Promise<string | undefined> {
  const keys = Object.keys(policy.projects).sort();
  const key = verifyKey(project);
  const own =
    keys.find((path) => verifyKey(path) === key) ??
    keys.find((path) => verifyKey(path).toLowerCase() === key.toLowerCase());
  if (own !== undefined) {
    return policy.projects[own].verifyCommand;
  }
  const real = async (path: string) => {
    try {
      return verifyKey(await canonical(path)).toLowerCase();
    } catch {
      return verifyKey(path).toLowerCase();
    }
  };
  const target = await real(project);
  for (const path of keys) {
    if ((await real(path)) === target) {
      return policy.projects[path].verifyCommand;
    }
  }
  return undefined;
}

/** The effective settings for one project path. */
export function operatorProject(
  policy: OperatorPolicy,
  path: string,
): OperatorProject {
  const rule = ruleFor(policy, path);
  return {
    path,
    name: projectName(path),
    client:
      rule.client ??
      policy.clientFolders.some((folder) =>
        isEqualOrInside(path.toLowerCase(), folder.toLowerCase()),
      ),
    operator: rule.operator ?? true,
    ...(rule.verifyCommand ? { verifyCommand: rule.verifyCommand } : {}),
  };
}

/** Slot 8b: the global and this project's role lists, as stored. */
export function operatorModelRoles(
  policy: OperatorPolicy,
  path: string,
): { global?: ModelRoleTable; project?: ModelRoleTable } {
  return { global: policy.models, project: ruleFor(policy, path).models };
}

/**
 * null when a session in `sourcePath` may reach a session in `targetPath`.
 * `fromClient` lets a client project send out; only bug reports use it.
 */
export function operatorReach(
  policy: OperatorPolicy,
  sourcePath: string,
  targetPath: string,
  fromClient = false,
): OperatorDenial | null {
  if (pathKey(sourcePath) === pathKey(targetPath)) {
    return null;
  }
  const source = operatorProject(policy, sourcePath);
  const target = operatorProject(policy, targetPath);
  if (!source.operator) {
    return {
      code: "source-off",
      message: `Operator is off in ${source.name}.`,
    };
  }
  if (source.client && !fromClient) {
    return {
      code: "source-client",
      message: `${source.name} is a client project, so this session can only reach sessions in ${source.name}.`,
    };
  }
  if (!target.operator) {
    return {
      code: "target-off",
      message: `Operator is off in ${target.name}.`,
    };
  }
  if (target.client) {
    return {
      code: "target-client",
      message: `That session is in a client project (${target.name}), which other projects cannot reach.`,
    };
  }
  return null;
}

/** The projects (from `known`) a session in `sourcePath` may reach, own first. */
export function reachableProjects(
  policy: OperatorPolicy,
  sourcePath: string,
  known: readonly string[],
): OperatorProject[] {
  const seen = new Set<string>();
  const projects: OperatorProject[] = [];
  for (const path of [sourcePath, ...known]) {
    const key = pathKey(path);
    if (!seen.has(key) && !operatorReach(policy, sourcePath, path)) {
      seen.add(key);
      projects.push(operatorProject(policy, path));
    }
  }
  return projects;
}

/**
 * The policy with each client folder and project key also listed at its real
 * location (symlinks resolved), so `/tmp/x` and `/private/tmp/x` get the same
 * rule. Original entries are kept and win over a resolved twin. A link marked
 * "not private" says nothing about the folder behind it: that one opens only
 * through a rule of its own.
 */
export async function withCanonicalPaths(
  policy: OperatorPolicy,
  canonical: (path: string) => Promise<string>,
): Promise<OperatorPolicy> {
  if (CANONICAL.has(policy)) {
    return policy;
  }
  const resolve = (path: string) => canonical(path).catch(() => path);
  const keys = Object.keys(policy.projects);
  const [folders, resolvedKeys] = await Promise.all([
    Promise.all(policy.clientFolders.map(resolve)),
    Promise.all(keys.map(resolve)),
  ]);
  return expandedPolicy(policy, keys, folders, resolvedKeys);
}

/** Synchronous counterpart for host decisions made during turn settlement. */
export function withCanonicalPathsSync(
  policy: OperatorPolicy,
  canonical: (path: string) => string,
): OperatorPolicy {
  const keys = Object.keys(policy.projects);
  return expandedPolicy(
    policy,
    keys,
    policy.clientFolders.map((path) => canonical(path)),
    keys.map((path) => canonical(path)),
  );
}

function expandedPolicy(
  policy: OperatorPolicy,
  keys: string[],
  folders: string[],
  resolvedKeys: string[],
): OperatorPolicy {
  const clientFolders = [...policy.clientFolders];
  for (const folder of folders) {
    if (!clientFolders.some((known) => pathKey(known) === pathKey(folder))) {
      clientFolders.push(folder);
    }
  }
  const projects = { ...policy.projects };
  // A key that differs only in letter case is the folder's own rule.
  const links = resolvedKeys.map(pathKey).flatMap((key, index) => {
    if (key.toLowerCase() !== keys[index].toLowerCase()) return [{ key, from: keys[index] }];
    projects[key] ??= policy.projects[keys[index]];
    return [];
  });
  // Only what the folder's own rule says about privacy outranks a link.
  const said = new Set(Object.keys(projects).filter((key) => projects[key].client !== undefined));
  for (const { key, from } of links) {
    if (said.has(key)) continue;
    const { client, ...rule } = policy.projects[from];
    // With several links, one marked private is enough.
    projects[key] ??= rule;
    if (client) projects[key] = { ...projects[key], client };
  }
  const result = { ...policy, clientFolders, projects };
  CANONICAL.add(result);
  return result;
}

/** Policies already expanded by `withCanonicalPaths`. */
const CANONICAL = new WeakSet<OperatorPolicy>();

/** Either the project or its linked checkout can be in a client folder. */
export function operatorWorkspaceClient(
  policy: OperatorPolicy,
  cwd: string,
  checkout?: string,
): boolean {
  return operatorProject(policy, cwd).client ||
    (!!checkout && checkout !== cwd && operatorProject(policy, checkout).client);
}

/**
 * Is this a client project, by the path as written or at its real location?
 * Walls resolve real paths, so `/tmp/x` and `/private/tmp/x` get one answer.
 * An unresolved project alone falls back to the path as written. When
 * checking a linked checkout, require resolution of both paths.
 */
export async function operatorProjectClient(
  policy: OperatorPolicy,
  path: string,
  canonical: (path: string) => Promise<string>,
  checkout?: string,
): Promise<boolean> {
  if (operatorWorkspaceClient(policy, path, checkout)) {
    return true;
  }
  try {
    const [expanded, real, worktree] = await Promise.all([
      withCanonicalPaths(policy, canonical),
      canonical(path),
      checkout && checkout !== path ? canonical(checkout) : undefined,
    ]);
    return operatorWorkspaceClient(expanded, real, worktree);
  } catch {
    // An unresolved linked checkout must not unlock outside providers.
    return !!checkout && checkout !== path;
  }
}

/** `operatorProjectClient` for the engine, where the real path is a sync lookup. */
export function operatorProjectClientSync(
  policy: OperatorPolicy,
  path: string,
  canonical: (path: string) => string,
): boolean {
  if (operatorProject(policy, path).client) {
    return true;
  }
  try {
    return operatorProject(withCanonicalPathsSync(policy, canonical), canonical(path)).client;
  } catch {
    return false;
  }
}

/**
 * A copy of the policy with one project's rule changed; `undefined` clears a
 * field. It changes the rule `ruleFor` reads: one kept only under another
 * letter case is changed where it is.
 */
export function withProjectRule(
  policy: OperatorPolicy,
  path: string,
  change: Partial<OperatorProjectRule>,
): OperatorPolicy {
  const given = pathKey(path);
  const key = policy.projects[given]
    ? given
    : (spellings(policy, path)[0] ?? given);
  const rule = Object.fromEntries(
    Object.entries({ ...policy.projects[key], ...change }).filter(
      ([, value]) => value !== undefined,
    ),
  );
  const projects = { ...policy.projects };
  if (Object.keys(rule).length) {
    projects[key] = rule;
  } else {
    delete projects[key];
  }
  return { ...policy, projects };
}

type Canonical = (path: string) => Promise<string>;

/** The keys whose rules reach this project through its real location, in stored order. */
async function linkedRuleKeys(
  policy: OperatorPolicy,
  path: string,
  canonical: Canonical,
): Promise<string[]> {
  // A real location carries the disk's own letter case, so two that differ
  // only there are two folders.
  const real = (at: string) => canonical(at).catch(() => at).then(pathKey);
  const keys = Object.keys(policy.projects);
  const [target, ...targets] = await Promise.all([path, ...keys].map(real));
  const linked = keys.filter((_, index) => targets[index] === target);
  // The walls take the real folder's own rule before another link's.
  const own = linked.filter((key) => key.toLowerCase() === target.toLowerCase());
  return [...own, ...linked.filter((key) => !own.includes(key))];
}

/**
 * Whether chats in this project may run other chats. The walls ask twice, for
 * the path as written and for its real location, and either can say no.
 */
export async function operatorProjectOn(
  policy: OperatorPolicy,
  path: string,
  canonical: Canonical,
): Promise<boolean> {
  if (!operatorProject(policy, path).operator) return false;
  try {
    const [expanded, real] = await Promise.all([
      withCanonicalPaths(policy, canonical),
      canonical(path),
    ]);
    return operatorProject(expanded, real).operator;
  } catch {
    return true;
  }
}

/** What a person can change about one project. */
export type ProjectAccessChange =
  | { private: boolean }
  | { operator: boolean }
  | { verifyCommand: string }
  | { models: ModelRoleTable | undefined };

/** What the walls and the checks make of a project, whichever rule decides. */
type ProjectAccess = Required<Pick<OperatorProjectRule, "client" | "operator">> &
  Pick<OperatorProjectRule, "verifyCommand" | "models">;

const sameAccess = (a: object, b: object) => JSON.stringify(a) === JSON.stringify(b);

/** The policy with one rule replaced where it stands, or dropped when empty. */
function withRuleAt(
  policy: OperatorPolicy,
  key: string,
  rule: OperatorProjectRule,
): OperatorPolicy {
  const projects = { ...policy.projects };
  const kept = Object.entries(rule).filter(([, value]) => value !== undefined);
  if (kept.length) {
    projects[key] = Object.fromEntries(kept);
  } else {
    delete projects[key];
  }
  return { ...policy, projects };
}

/**
 * A copy of the policy with one thing changed for a project, and nothing else.
 *
 * One folder can have several rules (its own, one on a link to it, one under
 * another letter case), and adding or dropping one can bring another into
 * force. So this works out what the project should end up with, starts from
 * the shortest rule, and spells out only what would otherwise come out
 * different. A project therefore goes on following its folder where it can,
 * and neither it nor another path to the same folder stops being private by
 * accident.
 *
 * Rejects when a rule on the linked folder would keep it private anyway.
 */
export async function withProjectAccess(
  policy: OperatorPolicy,
  path: string,
  change: ProjectAccessChange,
  realPath: Canonical,
): Promise<OperatorPolicy> {
  // The same few paths are looked up for every rule that is tried.
  const found = new Map<string, Promise<string>>();
  const canonical: Canonical = (at) => {
    const known = found.get(at) ?? realPath(at);
    found.set(at, known);
    return known;
  };
  const access = async (at: OperatorPolicy): Promise<ProjectAccess> => {
    const [client, operator, verifyCommand] = await Promise.all([
      operatorProjectClient(at, path, canonical),
      operatorProjectOn(at, path, canonical),
      operatorVerifyCommand(at, path, canonical),
    ]);
    return { client, operator, verifyCommand, models: ruleFor(at, path).models };
  };
  const isPrivate = (at: OperatorPolicy, project: string) =>
    operatorProjectClient(at, project, canonical);

  const real = await canonical(path).catch(() => path);
  const opening = "private" in change && !change.private;
  if ("private" in change && pathKey(real) !== pathKey(path)) {
    // A link and the folder behind it are one folder, so that one's own page
    // has to say the same. Two cases need it: the folder is private only
    // because of where it is, or it was opened up by a rule of its own.
    const said = ruleFor(policy, real).client;
    const { clientFolders } = await withCanonicalPaths(policy, canonical);
    const inside = operatorProject({ ...policy, clientFolders }, real).client;
    if (opening ? said === undefined && inside : said === false) {
      policy = await withProjectAccess(policy, real, change, canonical);
    }
  }

  // Other paths to this folder that are private now, and have to stay so.
  const linked = await linkedRuleKeys(policy, path, canonical);
  const besides: string[] = [];
  if (!opening) {
    for (const other of new Set([pathKey(real), ...linked])) {
      if (other !== pathKey(path) && (await isPrivate(policy, other))) besides.push(other);
    }
  }

  // Even an empty rule says "no command" to the folder's other paths. Without
  // it they would take up the command of the next rule in line.
  const holdsBack = (at: string) =>
    !!policy.projects[at] &&
    linked.some((other) => other !== at && policy.projects[other].verifyCommand);
  const says = (rule: OperatorProjectRule) =>
    Object.values(rule).some((value) => value !== undefined);

  const wanted = await access(policy);
  // The rule `ruleFor` reads: one kept only under another letter case is
  // changed where it is.
  const given = pathKey(path);
  const key = policy.projects[given] ? given : (spellings(policy, path)[0] ?? given);
  const own: OperatorProjectRule = { ...policy.projects[key] };
  if ("private" in change) {
    wanted.client = change.private;
    delete own.client;
  } else if ("operator" in change) {
    wanted.operator = change.operator;
    delete own.operator;
  } else if ("verifyCommand" in change) {
    wanted.verifyCommand = change.verifyCommand || undefined;
    delete own.verifyCommand;
  } else {
    wanted.models = change.models;
    own.models = change.models;
  }

  /** The other rules as in `at`, and the shortest own rule that gives `wanted`. */
  const settle = async (at: OperatorPolicy): Promise<OperatorPolicy | null> => {
    let rule = own;
    for (;;) {
      const next = withRuleAt(at, key, rule);
      const now = await access(next);
      let opened = false;
      for (const other of besides) opened ||= !(await isPrivate(next, other));
      if (sameAccess(now, wanted) && !opened && (says(rule) || !holdsBack(key))) return next;
      const spelled = { ...rule };
      // Said here, "private" reaches the other paths to this folder too.
      if (now.client !== wanted.client || opened) spelled.client = wanted.client;
      if (now.operator !== wanted.operator) spelled.operator = wanted.operator;
      if (now.verifyCommand !== wanted.verifyCommand) spelled.verifyCommand = wanted.verifyCommand;
      // "No command" and "the usual models" only hold in a rule that says something.
      if (!says(spelled)) spelled.operator = wanted.operator;
      if (sameAccess(spelled, rule)) return null;
      rule = spelled;
    }
  };

  const settled = await settle(policy);
  if (settled) return settled;

  // Another rule for the same folder still decides, so that one changes too.
  let others = policy;
  if ("operator" in change && change.operator) {
    for (const other of linked) {
      const rule = others.projects[other];
      if (other === key || rule.operator !== false) continue;
      const cleared = { ...rule, operator: undefined };
      if (says(cleared) || !holdsBack(other)) {
        const dropped = await settle(withRuleAt(others, other, cleared));
        if (dropped) return dropped;
      }
      others = withRuleAt(others, other, { ...cleared, operator: true });
      const kept = await settle(others);
      if (kept) return kept;
    }
  } else if ("private" in change) {
    for (const other of spellings(policy, path)) {
      if (other === key) continue;
      others = withRuleAt(others, other, { ...others.projects[other], client: change.private });
    }
    const both = await settle(others);
    if (both) return both;
  }
  throw new Error(
    "the folder this project links to is private. Change it on that folder's own page.",
  );
}

// Re-exported so callers and tests use the same path comparison.
export { isEqualOrInside, pathKey, projectName };
