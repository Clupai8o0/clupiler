import { ask } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  CLI,
  getHarnessAvailabilitySnapshot,
  harnessUnavailableHint,
  isHarnessAvailable,
  probeHarnessAvailability,
  subscribeHarnessAvailability,
} from "../../../integrations/harness/core/availability";
import { readEndpointModels } from "../../../integrations/harness/core/child";
import { refreshOpenCodeCatalog } from "../../../integrations/harness/providers/opencode/opencodeCatalog";
import {
  endpointId,
  type OwnEndpoint,
} from "../../../integrations/harness/providers/opencode/opencodeEndpoints";
import {
  OpenCodeProviders,
  type ModelProvider,
} from "../../../integrations/harness/providers/opencode/opencodeProviders";
import { Search } from "../../../shared/ui/icons";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import {
  getModelSnapshot,
  modelsFor,
  subscribeModels,
} from "../../sessions/model/models";
import { Group } from "../../settings/ui/settingsControls";
import {
  chatModels,
  dropModels,
  howConnected,
  LOCAL_APPS,
  modelCount,
  providersToAdd,
  sameAddress,
  showNewModels,
  takenIds,
  type LocalApp,
  type ProvidersApi,
} from "../model/modelProviders";
import { EndpointForm, errorText, SignInForm, SlowNote } from "./ProviderForms";

type Loaded = {
  api: ProvidersApi;
  providers: ModelProvider[];
  endpoints: OwnEndpoint[];
};

type Page =
  | { state: "loading" }
  | { state: "failed"; error: string }
  | ({ state: "ready" } & Loaded);

