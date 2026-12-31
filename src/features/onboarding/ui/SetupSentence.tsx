import {
  Fragment, lazy, Suspense, useEffect, useLayoutEffect, useRef, useState,
  type CSSProperties, type KeyboardEvent,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { loginHarness } from "../../../integrations/harness/core/auth";
import { supportsHarnessLogin } from "../../../integrations/harness/core/authSupport";
import { hasProbedHarnessAvailability } from "../../../integrations/harness/core/availability";
import { basename } from "../../../platform/tauri/fs";
import { IS_MAC } from "../../../platform/tauri/platform";
import { LAYER } from "../../../shared/lib/layers";
import { recheckHealth } from "../../accountHealth/model/healthStore";
import { OPEN_CONNECTIONS_EVENT, OPEN_REMOTE_PROJECT_EVENT, useRemoteMachines } from "../../connections/model/connections";
import {
  cachedNotificationPermission, loadNotificationsEnabled, openNotificationSettings,
  probeNotificationPermission, requestNotificationPermission, saveNotificationsEnabled,
} from "../../notifications/model/notifications";
import { useConnectsAll } from "../../phones/model/usePhoneMachines";
import { looksLikeProject } from "../../projects/model/recents";
import { OPEN_MODEL_PROVIDERS_EVENT } from "../../providers/model/modelProviders";
import { isAddedHarness, OPEN_ADDED_AGENTS_EVENT } from "../../sessions/model/addedAgents";
import { preferredModelId } from "../../sessions/model/models";
import { loadProjectProviderSettings, setProjectFullAccess } from "../../sessions/model/projectProviders";
import { requestAddToChat } from "../../sessions/model/quoteDraft";
import { harnessSupportsAttachments, harnessTitle, type HarnessId, type RuntimeMode } from "../../sessions/model/session";
import { ReopenBrowserButton } from "../../sessions/ui/ReopenBrowserButton";
import { endOnboarding } from "../model/onboarding";
import { agentOrder, agentWord, buttonLabel, fill, parts, setupChoices, setupWords } from "../model/setupSentence";
import { INK, wrap } from "./poster";
import { usePoster } from "./usePoster";
import { useCheckOnFocus, useSetupAgents } from "./useSetupAgents";
import { useSetupPhones } from "./useSetupPhones";
import type { Command } from "./SetupTerminal";
import "./setupSentence.css";

const SetupTerminal = lazy(() => import("./SetupTerminal"));
const ConnectPhoneDialog = lazy(() => import("../../phones/ui/ConnectPhoneDialog")
  .then(module => ({ default: module.ConnectPhoneDialog })));

type Props = {
  open: boolean;
  sessionId: string;
  cwd: string;
  selected: HarnessId;
  accountId?: string;
  onPickProject: () => void;
  onRuntimeModeChange: (mode: RuntimeMode) => void;
  onChoose: (id: HarnessId, model: string) => void;
  onFocusComposer: () => void;
};

type Place = { at: number; far: number; order: HarnessId[]; agent?: HarnessId; picks: number[] };

export default function SetupSentence(props: Props) {
  // Settings and changes of active tab must leave the sentence where it was.
  const [place, setPlace] = useState<Place>({ at: 0, far: 0, order: [], picks: parts.map(() => 0) });
  // An install must finish even if a shortcut opens Settings behind its terminal.
  const [command, setCommand] = useState<Command>();
  return props.open || command
    ? createPortal(<Screen {...props} place={place} setPlace={setPlace} command={command} setCommand={setCommand} />, document.body)
    : null;
}

function trapTab(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== "Tab" || !event.currentTarget.contains(event.target as Node)) return;
  const scope = event.currentTarget.querySelector('[role="dialog"]') ?? event.currentTarget;
  const items = [...scope.querySelectorAll<HTMLElement>("button:not(:disabled), a[href], [tabindex='0'], textarea")];
  const index = items.indexOf(document.activeElement as HTMLElement);
  if (items.length && (index < 0 || scope !== event.currentTarget ||
    (event.shiftKey ? index === 0 : index === items.length - 1))) {
    event.preventDefault();
    event.stopPropagation();
    const start = index < 0 && event.shiftKey ? 0 : index;
    items[wrap(start + (event.shiftKey ? -1 : 1), items.length)].focus();
  }
}

