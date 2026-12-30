import { ask } from "@tauri-apps/plugin-dialog";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { isHarnessAuthError } from "../../../integrations/harness/core/authSupport";
import {
  acpSignInMethods,
  signInAcpAgent,
} from "../../../integrations/harness/providers/acp/acpAgent";
import { Search } from "../../../shared/ui/icons";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { useRemoteMachines } from "../../connections/model/connections";
import { isLocalEngineMachine } from "../../connections/model/localEngine";
import { clientHarnessNames } from "../../orchestration/model/modelRoles";
import { modelCount } from "../../providers/model/modelProviders";
import type { AddedAgent } from "../../sessions/model/addedAgents";
import { getModelSnapshot, modelsFor, subscribeModels } from "../../sessions/model/models";
import type { AddedHarness } from "../../sessions/model/session";
import { HarnessIcon } from "../../sessions/ui/HarnessIcon";
import { Group, Row, Select } from "../../settings/ui/settingsControls";
import { errorText, Line, Note, Warning } from "../../settings/ui/settingsForms";
import {
  addedAgentsChanged,
  engineBehind,
  readAgentModels,
  subscribeEngineBehind,
} from "../model/addedAgentsSync";
import { entriesToShow } from "../model/agentDrafts";
import {
  installAgent,
  loadRegistry,
  macAgents,
  machineAgents,
  type AgentList,
  type AgentsApi,
  type RegistryAgent,
  type RegistryList,
} from "../model/agentsApi";
import { showCommandLine } from "../model/commandLine";
import { BUILT_IN_ENTRIES, foundAgents, KNOWN_AGENTS } from "../model/knownAgents";
import { ApproveAgent, CommandForm, RegistryForm } from "./AgentForms";

const HERE = "here";

/** Every agent that isn't built in: added ones first, then ways to add more. */
export function AddedAgentsPage() {
  const { machines } = useRemoteMachines();
  const others = machines.filter((machine) => !isLocalEngineMachine(machine.id));
  const [chosen, setChosen] = useState(HERE);
  // A computer can be disconnected while this page is open.
  const machineId = others.some((machine) => machine.id === chosen) ? chosen : HERE;
  return (
    <>
      {others.length > 0 ? (
        <Group title="Computer">
          <Row
            label="Agents on"
            description="Each computer has its own list. Adding one here never adds it anywhere else."
          >
            <Select
              label="Computer"
              value={machineId}
              options={[
                { value: HERE, label: "This computer" },
                ...others.map(({ id, name }) => ({ value: id, label: name })),
              ]}
              onChange={setChosen}
            />
          </Row>
        </Group>
      ) : null}
      <AgentsOnComputer key={machineId} machineId={machineId === HERE ? undefined : machineId} />
    </>
  );
}

function AgentsOnComputer({ machineId }: { machineId?: string }) {
  const api = useMemo(() => (machineId ? machineAgents(machineId) : macAgents), [machineId]);
  const [list, setList] = useState<AgentList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tries, setTries] = useState(0);

  useEffect(() => {
    let closed = false;
    setError(null);
    api.list().then(
      (next) => {
        if (!closed) {
          setList(next);
        }
      },
      (cause: unknown) => {
        if (!closed) {
          setError(errorText(cause));
        }
      },
    );
    return () => {
      closed = true;
    };
  }, [api, tries]);

  if (list) {
    return <Agents api={api} here={!machineId} list={list} onList={setList} />;
  }
  return (
    <Group title="Added">
      {error ? (
        <div className="flex flex-col items-start gap-3 px-4 py-3.5">
          <p role="alert" className="select-text text-[12px] leading-relaxed text-content/65">
            {error}
          </p>
          <SecondaryButton onClick={() => setTries((count) => count + 1)}>
            Try again
          </SecondaryButton>
        </div>
      ) : (
        <Note>Reading the list…</Note>
      )}
    </Group>
  );
}

/** Which form is open. Only one is, so nothing half-typed is forgotten further up. */
type OpenForm =
  | `change:${string}`
  | `update:${string}`
  | `known:${string}`
  | `entry:${string}`
  | "own"
  | null;

