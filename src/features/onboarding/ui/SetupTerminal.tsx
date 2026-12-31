import { useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { CLI } from "../../../integrations/harness/core/availability";
import { copyText } from "../../../platform/tauri/clipboard";
import { IS_WIN } from "../../../platform/tauri/platform";
import { harnessTitle, type BuiltInHarness } from "../../sessions/model/session";
import { insertIntoTerminal } from "../../terminal/model/terminalInsert";
import { TerminalView } from "../../terminal/ui/TerminalView";
import type { Word } from "../model/setupSentence";

export type Command = { harness: BuiltInHarness; signIn: boolean };

type Props = {
  command: Command;
  state: Word["state"];
  check: (force: boolean) => void;
  onClose: () => void;
};

export default function SetupTerminal({ command: { harness, signIn }, state, check, onClose }: Props) {
  const [id] = useState(() => crypto.randomUUID());
  const [typed, setTyped] = useState<"yes" | "slow" | "no">();
  const [feedback, setFeedback] = useState("");
  const foreground = useRef(false);
  const shell = useRef<HTMLDivElement>(null);
  const done = useRef<HTMLButtonElement>(null);
  const cli = CLI[harness];
  const text = IS_WIN ? (signIn ? undefined : cli.windowsInstall) : signIn ? cli.signIn : cli.install;
  const terminal = !IS_WIN && !!text;
  const improved = signIn ? state === "in" : state !== "missing";
  const close = () => {
    onClose();
    check(true);
  };

  useEffect(() => {
    if (!terminal || !text) {
      done.current?.focus();
      return;
    }
    // Strict Mode replays this effect before the new shell has started.
    let closed = false;
    const slow = setTimeout(() => setTyped(current => current ?? "slow"), 5000);
    queueMicrotask(() => {
      if (closed) return;
      void insertIntoTerminal(id, text, "~").catch(() => false).then(done => {
        if (!closed) setTyped(done ? "yes" : "no");
      });
    });
    return () => { closed = true; clearTimeout(slow); };
  }, [id, text, terminal]);

  const dismiss = useRef(onClose);
  dismiss.current = onClose;
  useEffect(() => {
    if (!improved) return;
    const timer = setTimeout(() => dismiss.current(), 600);
    return () => clearTimeout(timer);
  }, [improved]);

  const name = harnessTitle(harness);
  return (
    <section className="sheet" role="dialog" aria-modal="true" aria-labelledby={id}
      onKeyDown={event => {
        if (event.key !== "Escape" || shell.current?.contains(event.target as Node)) return;
        event.stopPropagation();
        close();
      }}>
      <h2 id={id}>{signIn ? "Sign in to " : "Install "}{name}</h2>
      {terminal && <>
        <p aria-live="polite">{typed === "yes" ? "The command is typed for you. Press Return to run it."
          : typed ? "Couldn't type it. Copy it instead." : "Typing the command…"}</p>
        <div ref={shell} className="shell">
          <TerminalView id={id} cwd="~" active onMetaChange={patch => {
            if (patch.foreground === undefined) return;
            if (foreground.current && patch.foreground === null) check(true);
            foreground.current = !!patch.foreground;
          }} />
        </div>
      </>}
      {text && (!terminal || (typed && typed !== "yes")) && <code>{text}</code>}
      <div className="acts">
        {text ? (
          <button aria-label={`Copy ${name} command`} onClick={() => void copyText(text).then(
            () => setFeedback("Copied"), () => setFeedback("Couldn’t copy. Select the command to copy it."),
          )}>Copy</button>
        ) : (
          <a href={cli.page} onClick={event => {
            event.preventDefault();
            void openUrl(cli.page).catch(() => setFeedback("Couldn’t open the page."));
          }}>Open {name} guide</a>
        )}
        <button ref={done} className="main" onClick={close}>Done</button>
      </div>
      {feedback && <p role="status">{feedback}</p>}
    </section>
  );
}
