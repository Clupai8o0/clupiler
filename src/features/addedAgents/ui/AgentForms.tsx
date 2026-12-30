import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { IS_WIN } from "../../../platform/tauri/platform";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import {
  addedHarnessId,
  readAddedAgent,
  type AddedAgent,
} from "../../sessions/model/addedAgents";
import type { AddedHarness } from "../../sessions/model/session";
import { errorText, Field, INPUT, Problem, Warning } from "../../settings/ui/settingsForms";
import { missingProgram, registryDraft, type AgentDraft } from "../model/agentDrafts";
import type { AgentList, AgentsApi, installAgent, RegistryAgent } from "../model/agentsApi";
import { readCommandLine, readNames, showCommandLine } from "../model/commandLine";

type Saved = (list: AgentList, id: AddedHarness) => void;

const TEXT = "text-[12px] leading-relaxed text-content/65";

/** The last step before anything can run: the exact command, and what it can reach. */
export function ApproveAgent({
  draft,
  api,
  taken,
  facts,
  action = "Add",
  onSaved,
  onClose,
}: {
  draft: AgentDraft;
  api: AgentsApi;
  taken: readonly string[];
  /** Where it comes from, for one from the public list. */
  facts?: ReactNode;
  action?: "Add" | "Save" | "Update";
  onSaved: Saved;
  onClose: () => void;
}) {
  /** Undefined while looking, null when that program isn't there. */
  const [path, setPath] = useState<string | null>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);

  // The button or form that opened this is gone. Focus lands on the text to read, not
  // on Add, so a second Enter never approves by accident.
  useEffect(() => root.current?.focus(), []);

  useEffect(() => {
    let closed = false;
    api.check([draft.command]).then(
      ([found]) => {
        if (!closed) {
          setPath(found ?? null);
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
  }, [api, draft.command]);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      // Another window may have added one with this name while the form was open.
      const id = draft.id ??
        addedHarnessId(draft.name, [...taken, ...(await api.list()).agents.map((entry) => entry.id)]);
      const agent = readAddedAgent({ ...draft, id });
      onSaved(await api.save(agent), agent.id);
    } catch (cause) {
      setError(errorText(cause));
      setBusy(false);
    }
  };

  const vars = Object.entries(draft.vars ?? {});
  return (
    <div
      ref={root}
      tabIndex={-1}
      role="group"
      aria-label={`Approve ${draft.name}`}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onClose();
        }
      }}
      className="flex flex-col gap-3 outline-none"
    >
      <p className={TEXT}>{draft.name} starts with this command:</p>
      <code className="block select-text whitespace-pre-wrap break-all rounded-md bg-content/5 px-2.5 py-2 font-mono text-[12px] leading-relaxed text-content">
        {showCommandLine(draft.command, draft.args)}
      </code>
      {path && path !== draft.command ? (
        <p className="select-text break-all text-[12px] text-content/45">Found at {path}</p>
      ) : null}
      {vars.length > 0 ? (
        <p className={`${TEXT} select-text break-all`}>
          Set for it: {vars.map(([name, value]) => `${name}=${value}`).join(", ")}
        </p>
      ) : null}
      {draft.env.length > 0 ? (
        <p className={`${TEXT} select-text break-all`}>
          It can read these variables: {draft.env.join(", ")}
        </p>
      ) : null}
      {facts}
      {draft.command === "npx" || draft.command === "uvx" ? (
        <p className={TEXT}>The first start downloads it, so that one takes longer.</p>
      ) : null}
      <Warning>
        It runs as you: it can read and change your files and use the internet. Add only
        agents you trust.
      </Warning>
      {path === null ? <Problem>{missingProgram(draft.command)}</Problem> : null}
      {error ? <Problem>{error}</Problem> : null}
      <div className="flex items-center gap-2">
        <SecondaryButton onClick={() => void save()} disabled={busy || !path}>
          {busy ? "Saving…" : action}
        </SecondaryButton>
        <SecondaryButton onClick={onClose} disabled={busy}>
          Cancel
        </SecondaryButton>
      </div>
    </div>
  );
}

