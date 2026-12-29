import { openUrl } from "@tauri-apps/plugin-opener";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { readEndpointModels } from "../../../integrations/harness/core/child";
import {
  endpointId,
  endpointUrl,
  sendsKeyInTheOpen,
  type OwnEndpoint,
} from "../../../integrations/harness/providers/opencode/opencodeEndpoints";
import {
  fieldsToAsk,
  type Answers,
  type ModelProvider,
  type SignInAttempt,
  type SignInMethod,
} from "../../../integrations/harness/providers/opencode/opencodeProviders";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { Segmented, Select } from "../../settings/ui/settingsControls";
import { chatModels, type ProvidersApi } from "../model/modelProviders";

const INPUT =
  "w-full rounded-md border border-content/10 bg-transparent px-2 text-[12px] text-content outline-none placeholder:text-content/30 focus:border-content/30 disabled:opacity-50";

export const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-[12px] text-content/65">
        {label}
      </label>
      {children(id)}
      {hint ? <p className="text-[12px] text-content/45">{hint}</p> : null}
    </div>
  );
}

function Problem({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-[12px] leading-relaxed text-red-400/90">
      {children}
    </p>
  );
}

const SLOW_AFTER_MS = 8_000;

/** Says why a wait is long, once it is. */
export function SlowNote({ waiting }: { waiting: boolean }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!waiting) {
      return;
    }
    const timer = setTimeout(() => setSlow(true), SLOW_AFTER_MS);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [waiting]);
  return slow ? (
    <p role="status" className="text-[12px] leading-relaxed text-content/45">
      Still waiting for OpenCode. The first time, it sets itself up, which can
      take a minute or two.
    </p>
  ) : null;
}

function firstAnswers(provider: ModelProvider): Answers {
  return Object.fromEntries(
    provider.methods.flatMap((method) =>
      method.fields.map((field) => [
        field.key,
        field.initial ?? field.options?.[0]?.value ?? "",
      ]),
    ),
  );
}

/** Connect one provider: with a key, in the browser, or through a program that
 * is already signed in. Which of those a provider offers is OpenCode's call. */