/** One line of a list, with room for a form or a note under it. */
function Line({
  title,
  detail,
  warn = false,
  children,
  below,
}: {
  title: string;
  detail?: string;
  warn?: boolean;
  children?: ReactNode;
  below?: ReactNode;
}) {
  return (
    <div className="px-4 py-2.5">
      <div className="flex min-h-8 items-center gap-4">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-medium text-content">{title}</div>
          {detail ? (
            <div
              title={detail}
              className={`mt-0.5 truncate text-[12px] ${warn ? "text-amber-500" : "text-content/45"}`}
            >
              {detail}
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">{children}</div>
      </div>
      {below ? <div className="pb-1.5 pt-3">{below}</div> : null}
    </div>
  );
}

function Note({ children }: { children: ReactNode }) {
  return (
    <p className="px-4 py-3.5 text-[12px] leading-relaxed text-content/45">{children}</p>
  );
}

/** Who serves the models: connected ones first, then ways to add more. */
export function ModelProvidersPage({
  open = OpenCodeProviders.open,
  readModels = readEndpointModels,
}: {
  open?: () => Promise<ProvidersApi>;
  readModels?: typeof readEndpointModels;
}) {
  const [page, setPage] = useState<Page>({ state: "loading" });
  const [tries, setTries] = useState(0);

  useEffect(() => {
    let api: ProvidersApi | undefined;
    let closed = false;
    setPage({ state: "loading" });
    void (async () => {
      try {
        const opened = await open();
        if (closed) {
          void opened.close();
          return;
        }
        api = opened;
        const [providers, endpoints] = await Promise.all([
          opened.list(),
          opened.endpoints(),
        ]);
        if (!closed) {
          setPage({ state: "ready", api: opened, providers, endpoints });
          void refreshOpenCodeCatalog();
        }
      } catch (cause) {
        if (!closed) {
          setPage({ state: "failed", error: errorText(cause) });
        }
      }
    })();
    return () => {
      closed = true;
      void api?.close();
    };
  }, [open, tries]);

  useSyncExternalStore(
    subscribeHarnessAvailability,
    getHarnessAvailabilitySnapshot,
    getHarnessAvailabilitySnapshot,
  );

  if (page.state === "loading") {
    return (
      <Group title="Connected">
        <div className="flex flex-col gap-1.5 px-4 py-3.5">
          <p className="text-[12px] leading-relaxed text-content/45">
            Asking OpenCode what is connected…
          </p>
          <SlowNote waiting />
        </div>
      </Group>
    );
  }
  if (page.state === "failed") {
    const missing = !isHarnessAvailable("opencode");
    return (
      <Group title={missing ? "These come through OpenCode" : "OpenCode didn't answer"}>
        <div className="flex flex-col items-start gap-3 px-4 py-3.5">
          <p className="select-text text-[12px] leading-relaxed text-content/65">
            {missing
              ? `OpenCode is a free agent that can run models from almost any provider. ${harnessUnavailableHint("opencode")}`
              : page.error}
          </p>
          <div className="flex items-center gap-2">
            {missing ? (
              <SecondaryButton
                onClick={() => void openUrl(CLI.opencode.page).catch(() => undefined)}
              >
                Get OpenCode
              </SecondaryButton>
            ) : null}
            <SecondaryButton
              onClick={() => {
                void probeHarnessAvailability({ force: true });
                setTries((count) => count + 1);
              }}
            >
              Try again
            </SecondaryButton>
          </div>
        </div>
      </Group>
    );
  }
  return (
    <Providers
      loaded={page}
      readModels={readModels}
      onChange={(next) => setPage({ ...page, ...next })}
    />
  );
}

/** Which form is open. Only one is, so a half-typed key is never forgotten
 * further up the page. */
type OpenForm = `provider:${string}` | `endpoint:${string}` | "new-endpoint" | null;

function Providers({
  loaded: { api, providers, endpoints },
  readModels,
  onChange,
}: {
  loaded: Loaded;
  readModels: typeof readEndpointModels;
  onChange: (next: Pick<Loaded, "providers" | "endpoints">) => void;
}) {
  useSyncExternalStore(subscribeModels, getModelSnapshot, getModelSnapshot);
  const [form, setForm] = useState<OpenForm>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [fresh, setFresh] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const tell = (id: string, text: string) =>
    setNotes((now) => ({ ...now, [id]: text }));
  const note = (id: string) => notes[id] && <Warning>{notes[id]}</Warning>;

  const reload = async () => {
    const [nextProviders, nextEndpoints] = await Promise.all([
      api.list(),
      api.endpoints(),
    ]);
    if (mounted.current) {
      onChange({ providers: nextProviders, endpoints: nextEndpoints });
    }
    return nextProviders;
  };

  const added = async (id: string) => {
    setForm(null);
    setQuery("");
    setNotes({});
    setFresh(id);
    // The menu is worth filling even when this list can't be read again.
    await Promise.allSettled([reload(), showNewModels()]);
    if (mounted.current) {
      setFresh((now) => (now === id ? null : now));
    }
  };

  const act = async (id: string, task: () => Promise<void>) => {
    if (busy) {
      return;
    }
    setBusy(id);
    setNotes(({ [id]: _old, ...rest }) => rest);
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

  const disconnect = (provider: ModelProvider) =>
    act(provider.id, async () => {
      const sure = await ask(
        `OpenCode forgets how to reach ${provider.name}, in the terminal too. You can connect it again later.`,
        { title: `Disconnect ${provider.name}?`, okLabel: "Disconnect", cancelLabel: "Keep" },
      );
      if (!sure) {
        return;
      }
      const ended = await api.disconnect(provider.id);
      const now = await reload();
      if (ended) {
        void dropModels(provider.id);
        return;
      }
      const left = now.find((entry) => entry.id === provider.id);
      if (left?.connected && mounted.current) {
        tell(
          provider.id,
          left.variable
            ? `Still connected: there is also a key in ${left.variable} on this computer.`
            : "Still connected another way on this computer.",
        );
      }
    });

  const remove = (endpoint: OwnEndpoint) =>
    act(endpoint.id, async () => {
      const sure = await ask(
        "Its address, models and key leave OpenCode, in the terminal too.",
        { title: `Remove ${endpoint.name}?`, okLabel: "Remove", cancelLabel: "Keep" },
      );
      if (!sure) {
        return;
      }
      await api.removeEndpoint(endpoint.id);
      await reload();
      void dropModels(endpoint.id);
    });

  const own = new Set(endpoints.map((endpoint) => endpoint.id));
  const connected = providers.filter(
    (provider) => provider.connected && !own.has(provider.id),
  );
  const counted = (id: string) =>
    modelCount(
      modelsFor("opencode").filter((model) => model.provider?.id === id).length,
      fresh === id,
    );
  const known = providers.filter((provider) => !own.has(provider.id));
  const { shown, more } = providersToAdd(known, query);
  const taken = takenIds(providers, endpoints);

  return (
    <>
      <Group
        id="connected-providers"
        title="Connected"
        description="You pick these models under OpenCode in the model menu. Client projects stay on Claude and Codex, whatever you connect here."
      >
        <div className="py-1.5">
          {endpoints.map((endpoint) => (
            <Line
              key={endpoint.id}
              title={endpoint.name}
              detail={`${endpoint.url} · ${counted(endpoint.id)}`}
              below={
                form === `endpoint:${endpoint.id}` ? (
                  <EndpointForm
                    endpoint={endpoint}
                    taken={taken}
                    api={api}
                    readModels={readModels}
                    onSaved={(id) => void added(id)}
                    onClose={() => setForm(null)}
                  />
                ) : (
                  note(endpoint.id)
                )
              }
            >
              {form === `endpoint:${endpoint.id}` ? null : (
                <>
                  <SecondaryButton
                    aria-label={`Change ${endpoint.name}`}
                    onClick={() => setForm(`endpoint:${endpoint.id}`)}
                    disabled={busy !== null}
                  >
                    Change
                  </SecondaryButton>
                  <SecondaryButton
                    aria-label={`Remove ${endpoint.name}`}
                    onClick={() => void remove(endpoint)}
                    disabled={busy !== null}
                  >
                    {busy === endpoint.id ? "Removing…" : "Remove"}
                  </SecondaryButton>
                </>
              )}
            </Line>
          ))}
          {connected.map((provider) => {
            const opened = form === `provider:${provider.id}`;
            return (
              <Line
                key={provider.id}
                title={provider.name}
                detail={
                  provider.needsSignIn
                    ? "Signed out. Sign in again to use its models."
                    : `${howConnected(provider)} · ${counted(provider.id)}`
                }
                warn={provider.needsSignIn}
                below={
                  opened ? (
                    <SignInForm
                      provider={provider}
                      api={api}
                      onConnected={() => void added(provider.id)}
                      onClose={() => setForm(null)}
                    />
                  ) : (
                    note(provider.id)
                  )
                }
              >
                {provider.needsSignIn && !opened ? (
                  <SecondaryButton
                    aria-label={`Sign in to ${provider.name} again`}
                    onClick={() => setForm(`provider:${provider.id}`)}
                    disabled={busy !== null}
                  >
                    Sign in
                  </SecondaryButton>
                ) : null}
                {provider.canDisconnect && !opened ? (
                  <SecondaryButton
                    aria-label={`Disconnect ${provider.name}`}
                    onClick={() => void disconnect(provider)}
                    disabled={busy !== null}
                  >
                    {busy === provider.id ? "Disconnecting…" : "Disconnect"}
                  </SecondaryButton>
                ) : null}
              </Line>
            );
          })}
          {connected.length + endpoints.length === 0 ? (
            <Note>Nothing yet. Add one below.</Note>
          ) : null}
        </div>
      </Group>

      <LocalApps
        endpoints={endpoints}
        readModels={readModels}
        busy={busy}
        notes={notes}
        onAdd={(app, models, existing) =>
          act(app.id, async () => {
            const id = existing?.id ?? endpointId(app.id, taken);
            await api.saveEndpoint(
              {
                id,
                name: existing?.name ?? app.name,
                url: existing?.url ?? app.url,
                models,
              },
              undefined,
              existing,
            );
            await added(id);
          })
        }
      />

      <Group
        id="add-provider"
        title="Add a provider"
        description="Keys go to OpenCode's own store on this computer. Clupiler keeps no copy."
      >
        <label className="flex h-11 items-center gap-2.5 px-4 text-content/45 focus-within:text-content/70">
          <Search className="size-3.5 shrink-0" aria-hidden />
          <input
            type="search"
            aria-label="Search providers"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setForm(null);
            }}
            placeholder={`Search ${known.length} providers`}
            autoComplete="off"
            spellCheck={false}
            className="h-full min-w-0 flex-1 bg-transparent text-[13px] text-content outline-none placeholder:text-content/40"
          />
        </label>
        <div className="pb-1.5">
          {shown.map((provider) => {
            const opened = form === `provider:${provider.id}`;
            return (
              <Line
                key={provider.id}
                title={provider.name}
                below={
                  opened && !provider.connected ? (
                    <SignInForm
                      provider={provider}
                      api={api}
                      onConnected={() => void added(provider.id)}
                      onClose={() => setForm(null)}
                    />
                  ) : undefined
                }
              >
                {provider.connected ? (
                  <span className="text-[12px] text-content/45">Connected</span>
                ) : opened ? null : (
                  <SecondaryButton
                    aria-label={`Connect ${provider.name}`}
                    onClick={() => setForm(`provider:${provider.id}`)}
                    disabled={busy !== null}
                  >
                    Connect
                  </SecondaryButton>
                )}
              </Line>
            );
          })}
          {query.trim() && shown.length === 0 ? (
            <Note>
              No provider called “{query.trim()}”. If it speaks the OpenAI format,
              add its address below.
            </Note>
          ) : null}
          {more > 0 ? (
            <Note>
              {query.trim() ? `${more} more match. Keep typing.` : `${more} more. Search by name.`}
            </Note>
          ) : null}
        </div>
      </Group>

      <Group
        id="own-endpoint"
        title="Your own server"
        description="Any address that speaks the OpenAI format: vLLM, LiteLLM, a company gateway, another computer at home."
        action={
          form === "new-endpoint" ? undefined : (
            <SecondaryButton
              onClick={() => setForm("new-endpoint")}
              disabled={busy !== null}
            >
              Add a server
            </SecondaryButton>
          )
        }
      >
        {form === "new-endpoint" ? (
          <div className="px-4 py-4">
            <EndpointForm
              taken={taken}
              api={api}
              readModels={readModels}
              onSaved={(id) => void added(id)}
              onClose={() => setForm(null)}
            />
          </div>
        ) : (
          <Note>
            {endpoints.length > 0
              ? "The ones you added are listed under Connected."
              : "None added."}
          </Note>
        )}
      </Group>
    </>
  );
}

function Warning({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-[12px] leading-relaxed text-amber-500">
      {children}
    </p>
  );
}

/** Ollama and LM Studio, looked up at their own local addresses while this page
 * is open, and again when the window comes back to the front. */
function LocalApps({
  endpoints,
  readModels,
  busy,
  notes,
  onAdd,
}: {
  endpoints: readonly OwnEndpoint[];
  readModels: typeof readEndpointModels;
  busy: string | null;
  notes: Record<string, string>;
  onAdd: (app: LocalApp, models: string[], existing?: OwnEndpoint) => void;
}) {
  /** Null while looking, undefined when it isn't running. */
  const [found, setFound] = useState<Record<string, string[] | undefined> | null>(null);

  const look = useCallback(async () => {
    const entries = await Promise.all(
      LOCAL_APPS.map(async (app) => {
        try {
          const reply = await readModels(app.url);
          return [app.id, reply.status === 200 ? chatModels(reply.models) : undefined] as const;
        } catch {
          return [app.id, undefined] as const;
        }
      }),
    );
    return Object.fromEntries(entries);
  }, [readModels]);

  useEffect(() => {
    let closed = false;
    const update = () => {
      void look().then((next) => {
        if (!closed) {
          setFound(next);
        }
      });
    };
    update();
    window.addEventListener("focus", update);
    return () => {
      closed = true;
      window.removeEventListener("focus", update);
    };
  }, [look]);

  return (
    <Group id="local-models" title="On this computer">
      <div className="py-1.5">
        {LOCAL_APPS.map((app) => {
          const models = found?.[app.id];
          const existing = endpoints.find((endpoint) => sameAddress(endpoint.url, app.url));
          const missing = models?.filter((id) => !existing?.models.includes(id)) ?? [];
          const detail = !found
            ? "Looking…"
            : !models
              ? "Not running. Start it and it shows up here."
              : models.length === 0
                ? "Running, with no models yet. Download one there first."
                : existing && missing.length === 0
                  ? "Added"
                  : existing
                    ? `${missing.length} new ${missing.length === 1 ? "model" : "models"}`
                    : modelCount(models.length, false);
          return (
            <Line
              key={app.id}
              title={app.name}
              detail={detail}
              below={existing ? undefined : notes[app.id] && <Warning>{notes[app.id]}</Warning>}
            >
              {models && missing.length > 0 ? (
                <SecondaryButton
                  aria-label={existing ? `Add ${app.name}'s new models` : `Add ${app.name}`}
                  onClick={() =>
                    onAdd(app, [...(existing?.models ?? []), ...missing], existing)
                  }
                  disabled={busy !== null}
                >
                  {busy === app.id ? "Adding…" : "Add"}
                </SecondaryButton>
              ) : null}
            </Line>
          );
        })}
      </div>
    </Group>
  );
}