/** A command someone types: a new agent, or a change to one. */
export function CommandForm({
  agent,
  api,
  taken,
  onSaved,
  onClose,
}: {
  /** The one being changed; none when adding. */
  agent?: AddedAgent;
  api: AgentsApi;
  taken: readonly string[];
  onSaved: Saved;
  onClose: () => void;
}) {
  const [name, setName] = useState(agent?.name ?? "");
  const [line, setLine] = useState(agent ? showCommandLine(agent.command, agent.args) : "");
  const [names, setNames] = useState(agent?.env.join(" ") ?? "");
  const [draft, setDraft] = useState<AgentDraft | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (draft) {
    return (
      <ApproveAgent
        draft={draft}
        api={api}
        taken={taken}
        action={agent ? "Save" : "Add"}
        onSaved={onSaved}
        onClose={() => setDraft(null)}
      />
    );
  }

  const next = (event: FormEvent) => {
    event.preventDefault();
    try {
      const { command, args } = readCommandLine(line, IS_WIN);
      const same = agent !== undefined && line === showCommandLine(agent.command, agent.args);
      const { id: _id, ...checked } = readAddedAgent({
        id: agent?.id ?? addedHarnessId(name, taken),
        name,
        command,
        args,
        env: readNames(names),
        vars: agent?.vars,
        // Another command is no longer the version the public list described.
        registry: same ? agent.registry : undefined,
      });
      setError(null);
      setDraft({ ...checked, ...(agent ? { id: agent.id } : {}) });
    } catch (cause) {
      setError(`${errorText(cause)}.`);
    }
  };

  return (
    <form
      onSubmit={next}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onClose();
        }
      }}
      className="flex flex-col gap-3.5"
      aria-label={agent ? `Change ${agent.name}` : "Add your own command"}
    >
      <Field label="Name">
        {(id) => (
          <input
            id={id}
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="My agent"
            autoComplete="off"
            spellCheck={false}
            className={`${INPUT} h-8`}
          />
        )}
      </Field>
      <Field label="Command" hint="The program, then what it needs to talk to an app. Its own guide says which.">
        {(id) => (
          <input
            id={id}
            value={line}
            onChange={(event) => setLine(event.target.value)}
            placeholder="my-agent --acp"
            required
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            className={`${INPUT} h-8 font-mono`}
          />
        )}
      </Field>
      <Field
        label="Variables it may read"
        hint="Names only, such as MY_AGENT_KEY. It gets no other keys from your environment."
      >
        {(id) => (
          <input
            id={id}
            value={names}
            onChange={(event) => setNames(event.target.value)}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            className={`${INPUT} h-8 font-mono`}
          />
        )}
      </Field>
      {error ? <Problem>{error}</Problem> : null}
      <div className="flex items-center gap-2">
        <SecondaryButton type="submit" disabled={!name.trim() || !line.trim()}>
          Next
        </SecondaryButton>
        <SecondaryButton onClick={onClose}>Cancel</SecondaryButton>
      </div>
    </form>
  );
}

/** One from the public list. A download is fetched and checked first, and still not run. */
export function RegistryForm({
  entry,
  agent,
  api,
  taken,
  install,
  onSaved,
  onClose,
}: {
  entry: RegistryAgent;
  /** The one being updated; none when adding. */
  agent?: AddedAgent;
  api: AgentsApi;
  taken: readonly string[];
  install: typeof installAgent;
  onSaved: Saved;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<AgentDraft | null>(() => registryDraft(entry, agent));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);

  const page = entry.repository ?? entry.website;
  const facts = (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-content/45">
      <span>Version {entry.version}</span>
      {entry.license ? <span>License: {entry.license}</span> : null}
      {page ? (
        <button
          type="button"
          title={page}
          onClick={() => void openUrl(page).catch(() => undefined)}
          className="text-content/65 underline decoration-content/25 underline-offset-2 hover:text-content"
        >
          {entry.repository ? "Source code" : "Website"}
        </button>
      ) : null}
    </div>
  );

  if (draft) {
    return (
      <ApproveAgent
        draft={draft}
        api={api}
        taken={taken}
        facts={facts}
        action={agent ? "Update" : "Add"}
        onSaved={onSaved}
        onClose={onClose}
      />
    );
  }

  const download = async () => {
    setBusy(true);
    setError(null);
    try {
      const installed = await install(entry.id);
      if (open.current) {
        setDraft(registryDraft(entry, agent, installed));
      }
    } catch (cause) {
      if (open.current) {
        setError(errorText(cause));
      }
    } finally {
      if (open.current) {
        setBusy(false);
      }
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <p className={TEXT}>
        Clupiler downloads it and checks it against the list's checksum. Nothing runs yet:
        you see the exact command first.
      </p>
      {facts}
      {error ? <Problem>{error}</Problem> : null}
      <div className="flex items-center gap-2">
        <SecondaryButton onClick={() => void download()} disabled={busy}>
          {busy ? "Downloading…" : "Download"}
        </SecondaryButton>
        <SecondaryButton onClick={onClose} disabled={busy}>
          Cancel
        </SecondaryButton>
      </div>
    </div>
  );
}