export function SignInForm({
  provider,
  api,
  onConnected,
  onClose,
}: {
  provider: ModelProvider;
  api: ProvidersApi;
  onConnected: () => void;
  onClose: () => void;
}) {
  const [methodId, setMethodId] = useState(provider.methods[0]?.id);
  const [answers, setAnswers] = useState(() => firstAnswers(provider));
  const [key, setKey] = useState("");
  const [code, setCode] = useState("");
  const [attempt, setAttempt] = useState<SignInAttempt | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef<SignInAttempt | null>(null);
  const run = useRef(0);

  useEffect(
    () => () => {
      // A sign-in nobody is waiting for any more must not finish later.
      run.current += 1;
      void pending.current?.cancel();
      pending.current = null;
    },
    [],
  );

  const method = provider.methods.find((entry) => entry.id === methodId);
  if (!method) {
    return (
      <div className="flex flex-col items-start gap-3">
        <p className="text-[12px] leading-relaxed text-content/65">
          {provider.name} is set up outside this page. Run{" "}
          <code className="font-mono text-content">opencode auth login</code> in a
          terminal, then come back.
        </p>
        <SecondaryButton onClick={onClose}>Close</SecondaryButton>
      </div>
    );
  }

  const fields = fieldsToAsk(method, answers);
  const complete =
    fields.every((field) => !field.required || answers[field.key]?.trim()) &&
    (method.kind !== "key" || key.trim() !== "");

  /** Run one attempt. One that was called off, or whose form is gone, changes
   * nothing when it ends, however it ends. */
  const work = async (task: () => Promise<void>) => {
    const mine = ++run.current;
    setBusy(true);
    setError(null);
    try {
      await task();
      if (mine === run.current) {
        pending.current = null;
        onConnected();
      }
    } catch (cause) {
      if (mine === run.current) {
        pending.current = null;
        setAttempt(null);
        setError(errorText(cause));
      }
    } finally {
      if (mine === run.current) {
        setBusy(false);
      }
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) {
      return;
    }
    if (attempt) {
      void work(() => attempt.finish(code));
      return;
    }
    if (method.kind === "key") {
      void work(() => api.connectKey(provider, method, key, answers));
    } else if (method.kind === "tool") {
      void work(() => api.connectTool(provider, method, answers));
    } else {
      void browser(method);
    }
  };

  const browser = async (chosen: SignInMethod) => {
    const mine = ++run.current;
    setBusy(true);
    setError(null);
    let started: SignInAttempt;
    try {
      started = await api.signIn(provider, chosen, answers);
    } catch (cause) {
      if (mine === run.current) {
        setBusy(false);
        setError(errorText(cause));
      }
      return;
    }
    if (mine !== run.current) {
      void started.cancel();
      return;
    }
    pending.current = started;
    setCode("");
    setAttempt(started);
    if (started.url) {
      void openUrl(started.url).catch(() => undefined);
    }
    if (started.needsCode) {
      setBusy(false);
    } else {
      await work(() => started.finish());
    }
  };

  const cancel = () => {
    run.current += 1;
    if (pending.current) {
      void pending.current.cancel();
      pending.current = null;
      setAttempt(null);
      setBusy(false);
      setError(null);
      return;
    }
    onClose();
  };

  return (
    <form
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          cancel();
        }
      }}
      className="flex flex-col gap-3.5"
      aria-label={`Connect ${provider.name}`}
    >
      {attempt ? (
        <>
          <p className="text-[12px] leading-relaxed text-content/65">
            {attempt.needsCode
              ? "Sign in in your browser, then paste the code it gives you."
              : "Finish signing in in your browser. This page moves on by itself."}
          </p>
          {attempt.instructions ? (
            <p className="select-text whitespace-pre-line text-[13px] font-medium text-content">
              {attempt.instructions}
            </p>
          ) : null}
          {attempt.needsCode ? (
            <Field label="Code">
              {(id) => (
                <input
                  id={id}
                  autoFocus
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  disabled={busy}
                  autoComplete="off"
                  spellCheck={false}
                  className={`${INPUT} h-8`}
                />
              )}
            </Field>
          ) : null}
        </>
      ) : (
        <>
          {provider.methods.length > 3 ? (
            <Select
              label="How to connect"
              value={method.id}
              options={provider.methods.map((entry) => ({
                value: entry.id,
                label: entry.label,
              }))}
              onChange={setMethodId}
            />
          ) : provider.methods.length > 1 ? (
            <Segmented
              label="How to connect"
              value={method.id}
              options={provider.methods.map((entry) => ({
                value: entry.id,
                label: entry.label,
              }))}
              onChange={setMethodId}
            />
          ) : null}
          {fields.map((field) => (
            <Field key={field.key} label={field.label} hint={field.hint}>
              {(id) =>
                field.options ? (
                  <Select
                    label={field.label}
                    value={answers[field.key] ?? ""}
                    options={field.options}
                    onChange={(value) =>
                      setAnswers((now) => ({ ...now, [field.key]: value }))
                    }
                  />
                ) : (
                  <input
                    id={id}
                    value={answers[field.key] ?? ""}
                    onChange={(event) =>
                      setAnswers((now) => ({
                        ...now,
                        [field.key]: event.target.value,
                      }))
                    }
                    placeholder={field.placeholder}
                    disabled={busy}
                    autoComplete="off"
                    spellCheck={false}
                    className={`${INPUT} h-8`}
                  />
                )
              }
            </Field>
          ))}
          {method.kind === "key" ? (
            <Field label="API key">
              {(id) => (
                <input
                  id={id}
                  type="password"
                  autoFocus
                  value={key}
                  onChange={(event) => setKey(event.target.value)}
                  disabled={busy}
                  autoComplete="off"
                  spellCheck={false}
                  className={`${INPUT} h-8`}
                />
              )}
            </Field>
          ) : null}
        </>
      )}
      {error ? <Problem>{error}</Problem> : null}
      <SlowNote waiting={busy && (!attempt || attempt.needsCode)} />
      <div className="flex items-center gap-2">
        {!attempt || attempt.needsCode ? (
          <SecondaryButton
            type="submit"
            disabled={busy || (attempt ? !code.trim() : !complete)}
          >
            {busy
              ? "Connecting…"
              : attempt
                ? "Connect"
                : method.kind === "browser"
                  ? "Sign in with your browser"
                  : "Connect"}
          </SecondaryButton>
        ) : null}
        {attempt?.url ? (
          <SecondaryButton
            onClick={() => void openUrl(attempt.url).catch(() => undefined)}
          >
            Open the page again
          </SecondaryButton>
        ) : null}
        <SecondaryButton onClick={cancel} disabled={busy && !attempt}>
          Cancel
        </SecondaryButton>
      </div>
    </form>
  );
}

const asLines = (models: readonly string[]) => models.join("\n");
const fromLines = (text: string) => [
  ...new Set(
    text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  ),
];

function modelsProblem(status: number, hasKey: boolean): string {
  if (status === 401 || status === 403) {
    return hasKey
      ? "The server turned that key down."
      : "The server wants a key. Add it, then try again.";
  }
  if (status === 404) {
    return "The server has no model list at that address. Check the address, or type the models yourself.";
  }
  return `The server answered with error ${status}. You can type the models yourself.`;
}