function Agents({
  api,
  here,
  list,
  onList,
}: {
  api: AgentsApi;
  /** This computer, so the app itself runs these agents. */
  here: boolean;
  list: AgentList;
  onList: (next: AgentList) => void;
}) {
  useSyncExternalStore(subscribeModels, getModelSnapshot, getModelSnapshot);
  const behind = useSyncExternalStore(subscribeEngineBehind, engineBehind, engineBehind);
  const [form, setForm] = useState<OpenForm>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [registry, retryRegistry] = useRegistry();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const taken = list.agents.map((agent) => agent.id);
  const close = () => setForm(null);

  const tell = (id: string, text: string | null) =>
    setNotes(({ [id]: _old, ...rest }) => (text ? { ...rest, [id]: text } : rest));

  /** The first real start: it shows at once whether the agent works. */
  const askForModels = async (id: AddedHarness) => {
    setAsking(id);
    tell(id, null);
    let problem: string | null = null;
    try {
      await readAgentModels(id);
    } catch (cause) {
      problem = errorText(cause);
    }
    if (mounted.current) {
      tell(id, problem);
      setAsking((now) => (now === id ? null : now));
    }
  };

  const saved = (next: AgentList, id: AddedHarness) => {
    onList(next);
    setForm(null);
    if (here) {
      void addedAgentsChanged(next.agents);
      void askForModels(id);
    }
  };

  const act = async (id: string, task: () => Promise<void>) => {
    if (busy) {
      return;
    }
    setBusy(id);
    try {
      await task();
    } catch (cause) {
      if (mounted.current) {
        tell(id, errorText(cause));
      }
    } finally {
      if (mounted.current) {
        setBusy(null);
      }
    }
  };

  const remove = (agent: AddedAgent) =>
    act(agent.id, async () => {
      const sure = await ask(
        "Its chats stay here, but can't go on until you add it again. Its own files and sign-in are not touched.",
        { title: `Remove ${agent.name}?`, okLabel: "Remove", cancelLabel: "Keep" },
      );
      if (!sure) {
        return;
      }
      const next = await api.remove(agent.id);
      if (here) {
        void addedAgentsChanged(next.agents);
      }
      if (mounted.current) {
        onList(next);
        tell(agent.id, null);
      }
    });

  const signIn = (agent: AddedAgent, methodId?: string) =>
    act(agent.id, async () => {
      await signInAcpAgent(agent.id, methodId);
      await askForModels(agent.id);
    });

  const stateOf = (agent: AddedAgent): { text: string; warn: boolean } => {
    const problem = list.unavailable[agent.id];
    if (problem) {
      return { text: problem, warn: true };
    }
    const command = showCommandLine(agent.command, agent.args);
    return {
      text: here
        ? `${modelCount(modelsFor(agent.id).length, asking === agent.id)} · ${command}`
        : command,
      warn: false,
    };
  };

  const entries = registry.list?.agents ?? [];
  const updateFor = (agent: AddedAgent) =>
    entries.find(
      (entry) =>
        entry.id === agent.registry?.id &&
        entry.installable &&
        entry.version !== agent.registry.version &&
        (here || entry.kind !== "binary"),
    );

  return (
    <>
      <Group
        id="added-agents"
        title="Added"
        description={`You pick these in the model menu like any other agent. They can't run Clupiler or lead other agents, and private projects stay on ${clientHarnessNames("and")}.`}
      >
        {here && behind ? (
          <div className="px-4 pt-3">
            <Warning>
              Phone and background chats still use the list from before your last change. Trying
              again.
            </Warning>
          </div>
        ) : null}
        <div className="py-1.5">
          {list.agents.map((agent) => {
            const state = stateOf(agent);
            const update = updateFor(agent);
            const problem = notes[agent.id];
            const changing = form === `change:${agent.id}`;
            const updating = form === `update:${agent.id}` && update !== undefined;
            return (
              <Line
                key={agent.id}
                icon={<HarnessIcon harness={agent.id} className="size-4 shrink-0" />}
                title={agent.name}
                detail={state.text}
                warn={state.warn}
                below={
                  changing ? (
                    <CommandForm
                      agent={agent}
                      api={api}
                      taken={taken}
                      onSaved={saved}
                      onClose={close}
                    />
                  ) : updating ? (
                    <RegistryForm
                      entry={update}
                      agent={agent}
                      api={api}
                      taken={taken}
                      install={installAgent}
                      onSaved={saved}
                      onClose={close}
                    />
                  ) : problem ? (
                    <AgentProblem
                      agent={agent}
                      problem={problem}
                      busy={busy === agent.id || asking === agent.id}
                      onSignIn={(methodId) => void signIn(agent, methodId)}
                      onRetry={() => void askForModels(agent.id)}
                    />
                  ) : undefined
                }
              >
                {changing || updating ? null : (
                  <>
                    {update ? (
                      <SecondaryButton
                        aria-label={`Update ${agent.name} to ${update.version}`}
                        onClick={() => setForm(`update:${agent.id}`)}
                        disabled={busy !== null}
                      >
                        Update to {update.version}
                      </SecondaryButton>
                    ) : null}
                    <SecondaryButton
                      aria-label={`Change ${agent.name}`}
                      onClick={() => setForm(`change:${agent.id}`)}
                      disabled={busy !== null}
                    >
                      Change
                    </SecondaryButton>
                    <SecondaryButton
                      aria-label={`Remove ${agent.name}`}
                      onClick={() => void remove(agent)}
                      disabled={busy !== null}
                    >
                      Remove
                    </SecondaryButton>
                  </>
                )}
              </Line>
            );
          })}
          {list.agents.length === 0 ? <Note>None yet. Add one below.</Note> : null}
        </div>
      </Group>

      <FoundAgents
        api={api}
        list={list}
        openCommand={form?.startsWith("known:") ? form.slice(6) : null}
        onOpen={(command) => setForm(command ? `known:${command}` : null)}
        onSaved={saved}
      />

      <PublicList
        api={api}
        here={here}
        list={list}
        registry={registry}
        onRetry={retryRegistry}
        openEntry={form?.startsWith("entry:") ? form.slice(6) : null}
        onOpen={(id) => setForm(id ? `entry:${id}` : null)}
        onSaved={saved}
      />

      <Group
        id="own-agent"
        title="Your own command"
        description="Any program that speaks ACP, the common language between agents and apps."
        action={
          form === "own" ? undefined : (
            <SecondaryButton onClick={() => setForm("own")} disabled={busy !== null}>
              Add a command
            </SecondaryButton>
          )
        }
      >
        {form === "own" ? (
          <div className="px-4 py-4">
            <CommandForm api={api} taken={taken} onSaved={saved} onClose={close} />
          </div>
        ) : (
          <Note>For an agent that isn't on the list, or one you wrote yourself.</Note>
        )}
      </Group>
    </>
  );
}

