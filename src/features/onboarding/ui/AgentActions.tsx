import { useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { loginHarness } from "../../../integrations/harness/core/auth";
import { CLI } from "../../../integrations/harness/core/availability";
import { copyText } from "../../../platform/tauri/clipboard";
import { IS_WIN } from "../../../platform/tauri/platform";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { recheckHealth } from "../../accountHealth/model/healthStore";
import { isAddedHarness } from "../../sessions/model/addedAgents";
import { harnessTitle, type HarnessId } from "../../sessions/model/session";
import { ReopenBrowserButton } from "../../sessions/ui/ReopenBrowserButton";
import type { AddToTerminal } from "../../terminal/ui/AddToTerminalButton";
import type { SetupAgent } from "../model/onboarding";

export const quiet = "rounded-md px-1.5 py-1 text-[12px] text-content/70 hover:bg-content/10 hover:text-content focus-visible:outline-2 focus-visible:outline-accent";
export const primary = "rounded-md bg-content px-3 py-1.5 text-[12px] font-medium text-background-base hover:bg-content/85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

export function SignIn({ agent, main, onChecked }: { agent: SetupAgent; main: boolean; onChecked: () => void }) {
  const { harness, accountId } = agent;
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState(false);
  const signIn = async () => {
    if (waiting) return;
    setWaiting(true);
    setError(false);
    try {
      await loginHarness(harness, accountId);
      await recheckHealth({ force: true, login: { harness, accountId } });
      onChecked();
    } catch {
      setError(true);
    } finally {
      setWaiting(false);
    }
  };
  return (
    <>
      <button
        type="button"
        aria-disabled={waiting}
        aria-label={`Sign in to ${harnessTitle(harness)}`}
        className={main ? primary : quiet}
        onClick={signIn}
      >
        {waiting ? "Waiting for browser…" : "Sign in"}
      </button>
      {waiting ? <ReopenBrowserButton harness={harness} accountId={accountId} /> : null}
      {error ? <span role="alert">Sign-in failed. Try again.</span> : null}
    </>
  );
}

export function AgentCommand({ harness, signIn = false, addToTerminal }: {
  harness: HarnessId;
  signIn?: boolean;
  addToTerminal: AddToTerminal | null;
}) {
  const [feedback, setFeedback] = useState("");
  // An added agent's setup is in Settings → More agents; no install page is known for it.
  if (isAddedHarness(harness)) {
    return null;
  }
  const cli = CLI[harness];
  const command = IS_WIN ? (signIn ? undefined : cli.windowsInstall) : signIn ? cli.signIn : cli.install;
  if (!command) {
    return (
      <a
        className={`${quiet} text-accent`}
        href={cli.page}
        onClick={(event) => {
          event.preventDefault();
          void openUrl(cli.page).catch(() => setFeedback("Couldn’t open the page."));
        }}
      >
        {feedback || `Open ${harnessTitle(harness)} guide`}
      </a>
    );
  }
  return (
    <div className="flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <code className="min-w-0 select-text text-[12px] text-content/85 [overflow-wrap:anywhere]">
        {command}
      </code>
      <SecondaryButton
        aria-label={`Copy ${harnessTitle(harness)} command`}
        onClick={() => void copyText(command).then(
          () => setFeedback("Copied"),
          () => setFeedback("Couldn’t copy. Select the command to copy it."),
        )}
      >
        Copy
      </SecondaryButton>
      {addToTerminal ? (
        <button
          type="button"
          className={quiet}
          onClick={() => void addToTerminal(command).catch(() => false).then((added) =>
            setFeedback(added ? "Press Return in the terminal to run it." : "Couldn’t open the terminal. Try Copy."),
          )}
        >
          Open in terminal
        </button>
      ) : null}
      {feedback ? <span className="text-[12px] text-content/70">{feedback}</span> : null}
    </div>
  );
}