/** A server of the user's own that speaks the OpenAI format. */
export function EndpointForm({
  endpoint,
  taken,
  api,
  readModels = readEndpointModels,
  onSaved,
  onClose,
}: {
  /** The one being changed; none when adding. */
  endpoint?: OwnEndpoint;
  taken: readonly string[];
  api: ProvidersApi;
  readModels?: typeof readEndpointModels;
  onSaved: (id: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(endpoint?.name ?? "");
  const [address, setAddress] = useState(endpoint?.url ?? "");
  const [key, setKey] = useState("");
  const [models, setModels] = useState(asLines(endpoint?.models ?? []));
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState<"reading" | "saving" | null>(null);
  const [error, setError] = useState<string | null>(null);

  let url: string | null = null;
  try {
    url = address.trim() ? endpointUrl(address) : null;
  } catch {
    url = null;
  }
  // An edit can send the stored key as well.
  const inTheOpen =
    url !== null &&
    sendsKeyInTheOpen(url) &&
    (key.trim() !== "" || endpoint !== undefined);
  const blocked = busy !== null || !address.trim() || (inTheOpen && !accepted);

  /** The models, and the address they were found at. */
  const look = async (): Promise<{ at: string; found: string[] }> => {
    const typed = endpointUrl(address);
    const bare = new URL(typed).pathname === "/";
    // Most servers keep this under /v1, and people leave that out.
    let status = 0;
    let problem = "";
    for (const at of bare ? [`${typed}/v1`, typed] : [typed]) {
      let reply: Awaited<ReturnType<typeof readModels>>;
      try {
        reply = await readModels(at, key);
      } catch (cause) {
        problem ||= errorText(cause);
        continue;
      }
      const found = chatModels(reply.models);
      if (reply.status === 200 && found.length > 0) {
        return { at, found };
      }
      // "That key is wrong" says more than a 404 from the second try.
      status = status === 401 || status === 403 ? status : reply.status;
    }
    if (status === 0) {
      throw new Error(
        /^No answer/.test(problem)
          ? "Nothing answers at that address. Is the server running?"
          : `${problem}.`,
      );
    }
    throw new Error(
      status === 200
        ? "The server lists no chat models. Type the ones you want."
        : modelsProblem(status, key.trim() !== ""),
    );
  };

  const attempt = async (kind: "reading" | "saving", task: () => Promise<void>) => {
    setBusy(kind);
    setError(null);
    try {
      await task();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(null);
    }
  };

  const getModels = () =>
    attempt("reading", async () => {
      const { at, found } = await look();
      setAddress(at);
      setModels(asLines(found));
    });

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (blocked) {
      return;
    }
    void attempt("saving", async () => {
      let at = endpointUrl(address);
      let chosen = fromLines(models);
      if (chosen.length === 0) {
        const looked = await look();
        at = looked.at;
        chosen = looked.found;
      }
      const shown = name.trim() || new URL(at).host;
      const id = endpoint?.id ?? endpointId(shown, taken);
      await api.saveEndpoint(
        { id, name: shown, url: at, models: chosen },
        key.trim() ? key : undefined,
        endpoint,
      );
      onSaved(id);
    });
  };

  return (
    <form
      onSubmit={save}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onClose();
        }
      }}
      className="flex flex-col gap-3.5"
      aria-label={endpoint ? `Change ${endpoint.name}` : "Add your own server"}
    >
      <Field label="Name">
        {(id) => (
          <input
            id={id}
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="My server"
            disabled={busy !== null}
            autoComplete="off"
            spellCheck={false}
            className={`${INPUT} h-8`}
          />
        )}
      </Field>
      <Field label="Address">
        {(id) => (
          <input
            id={id}
            value={address}
            onChange={(event) => {
              setAddress(event.target.value);
              setAccepted(false);
            }}
            placeholder="https://models.example.com/v1"
            disabled={busy !== null}
            required
            autoComplete="off"
            spellCheck={false}
            className={`${INPUT} h-8`}
          />
        )}
      </Field>
      <Field
        label="API key"
        hint={endpoint ? "Leave empty to keep the one it has." : "Leave empty if it needs none."}
      >
        {(id) => (
          <input
            id={id}
            type="password"
            value={key}
            onChange={(event) => setKey(event.target.value)}
            disabled={busy !== null}
            autoComplete="off"
            spellCheck={false}
            className={`${INPUT} h-8`}
          />
        )}
      </Field>
      {inTheOpen ? (
        <label className="flex items-start gap-2 text-[12px] leading-relaxed text-amber-500">
          <input
            type="checkbox"
            checked={accepted}
            onChange={(event) => setAccepted(event.target.checked)}
            className="mt-0.5"
          />
          This address starts with http and isn't on your own network, so others
          could read the key on its way. Send it anyway.
        </label>
      ) : null}
      <Field label="Models" hint="One per line, named the way the server names them.">
        {(id) => (
          <textarea
            id={id}
            value={models}
            onChange={(event) => setModels(event.target.value)}
            rows={Math.min(8, Math.max(3, models.split("\n").length))}
            placeholder="Leave empty to add every model the server lists"
            disabled={busy !== null}
            autoComplete="off"
            spellCheck={false}
            className={`${INPUT} resize-y py-1.5 font-mono leading-relaxed`}
          />
        )}
      </Field>
      {error ? <Problem>{error}</Problem> : null}
      <SlowNote waiting={busy === "saving"} />
      <div className="flex items-center gap-2">
        <SecondaryButton type="submit" disabled={blocked}>
          {busy === "saving" ? "Saving…" : endpoint ? "Save" : "Add"}
        </SecondaryButton>
        <SecondaryButton onClick={() => void getModels()} disabled={blocked}>
          {busy === "reading" ? "Looking…" : "Get models"}
        </SecondaryButton>
        <SecondaryButton onClick={onClose} disabled={busy !== null}>
          Cancel
        </SecondaryButton>
      </div>
    </form>
  );
}