/** Why an agent gave no models, and the one thing to do about it. */
function AgentProblem({
  agent,
  problem,
  busy,
  onSignIn,
  onRetry,
}: {
  agent: AddedAgent;
  problem: string;
  busy: boolean;
  onSignIn: (methodId?: string) => void;
  onRetry: () => void;
}) {
  const signedOut = isHarnessAuthError(problem);
  const [methods, setMethods] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    if (!signedOut) {
      return;
    }
    let closed = false;
    acpSignInMethods(agent.id).then(
      (all) => {
        if (!closed) {
          setMethods(all.filter((method) => method.kind === "agent"));
        }
      },
      () => undefined,
    );
    return () => {
      closed = true;
    };
  }, [agent.id, signedOut]);

  return (
    <div className="flex flex-col items-start gap-3">
      <Warning>{problem}</Warning>
      <div className="flex flex-wrap items-center gap-2">
        {signedOut && methods.length > 1
          ? methods.map((method) => (
              <SecondaryButton key={method.id} onClick={() => onSignIn(method.id)} disabled={busy}>
                {method.name}
              </SecondaryButton>
            ))
          : null}
        {signedOut && methods.length <= 1 ? (
          <SecondaryButton onClick={() => onSignIn(methods[0]?.id)} disabled={busy}>
            {busy ? "Waiting for the sign-in…" : "Sign in"}
          </SecondaryButton>
        ) : null}
        <SecondaryButton onClick={onRetry} disabled={busy}>
          Try again
        </SecondaryButton>
      </div>
    </div>
  );
}

/** Programs already on that computer that are known to work this way. */
function FoundAgents({
  api,
  list,
  openCommand,
  onOpen,
  onSaved,
}: {
  api: AgentsApi;
  list: AgentList;
  openCommand: string | null;
  onOpen: (command: string | null) => void;
  onSaved: (next: AgentList, id: AddedHarness) => void;
}) {
  const [paths, setPaths] = useState<(string | null)[] | null>(null);
  const look = useCallback(
    () => api.check(KNOWN_AGENTS.map((agent) => agent.command)).catch(() => []),
    [api],
  );
  useEffect(() => {
    let closed = false;
    const update = () => {
      void look().then((next) => {
        if (!closed) {
          setPaths(next);
        }
      });
    };
    update();
    // Someone may have just installed one.
    window.addEventListener("focus", update);
    return () => {
      closed = true;
      window.removeEventListener("focus", update);
    };
  }, [look]);

  const found = paths ? foundAgents(paths, list.agents) : [];
  if (found.length === 0) {
    return null;
  }
  return (
    <Group id="found-agents" title="Already on this computer">
      <div className="py-1.5">
        {found.map((agent) => {
          const opened = openCommand === agent.command;
          return (
            <Line
              key={agent.command}
              title={agent.name}
              detail={paths?.[KNOWN_AGENTS.indexOf(agent)] ?? undefined}
              below={
                opened ? (
                  <ApproveAgent
                    draft={{ ...agent, env: [] }}
                    api={api}
                    taken={list.agents.map((entry) => entry.id)}
                    onSaved={onSaved}
                    onClose={() => onOpen(null)}
                  />
                ) : undefined
              }
            >
              {opened ? null : (
                <SecondaryButton
                  aria-label={`Add ${agent.name}`}
                  onClick={() => onOpen(agent.command)}
                >
                  Add
                </SecondaryButton>
              )}
            </Line>
          );
        })}
      </div>
    </Group>
  );
}

