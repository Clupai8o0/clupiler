import { type FocusEvent, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { supportsHarnessLogin } from "../../../integrations/harness/core/authSupport";
import { IS_WIN } from "../../../platform/tauri/platform";
import { Check } from "../../../shared/ui/icons";
import { OPEN_CONNECTIONS_EVENT, OPEN_REMOTE_PROJECT_EVENT } from "../../connections/model/connections";
import { OPEN_MODEL_PROVIDERS_EVENT } from "../../providers/model/modelProviders";
import { OPEN_ADDED_AGENTS_EVENT } from "../../sessions/model/addedAgents";
import { preferredModelId } from "../../sessions/model/models";
import { loadProjectProviderSettings } from "../../sessions/model/projectProviders";
import { harnessTitle, harnessSupportsAttachments, type HarnessId } from "../../sessions/model/session";
import { HarnessIcon } from "../../sessions/ui/HarnessIcon";
import type { AddToTerminal } from "../../terminal/ui/AddToTerminalButton";
import { endOnboarding, setupSteps } from "../model/onboarding";
import { AgentCommand, primary, quiet, SignIn } from "./AgentActions";
import { useCheckOnFocus, useSetupAgents } from "./useSetupAgents";

export type SetupActions = {
  sessionId: string;
  selected: HarnessId;
  accountId?: string;
  onPickProject: () => void;
  onChoose: (harness: HarnessId, model: string) => void;
  onPrompt: (text: string) => void;
  addToTerminal: AddToTerminal | null;
};

type Props = SetupActions & {
  cwd: string;
  project: string | null;
  starters: HTMLElement | null;
};

const prompts = [
  ["Explain this project", "Explain what this project does and how it is laid out. Don't change anything."],
  ["Find something to fix", "Look for one small bug or rough edge worth fixing. Tell me what you found before you change anything."],
  ["How do I run it?", "Work out how to run this project and its tests, and tell me the commands. Don't change anything."],
];
const status = { in: "Ready", out: "Signed out", unknown: "Installed" };
const link = "rounded-sm text-accent hover:underline focus-visible:outline-2 focus-visible:outline-accent";
const completed = "flex origin-left flex-wrap items-center gap-x-2 motion-safe:animate-[popover-open_150ms_ease-out]";

export default function SetupGuide({
  cwd, project, sessionId, selected, accountId, onChoose, onPickProject, addToTerminal, starters, onPrompt,
}: Props) {
  const { installed, missing, checking, failed, check, changed } = useSetupAgents(cwd, sessionId, selected, accountId);
  // An incompatible switch clears the composer's files. Leave that choice to the user.
  const safe = installed.filter((row) => row.harness === selected || harnessSupportsAttachments(row.harness));
  const { agent, folder, starters: canStart } = setupSteps(safe, selected, !!project);
  const [more, setMore] = useState(false);
  const showAgents = !agent || more;
  const primaryChoice = !agent && installed.find((row) => !row.blocked && row.signIn !== "out");
  const primaryLogin = !agent && !primaryChoice && installed.find((row) =>
    !row.blocked && row.signIn === "out" && supportsHarnessLogin(row.harness),
  );
  const installs = missing.filter((id) => more || (!installed.length && ["claude", "codex", "cursor"].includes(id)));
  const summary = agent && `${harnessTitle(agent.harness)} is ${agent.signIn === "in" ? "ready" : "installed"}`;
  useCheckOnFocus(showAgents, check);

  const choose = (id: HarnessId) => {
    const model = loadProjectProviderSettings(cwd).models?.[id] ?? preferredModelId(id);
    onChoose(id, model);
  };
  // A fresh chat can be created before the app's first CLI probe finishes.
  useLayoutEffect(() => {
    if (agent && agent.harness !== selected) choose(agent.harness);
  }, [agent?.harness, selected, cwd]);

  const focus = useRef<"agent" | "folder" | null>(null);
  const leaveStep = (event: FocusEvent<HTMLElement>) => {
    const section = event.currentTarget;
    const step = focus.current;
    if (event.relatedTarget) {
      focus.current = null;
    } else {
      // Removing the focused button can fire blur before the completion layout effect.
      queueMicrotask(() => {
        if (focus.current === step && !section.contains(document.activeElement)) focus.current = null;
      });
    }
  };
  const previous = useRef({ agent: !!agent, folder });
  const openFolder = useRef<HTMLButtonElement>(null);
  const firstPrompt = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const agentFinished = !previous.current.agent && !!agent;
    const finishedHere =
      (focus.current === "agent" && agentFinished) ||
      (focus.current === "folder" && !previous.current.folder && folder);
    previous.current = { agent: !!agent, folder };
    if (agentFinished) setMore(false);
    if (!finishedHere) return;
    focus.current = null;
    if (canStart) firstPrompt.current?.focus();
    else if (agent) openFolder.current?.focus();
  }, [!!agent, folder]);

  return (
    <div
      data-setup-guide
      className="pointer-events-auto mb-4 flex min-w-0 shrink-0 flex-col gap-5 px-2.5 text-[13px] leading-5 text-content"
    >
      <header>
        <div className="flex flex-wrap items-center justify-between gap-1">
          <h1 className="text-lg font-medium">Set up Clupiler</h1>
          <button type="button" className={`${quiet} -mx-1.5`} onClick={() => endOnboarding("skipped")}>
            Skip setup
          </button>
        </div>
        <p className="mt-1 text-balance text-content/70">
          Clupiler runs the coding agents on your computer, using the plans you already pay for.
        </p>
      </header>
      <section
        className={showAgents ? undefined : completed}
        onFocusCapture={() => { focus.current = "agent"; }}
        onBlurCapture={leaveStep}
      >
        <h2 className={showAgents ? "font-medium" : "sr-only"}>Get an agent ready</h2>
        <div aria-live="polite" aria-atomic="true" className={showAgents ? "sr-only" : "flex items-center gap-2"}>
          {summary ? <><Check className="size-4 text-accent" aria-hidden />{summary}</> : null}
        </div>
        {showAgents ? (
          <>
            {!installed.length ? (
              <p className="mt-1 text-content/70">
                {checking ? "Looking for agents…" : IS_WIN
                  ? "Install one agent, then check again."
                  : "Run one install command in a terminal, then check again."}
              </p>
            ) : null}
            <ul className="mt-2 flex flex-col gap-3">
              {installed.map((row) => (
                <li key={row.harness} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <HarnessIcon harness={row.harness} className="size-4" />
                  {harnessTitle(row.harness)}
                  <span className="text-[12px] text-content/70">
                    {row.blocked ? "Choose another account" : status[row.signIn]}
                  </span>
                  {!row.blocked && row.signIn !== "in" && supportsHarnessLogin(row.harness) ? (
                    <SignIn key={row.accountId} agent={row} main={primaryLogin === row} onChecked={changed} />
                  ) : null}
                  {!row.blocked && row.signIn === "out" && !supportsHarnessLogin(row.harness) ? (
                    <>
                      {!IS_WIN ? <span className="text-content/70">Run once to sign in</span> : null}
                      <AgentCommand harness={row.harness} signIn addToTerminal={addToTerminal} />
                    </>
                  ) : null}
                  {!row.blocked && row.signIn !== "out" && !safe.includes(row) ? (
                    <span className="text-content/70">Switching removes attachments.</span>
                  ) : null}
                  {!row.blocked && row.signIn !== "out" ? (
                    <button type="button" className={primaryChoice === row ? primary : quiet} onClick={() => {
                      choose(row.harness);
                      setMore(false);
                    }}>
                      Use {harnessTitle(row.harness)}
                    </button>
                  ) : null}
                </li>
              ))}
              {installs.map((id) => (
                <li key={id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <HarnessIcon harness={id} className="size-4" />
                  {harnessTitle(id)}
                  <AgentCommand harness={id} addToTerminal={addToTerminal} />
                </li>
              ))}
            </ul>
          </>
        ) : agent.signIn === "unknown" && supportsHarnessLogin(agent.harness) ? (
          <SignIn key={agent.harness + agent.accountId} agent={agent} main={false} onChecked={changed} />
        ) : null}
        <div className={showAgents ? "mt-2 flex flex-wrap items-center gap-2" : "contents"}>
          {showAgents ? (
            <button
              type="button"
              className={!agent && !primaryLogin && !primaryChoice ? primary : `${quiet} -ml-1.5`}
              aria-busy={checking}
              onClick={() => void check(true)}
            >
              Check again
            </button>
          ) : null}
          {agent || more || installs.length < missing.length ? (
            <button type="button" className={quiet} aria-expanded={more} onClick={() => setMore(!more)}>
              {more ? "Show less" : "More agents"}
            </button>
          ) : null}
          {failed ? <span role="alert">Couldn’t check agents. Try again.</span> : null}
        </div>
        {showAgents ? (
          <p className="mt-2 text-content/70">
            No plan? Use{" "}
            <button type="button" className={link} onClick={() => window.dispatchEvent(new Event(OPEN_MODEL_PROVIDERS_EVENT))}>
              an API key or a local model
            </button>
            . Another agent?{" "}
            <button type="button" className={link} onClick={() => window.dispatchEvent(new Event(OPEN_ADDED_AGENTS_EVENT))}>
              Add it yourself
            </button>
            .
          </p>
        ) : null}
      </section>
      <section
        onFocusCapture={() => { focus.current = "folder"; }}
        onBlurCapture={leaveStep}
      >
        <h2 className={folder ? "sr-only" : "font-medium"}>Open a project folder</h2>
        {!folder ? (
          <>
            <p className="mt-1 text-content/70">The agent works inside this folder.</p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                ref={openFolder}
                type="button"
                className={agent ? primary : `${quiet} -ml-1.5`}
                onClick={onPickProject}
              >
                Open folder…
              </button>
              <button
                type="button"
                className={quiet}
                onClick={() => window.dispatchEvent(new Event(OPEN_REMOTE_PROJECT_EVENT))}
              >
                On another machine…
              </button>
            </div>
          </>
        ) : (
          <div className={completed}>
            <Check className="size-4 text-accent" aria-hidden />
            <span title={cwd} className="min-w-0 truncate">{project}</span>
            <button type="button" className={quiet} onClick={onPickProject}>
              Change folder
            </button>
          </div>
        )}
      </section>
      {canStart ? <h2 className="font-medium">Send a first message</h2> : null}
      {canStart && starters ? createPortal(
        <div className="mt-2 flex flex-wrap items-center gap-1 px-2.5 pb-4 text-[12px]">
          <ul className="flex flex-wrap gap-1">
            {prompts.map(([label, text], index) => (
              <li key={label}>
                <button
                  ref={index === 0 ? firstPrompt : undefined}
                  type="button"
                  className={`${quiet} bg-content/5`}
                  onClick={() => onPrompt(text)}
                >
                  {label}
                </button>
              </li>
            ))}
          </ul>
          <button
            type="button"
            className={quiet}
            onClick={() => window.dispatchEvent(new CustomEvent(OPEN_CONNECTIONS_EVENT, { detail: "mobile-access" }))}
          >
            Connect your phone
          </button>
        </div>,
        starters,
      ) : null}
    </div>
  );
}
