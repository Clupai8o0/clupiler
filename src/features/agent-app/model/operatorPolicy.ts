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
 * rule. Original entries are kept and win over a resolved twin.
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
  resolvedKeys.forEach((path, index) => {
    const key = pathKey(path);
    if (!(key in projects)) {
      projects[key] = policy.projects[keys[index]];
    }
  });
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

/**
 * A copy of the policy with a project made private (`client`) or not. The
 * project keeps no rule of its own when its folder already gives the answer,
 * so it goes on following that folder. `isClient` is the same check the walls
 * use, so a project that is private through a linked folder can be opened up.
 * Rejects when a rule on the linked folder would keep it private anyway.
 */
export async function withProjectPrivate(
  policy: OperatorPolicy,
  path: string,
  on: boolean,
  isClient: (policy: OperatorPolicy, path: string) => Promise<boolean>,
): Promise<OperatorPolicy> {
  const inherited = withProjectRule(policy, path, { client: undefined });
  if ((await isClient(inherited, path)) === on) return inherited;
  let next = withProjectRule(policy, path, { client: on });
  if ((await isClient(next, path)) === on) return next;
  // Where letter case doesn't matter, one folder can have two rules. If the
  // other one still decides, change it too.
  for (const spelling of spellings(policy, path)) {
    next = withProjectRule(next, spelling, { client: on });
  }
  if ((await isClient(next, path)) === on) return next;
  throw new Error(
    "the folder this project links to is private. Change it on that folder's own page.",
  );
}

type Canonical = (path: string) => Promise<string>;

/** The keys whose rules reach this project through its real location, in stored order. */
async function linkedRuleKeys(
  policy: OperatorPolicy,
  path: string,
  canonical: Canonical,
): Promise<string[]> {
  const real = (at: string) =>
    canonical(at)
      .catch(() => at)
      .then((found) => pathKey(found).toLowerCase());
  const keys = Object.keys(policy.projects);
  const [target, ...targets] = await Promise.all([path, ...keys].map(real));
  const linked = keys.filter((_, index) => targets[index] === target);
  // The walls take the real folder's own rule before another link's.
  const own = linked.filter((key) => key.toLowerCase() === target);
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

/** A rule that says nothing new, so that no other folder's rule applies here. */
function withPlainRule(policy: OperatorPolicy, key: string): OperatorPolicy {
  return { ...policy, projects: { ...policy.projects, [key]: { operator: true } } };
}

/**
 * Lets a project's rule go back to "on". A rule left empty stays while another
 * letter case of the path has one: that can be another folder, and its rule
 * would otherwise take over here.
 */
function withOperatorCleared(policy: OperatorPolicy, path: string): OperatorPolicy {
  const key = pathKey(path);
  const next = withProjectRule(policy, path, { operator: undefined });
  return policy.projects[key] && !next.projects[key] && spellings(next, path).length
    ? withPlainRule(next, key)
    : next;
}

/** Switching on also clears the rule behind a link, which would keep it off. */
async function withOperator(
  policy: OperatorPolicy,
  path: string,
  on: boolean,
  canonical: Canonical,
): Promise<OperatorPolicy> {
  if (!on) return withProjectRule(policy, path, { operator: false });
  let next = withOperatorCleared(policy, path);
  for (const key of await linkedRuleKeys(next, path, canonical)) {
    if (await operatorProjectOn(next, path, canonical)) break;
    next = withOperatorCleared(next, key);
  }
  return next;
}

/**
 * With no command of its own a project runs the one behind a link. Clearing it
 * leaves that folder's alone: a rule here wins, even one without a command.
 */
async function withVerifyCommand(
  policy: OperatorPolicy,
  path: string,
  command: string,
  canonical: Canonical,
): Promise<OperatorPolicy> {
  if (command) return withProjectRule(policy, path, { verifyCommand: command });
  const next = withProjectRule(policy, path, { verifyCommand: undefined });
  return (await operatorVerifyCommand(next, path, canonical))
    ? withPlainRule(next, pathKey(path))
    : next;
}

/** What a person can change about one project. */
export type ProjectAccessChange =
  | { private: boolean }
  | { operator: boolean }
  | { verifyCommand: string }
  | { models: ModelRoleTable | undefined };

/**
 * A copy of the policy with one thing changed for a project, and nothing else.
 * A project can follow the rule of a folder it links to, or that links to it.
 * Its first rule of its own hides that one, so whatever would be lost with it
 * (being private, above all) is written into the new rule.
 */
export async function withProjectAccess(
  policy: OperatorPolicy,
  path: string,
  change: ProjectAccessChange,
  canonical: Canonical,
): Promise<OperatorPolicy> {
  const isClient = (at: OperatorPolicy, project: string) =>
    operatorProjectClient(at, project, canonical);
  const next =
    "private" in change
      ? await withProjectPrivate(policy, path, change.private, isClient)
      : "operator" in change
        ? await withOperator(policy, path, change.operator, canonical)
        : "verifyCommand" in change
          ? await withVerifyCommand(policy, path, change.verifyCommand, canonical)
          : withProjectRule(policy, path, change);

  const effective = (at: OperatorPolicy) =>
    Promise.all([
      isClient(at, path),
      operatorProjectOn(at, path, canonical),
      operatorVerifyCommand(at, path, canonical),
    ]);
  const [was, now] = await Promise.all([effective(policy), effective(next)]);
  const keep: Partial<OperatorProjectRule> = {};
  if (!("private" in change) && was[0] !== now[0]) keep.client = was[0];
  if (!("operator" in change) && was[1] !== now[1]) keep.operator = was[1];
  if (!("verifyCommand" in change) && was[2] !== now[2]) keep.verifyCommand = was[2];
  return Object.keys(keep).length ? withProjectRule(next, path, keep) : next;
}

// Re-exported so callers and tests use the same path comparison.
export { isEqualOrInside, pathKey, projectName };