type Registry = { list?: RegistryList; error?: string };

function useRegistry(): [Registry, () => void] {
  const [registry, setRegistry] = useState<Registry>({});
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let closed = false;
    setRegistry({});
    loadRegistry(tries > 0).then(
      (list) => {
        if (!closed) {
          setRegistry({ list });
        }
      },
      (cause: unknown) => {
        if (!closed) {
          setRegistry({ error: errorText(cause) });
        }
      },
    );
    return () => {
      closed = true;
    };
  }, [tries]);
  return [registry, () => setTries((count) => count + 1)];
}

/** Why an entry of the public list has no Add button. */
function blocked(entry: RegistryAgent, here: boolean, list: AgentList): string | null {
  if (BUILT_IN_ENTRIES[entry.id]) {
    return "Built in";
  }
  if (list.agents.some((agent) => agent.registry?.id === entry.id)) {
    return "Added";
  }
  if (!entry.installable) {
    return entry.reason ?? "Can't be added from here";
  }
  return here || entry.kind !== "binary" ? null : "Install it there first";
}

function PublicList({
  api,
  here,
  list,
  registry,
  onRetry,
  openEntry,
  onOpen,
  onSaved,
}: {
  api: AgentsApi;
  here: boolean;
  list: AgentList;
  registry: Registry;
  onRetry: () => void;
  openEntry: string | null;
  onOpen: (id: string | null) => void;
  onSaved: (next: AgentList, id: AddedHarness) => void;
}) {
  const [query, setQuery] = useState("");
  const entries = registry.list?.agents ?? [];
  const { shown, more } = entriesToShow(entries, query);
  return (
    <Group
      id="public-agents"
      title="All agents"
      description="The public list at agentclientprotocol.com. Its makers wrote these entries; Clupiler hasn't tried them all."
    >
      {registry.error ? (
        <div className="flex flex-col items-start gap-3 px-4 py-3.5">
          <Warning>{registry.error}</Warning>
          <SecondaryButton onClick={onRetry}>Try again</SecondaryButton>
        </div>
      ) : !registry.list ? (
        <Note>Loading the list…</Note>
      ) : (
        <>
          <label className="flex h-11 items-center gap-2.5 px-4 text-content/45 focus-within:text-content/70">
            <Search className="size-3.5 shrink-0" aria-hidden />
            <input
              type="search"
              aria-label="Search agents"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                onOpen(null);
              }}
              placeholder={`Search ${entries.length} agents`}
              autoComplete="off"
              spellCheck={false}
              className="h-full min-w-0 flex-1 bg-transparent text-[13px] text-content outline-none placeholder:text-content/40"
            />
          </label>
          <div className="pb-1.5">
            {shown.map((entry) => {
              const why = blocked(entry, here, list);
              const opened = openEntry === entry.id && !why;
              return (
                <Line
                  key={entry.id}
                  title={entry.name}
                  detail={entry.description}
                  below={
                    opened ? (
                      <RegistryForm
                        entry={entry}
                        api={api}
                        taken={list.agents.map((agent) => agent.id)}
                        install={installAgent}
                        onSaved={onSaved}
                        onClose={() => onOpen(null)}
                      />
                    ) : undefined
                  }
                >
                  {why ? (
                    <span className="max-w-64 text-right text-[12px] text-content/45">{why}</span>
                  ) : opened ? null : (
                    <SecondaryButton
                      aria-label={`Add ${entry.name}`}
                      onClick={() => onOpen(entry.id)}
                    >
                      Add
                    </SecondaryButton>
                  )}
                </Line>
              );
            })}
            {query.trim() && shown.length === 0 ? (
              <Note>
                No agent called “{query.trim()}”. If you have its command, add it below.
              </Note>
            ) : null}
            {more > 0 ? (
              <Note>
                {query.trim() ? `${more} more match. Keep typing.` : `${more} more. Search by name.`}
              </Note>
            ) : null}
          </div>
        </>
      )}
    </Group>
  );
}