function Screen({ place, setPlace, command, setCommand, sessionId, cwd, selected, accountId, onChoose,
  onPickProject, onRuntimeModeChange, onFocusComposer }: Props & {
  place: Place; setPlace: (next: Place) => void; command?: Command; setCommand: (next?: Command) => void;
}) {
  const { at, far } = place;
  const part = parts[at];
  const wall = !part;
  const home = far === parts.length;
  const stage = useRef<HTMLDivElement>(null);
  const dot = useRef<HTMLButtonElement>(null);
  const [calm, setCalm] = useState(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  const [permission, setPermission] = useState(cachedNotificationPermission);
  const [login, setLogin] = useState<{ harness: HarnessId; accountId: string; failed?: boolean }>();
  const [sweep, setSweep] = useState<{ next: number; style: CSSProperties; scale: number }>();
  const phone = useSetupPhones(part?.id === "phone", wall);
  const { machines } = useRemoteMachines(phone.pairing === "open");
  const connectsAll = useConnectsAll();
  const sheet = !!command || phone.pairing === "open";
  const busy = !!sweep || sheet;
  const { installed, missing, checking, failed, check, changed } = useSetupAgents(cwd, sessionId, selected, accountId);
  const looking = checking && !installed.length && !hasProbedHarnessAvailability() && !place.order.length;
  const order = looking ? [] : agentOrder(place.order, installed, missing, selected);
  const agent = place.agent && order.includes(place.agent) ? place.agent : order[0];
  const row = installed.find(item => item.harness === agent);
  const signing = login && agent === login.harness && row?.accountId === login.accountId;
  const waiting = signing && !login.failed;
  const loginFailed = signing && login.failed && row?.signIn !== "in";
  useCheckOnFocus(at === 0 && row?.signIn !== "in", check);
  const options = setupWords({
    agents: order.map(id => agentWord(id, harnessTitle(id), installed.find(item => item.harness === id), isAddedHarness(id), IS_MAC)),
    folder: looksLikeProject(cwd) ? basename(cwd) : null, mac: IS_MAC,
    permission, enabled: loadNotificationsEnabled(), phones: phone.phones, relay: phone.relay,
  });
  const picks = [Math.max(0, order.indexOf(agent)), ...place.picks.slice(1)];
  const words = options.map((list, i) => list[picks[i]]);
  const word = words[at];
  const starting = at === 4 && phone.pairing === "starting";
  const phoneFailed = at === 4 && word?.action === "Pair" && !!phone.error;
  const many = !wall && options[at].length > 1;
  const later = word && (!!word.action || word.disabled) && !looking && word.action !== "Later";
  const line = at === 0 && waiting ? "Finish in your browser. Clupiler never sees your password."
    : at === 0 && loginFailed ? "Sign-in failed. Try again."
    : phoneFailed ? `Pairing didn't start. ${phone.error}` : word?.line;
  const ready = words.every(item => fill[item.state] === 1);

  useLayoutEffect(() => {
    if (!checking && (agent !== place.agent || order.join() !== place.order.join())) {
      setPlace({ ...place, order, agent });
    }
  }, [checking, agent, order.join()]);

  useLayoutEffect(() => {
    const app = document.getElementById("root");
    if (!app) return;
    if (!IS_MAC) {
      // A new chat may try to focus its input. Keep the window buttons available.
      const keepFocus = (event: FocusEvent) => {
        if (event.target instanceof Element && event.target.closest("[data-session-composer]")) {
          stage.current?.querySelector<HTMLElement>(".reel, h1")?.focus({ preventScroll: true });
        }
      };
      app.addEventListener("focusin", keepFocus);
      return () => app.removeEventListener("focusin", keepFocus);
    }
    const previous = app.inert;
    app.inert = true;
    return () => { app.inert = previous; };
  }, []);

  useEffect(() => {
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    const change = () => setCalm(media.matches);
    media.addEventListener("change", change);
    const read = () => void probeNotificationPermission().then(setPermission);
    read();
    window.addEventListener("focus", read);
    return () => {
      window.removeEventListener("focus", read);
      media.removeEventListener("change", change);
    };
  }, []);

  const hadSheet = useRef(false);
  useLayoutEffect(() => {
    if (!sheet) {
      const target = hadSheet.current ? dot.current : stage.current?.querySelector<HTMLElement>(".reel, h1");
      target?.focus({ preventScroll: true });
      if (!hadSheet.current) stage.current!.parentElement!.scrollTop = 0;
    }
    hadSheet.current = sheet;
  }, [at, sheet]);

  const show = (next: number) => {
    setPlace({ ...place, order, agent, at: next, far: Math.max(far, next) });
    setSweep(undefined);
  };
  const go = (next: number, from = dot.current) => {
    if (busy || !from) return;
    if (calm) return show(next);
    const bounds = stage.current!.getBoundingClientRect();
    const b = from.getBoundingClientRect();
    const d = Math.max(24, Math.min(b.width, b.height));
    setSweep({ next, scale: Math.hypot(bounds.width, bounds.height) * 2.15 / d, style: {
      background: parts[next]?.bg ?? INK, width: d, height: d,
      left: b.left - bounds.left + (b.width - d) / 2, top: b.top - bounds.top + (b.height - d) / 2,
    } });
  };
  useLayoutEffect(() => {
    if (!sweep) return;
    const hole = stage.current!.querySelector<HTMLElement>(".hole")!;
    hole.getBoundingClientRect();
    hole.style.transform = `scale(${sweep.scale})`;
    const timer = setTimeout(() => show(sweep.next), 640);
    return () => clearTimeout(timer);
  }, [sweep]);

  const applyMode = ({ runtimeMode, fullAccess }: ReturnType<typeof setupChoices>) => {
    if (runtimeMode) onRuntimeModeChange(runtimeMode);
    if (fullAccess !== undefined) setProjectFullAccess(cwd, fullAccess);
  };
  const finish = (skipped: boolean) => {
    if (busy) return;
    const dropsFiles = agent && agent !== selected && !harnessSupportsAttachments(agent) &&
      !!document.querySelector(`[data-session-drop="${CSS.escape(sessionId)}"] [data-composer-attachments]`);
    const choice = setupChoices(words, far, skipped, !!dropsFiles);
    applyMode(choice);
    if (choice.harness) {
      const id = choice.harness;
      onChoose(id, loadProjectProviderSettings(cwd).models?.[id] ?? preferredModelId(id));
    }
    // Release inert before even an unchanged draft asks the composer for focus.
    flushSync(() => endOnboarding(skipped ? "skipped" : "finished"));
    if (choice.prompt) requestAddToChat(choice.prompt, "line", sessionId);
    onFocusComposer();
  };

  const signIn = async () => {
    if (!row || waiting) return;
    const { harness, accountId } = row;
    const attempt = { harness, accountId };
    setLogin(attempt);
    try {
      await loginHarness(harness, accountId);
      await recheckHealth({ force: true, login: attempt });
      changed();
      setLogin(current => current === attempt ? undefined : current);
    } catch {
      setLogin(current => current === attempt ? { ...attempt, failed: true } : current);
    }
  };
  const advance = () => go(home ? parts.length : at + 1);
  const press = () => {
    if (busy || word?.disabled || (at === 0 && waiting) || starting) return;
    if (wall) return finish(false);
    switch (word.action) {
      case "Set up":
        if (at === 0) window.dispatchEvent(new Event(OPEN_ADDED_AGENTS_EVENT));
        else window.dispatchEvent(new CustomEvent(OPEN_CONNECTIONS_EVENT, { detail: "mobile-access" }));
        break;
      case "Sign in":
      case "Install":
        if (word.action === "Sign in" && supportsHarnessLogin(agent)) void signIn();
        else if (!isAddedHarness(agent)) setCommand({ harness: agent, signIn: word.action === "Sign in" });
        break;
      case "Choose": onPickProject(); break;
      case "Allow":
        void requestNotificationPermission().then(next => {
          if (next === "granted") saveNotificationsEnabled(true);
          setPermission(next);
          changed();
        });
        break;
      case "Pair": void phone.pair(); break;
      default:
        // A paired phone can start work before the last step, so this can't wait for it.
        if (at === 2) applyMode(setupChoices(words, 3, true, false));
        if (at === 3 && picks[3] === 1) saveNotificationsEnabled(false);
        advance();
    }
  };
  const pick = (index: number) => {
    if (busy || picks[at] === index) return;
    picks[at] = index;
    setPlace({ ...place, agent: order[picks[0]], picks });
  };
  usePoster(stage, at, wall ? words : options[at], picks[at] ?? 0, calm, pick,
    () => at === 1 ? onPickProject() : press());

  const links = [];
  if (at === 0 && !looking) {
    if (waiting) {
      links.push(<ReopenBrowserButton key="browser" harness={agent} accountId={row?.accountId} />);
    } else {
      if (failed) links.push(<span role="alert" key="failed"><button onClick={() => void check(true)}>Couldn't check. Try again</button></span>);
      if (word.state === "unknown" && supportsHarnessLogin(agent)) {
        links.push(<button key="login" onClick={() => void signIn()}>Sign in</button>);
      }
      if (word.state !== "in" && !failed) {
        links.push(<button key="api" onClick={() => window.dispatchEvent(new Event(OPEN_MODEL_PROVIDERS_EVENT))}>Use an API key or a local model</button>);
        links.push(<button key="add" onClick={() => window.dispatchEvent(new Event(OPEN_ADDED_AGENTS_EVENT))}>Add another agent</button>);
      }
    }
  } else if (at === 1) {
    links.push(<button key="remote" onClick={() => window.dispatchEvent(new Event(OPEN_REMOTE_PROJECT_EVENT))}>On another computer…</button>);
  }
  if (later) links.push(<button key="later" onClick={advance}>Do this later</button>);

  const label = (i: number) => `Change ${parts[i].label.toLowerCase()}: ${words[i].name}`;
  const style = { "--bg": part?.bg ?? parts[0].bg, "--next": parts[at + 1]?.bg ?? INK,
    zIndex: LAYER.setup, top: IS_MAC ? 0 : 40 } as CSSProperties;
  return (
    <div className={`setup-sentence${wall ? " wall" : ""}`} data-setup-sentence data-part={part?.id ?? "wall"}
      style={style} onKeyDownCapture={trapTab}>
      {IS_MAC && <div className="drag" data-tauri-drag-region />}
      <div className="scroll">
        <div ref={stage} className="stage" inert={busy}>
          <canvas aria-hidden="true" />
          {wall ? <>
            <h1 className="para" tabIndex={-1}>{ready
              ? "All set. This is your whole setup. Press a word to change it."
              : "Nearly all set. Striped words can wait. Finish them here or in Settings."}</h1>
            {words.map((item, i) => <button key={parts[i].id} className="line" style={{ color: parts[i].bg }}
              data-word={item.name} data-state={item.state} aria-label={label(i)} onClick={() => go(i)} />)}
          </> : <>
            <p className="para">{parts.map((piece, i) => <Fragment key={piece.id}>
              {piece.before}{i === at ? <span aria-current="step">{word.name}</span>
                : i <= far ? <button aria-label={label(i)} onClick={event => go(i, event.currentTarget)}>{words[i].name}</button>
                : <i role="img" aria-label={`${piece.label}, still to do`} />}
            </Fragment>)}.</p>
            <button className="skip" onClick={() => finish(true)}>Skip setup</button>
            <div className="foot lead"><b>{part.lead}</b></div>
            <div className={many ? "reel" : "reel one"} tabIndex={0} role={many ? "spinbutton" : "button"}
              data-state={word.state} data-word={word.name} aria-label={part.label}
              aria-valuemin={many ? 1 : undefined} aria-valuemax={many ? options[at].length : undefined}
              aria-valuenow={many ? picks[at] + 1 : undefined} aria-valuetext={many ? word.name + ". " + line : undefined} />
            <div className="foot said">
              {part.tail && <b>{part.tail}</b>}
              <p aria-live="polite" role={phoneFailed || (at === 0 && loginFailed) ? "alert" : undefined}>
                {at === 3 && !picks[3] && permission === "denied"
                  ? <button onClick={() => void openNotificationSettings().catch(() => {})}>{line}</button> : line}
              </p>
              {!!links.length && <div className="links">{links}</div>}
            </div>
          </>}
          <button ref={dot} data-setup-go onClick={press} disabled={word?.disabled}
            aria-disabled={at === 0 && waiting || starting || undefined}
            className={`dot${!wall && !word.action && !word.disabled ? " next" : ""}${home || at === 5 ? " last" : ""}`}>
            {wall ? "Start" : at === 0 && waiting ? "Waiting…" : starting ? "Connecting…" : buttonLabel(word, home)}
          </button>
          {sweep && <div className="hole" style={sweep.style} />}
        </div>
      </div>
      <Suspense fallback={null}>
        {command && <SetupTerminal command={command} state={words[0].state} check={check} onClose={() => setCommand(undefined)} />}
        {phone.pairing === "open" && <ConnectPhoneDialog {...phone.dialog} computerName={IS_MAC ? "This Mac" : "This computer"}
          others={connectsAll && machines.some(machine => machine.id !== phone.dialog.machineId)} />}
      </Suspense>
    </div>
  );
}
