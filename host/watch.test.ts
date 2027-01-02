import { afterEach, describe, expect, it, vi } from "vitest";
import { getEventListeners } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostEngine } from "./engine";
import { HostStore } from "./store";
import type { HostProvider } from "./providers";
import { BACKGROUND_CONTINUE_PROMPT, BACKGROUND_STOPPED, CONTINUE_PROMPT } from "../src/features/sessions/model/inFlight";
import type { ProviderSessionWatcher, SendTurnInput } from "../src/integrations/harness/core/types";
import {
  hostInterruptedMessage,
  SESSION_WATCH_MAX_MS,
  type HostBoot,
  type SessionWatchParams,
} from "../src/features/connections/model/protocol";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  vi.useRealTimers();
});

function setup() {
  const directory = mkdtempSync(join(tmpdir(), "monocode-watch-test-"));
  const store = new HostStore(join(directory, "host.db"));
  const project = store.addProject(directory, "Watch");
  let turn!: SendTurnInput;
  let finish = () => {};
  const provider: HostProvider = {
    send: (input) => new Promise<void>((resolve) => { turn = input; finish = resolve; }),
    stop: async () => finish(), cancel: async () => finish(),
    bind: () => {}, approve: () => {}, answer: () => {},
  };
  const boot: HostBoot = { bootId: "watch-boot", startedAt: 10_000 };
  const engine = new HostEngine(store, { codex: provider }, boot);
  const create = (commandId = "create") => engine.command({
    type: "create", commandId, projectId: project.id,
    harness: "codex", model: "codex:test", runtimeMode: "supervised",
  }).sessionId;
  const signal = new AbortController().signal;
  const initial = () => engine.watch({ known: {}, timeoutMs: 0 }, signal);
  cleanups.push(async () => {
    await engine.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { engine, store, provider, create, signal, initial, turn: () => turn, finish: () => finish() };
}

describe("sessions.watch", () => {
  it("answers immediately for a missing list revision, another boot, and mismatched revisions", async () => {
    const s = setup();
    expect(await s.initial()).toEqual({ bootId: "watch-boot", listRevision: 1, changed: [], timedOut: false });
    const id = s.create();
    const current = await s.initial();
    expect(current.listRevision).toBe(2);
    expect(await s.engine.watch({ known: { [id]: 0, unknown: 2 }, listRevision: current.listRevision }, s.signal))
      .toMatchObject({ changed: [{ id, revision: 1 }, { id: "unknown", revision: -1 }], timedOut: false });
    expect(await s.engine.watch({ known: {}, listRevision: current.listRevision, bootId: "previous" }, s.signal))
      .toMatchObject({ bootId: "watch-boot", changed: [], timedOut: false });
  });

  it("wakes within 200 ms of send, on batched stream saves, and on settlement", async () => {
    const s = setup();
    const id = s.create();
    const current = await s.initial();
    const params = { known: { [id]: 1 }, listRevision: current.listRevision };
    const waiting = s.engine.watch(params, s.signal);
    expect(s.engine.pendingWatchCount).toBe(1);
    const started = performance.now();
    s.engine.command({ type: "send", commandId: "send", sessionId: id, text: "Work" });
    const sent = await waiting;
    expect(performance.now() - started).toBeLessThan(200);
    expect(sent.changed).toEqual([{ id, revision: s.store.session(id).revision }]);
    expect(sent.listRevision).toBeGreaterThan(current.listRevision);
    await vi.waitFor(() => expect(s.turn()).toBeDefined());
    const streamed = s.engine.watch({ known: { [id]: s.store.session(id).revision }, listRevision: sent.listRevision }, s.signal);
    const streamStart = performance.now();
    s.turn().onEvent({ type: "message.delta", id: "answer", text: "Output" });
    const flush = await streamed;
    expect(performance.now() - streamStart).toBeLessThan(200);
    expect(flush.listRevision).toBe(sent.listRevision);
    expect(flush.changed).toEqual([{ id, revision: s.store.session(id).revision }]);
    const settled = s.engine.watch({ known: {}, listRevision: flush.listRevision }, s.signal);
    s.finish();
    expect((await settled).listRevision).toBeGreaterThan(flush.listRevision);
  });

  it("wakes on create and delete, returning -1 for the deleted known session", async () => {
    const s = setup();
    const first = await s.initial();
    const creating = s.engine.watch({ known: {}, listRevision: first.listRevision }, s.signal);
    const id = s.create();
    const created = await creating;
    expect(created.listRevision).toBe(first.listRevision + 1);
    const deleting = s.engine.watch({ known: { [id]: 1 }, listRevision: created.listRevision }, s.signal);
    s.engine.deleteSession(id);
    expect(await deleting).toMatchObject({ listRevision: created.listRevision + 1, changed: [{ id, revision: -1 }] });
  });

  it.each([{ archived: true }, { archived: false }, { pinned: true }, { title: "Renamed" }])(
    "bumps the list for metadata %j", async (patch) => {
      const s = setup();
      const id = s.create();
      s.engine.updateSession(id, { archived: true });
      if (patch.archived === true) {
        s.engine.updateSession(id, { archived: false });
      }
      const current = await s.initial();
      const waiting = s.engine.watch({ known: {}, listRevision: current.listRevision }, s.signal);
      s.engine.updateSession(id, patch);
      expect((await waiting).listRevision).toBe(current.listRevision + 1);
    },
  );

  it("bumps the list for generated titles", async () => {
    const s = setup();
    const id = s.create();
    let finishTitle: ((value: { title: string; workItem: null }) => void) | undefined;
    s.provider.generateTitle = () => new Promise((resolve) => { finishTitle = resolve; });
    s.engine.command({ type: "send", commandId: "send", sessionId: id, text: "Work" });
    // Naming starts only after the turn's policy checks.
    await vi.waitFor(() => expect(finishTitle).toBeDefined());
    const current = await s.initial();
    const waiting = s.engine.watch({ known: {}, listRevision: current.listRevision }, s.signal);
    finishTitle!({ title: "Generated title", workItem: null });
    expect((await waiting).listRevision).toBe(current.listRevision + 1);
  });

  it("times out with no changes and clamps timeout values", async () => {
    const s = setup();
    const current = await s.initial();
    vi.useFakeTimers();
    const params = { known: {}, listRevision: current.listRevision };
    for (const timeoutMs of [undefined, SESSION_WATCH_MAX_MS + 1_000, 10, -1]) {
      const waiting = s.engine.watch({ ...params, timeoutMs }, s.signal);
      await vi.advanceTimersByTimeAsync(timeoutMs === undefined || timeoutMs > SESSION_WATCH_MAX_MS ? SESSION_WATCH_MAX_MS : Math.max(0, timeoutMs));
      expect(await waiting).toMatchObject({ timedOut: true, changed: [] });
      expect(s.engine.pendingWatchCount).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("cleans every listener and timer on abort, including a pre-aborted signal", async () => {
    const s = setup();
    const current = await s.initial();
    vi.useFakeTimers();
    const controller = new AbortController();
    const params = { known: {}, listRevision: current.listRevision };
    const waiting = s.engine.watch(params, controller.signal);
    const rejected = expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    expect(s.engine.pendingWatchCount).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    await rejected;
    expect(s.engine.pendingWatchCount).toBe(0);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    await expect(s.engine.watch(params, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("close ends all waiting watches and rejects new watches", async () => {
    const s = setup();
    const current = await s.initial();
    vi.useFakeTimers();
    const params = { known: {}, listRevision: current.listRevision };
    const waits = [s.engine.watch(params, s.signal), s.engine.watch(params, s.signal)];
    const rejected = waits.map((wait) => expect(wait).rejects.toThrow("Host is stopping"));
    await s.engine.close();
    await Promise.all(rejected);
    expect(s.engine.pendingWatchCount).toBe(0);
    expect(getEventListeners(s.signal, "abort")).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    await expect(s.engine.watch(params, s.signal)).rejects.toThrow("Host is stopping");
  });

  it("cleans listeners and timers after a change and keeps waiting on unrelated saves", async () => {
    const s = setup();
    const id = s.create();
    const current = await s.initial();
    vi.useFakeTimers();
    const waiting = s.engine.watch({ known: { [id]: 1 }, listRevision: current.listRevision }, s.signal);
    // A model change is shown in the list too, so it moves the list revision.
    s.engine.command({ type: "configure", commandId: "settings", sessionId: id,
      model: "codex:other", modelSettings: {}, runtimeMode: "supervised" });
    const configured = await waiting;
    expect(configured.changed).toEqual([{ id, revision: 2 }]);
    expect(configured.listRevision).toBeGreaterThan(current.listRevision);
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(s.signal, "abort")).toHaveLength(0);
    const controller = new AbortController();
    const listOnly = s.engine.watch({ known: {}, listRevision: configured.listRevision }, controller.signal);
    const rejected = expect(listOnly).rejects.toMatchObject({ name: "AbortError" });
    s.engine.updateSession(id, { title: s.store.session(id).session.title });
    expect(s.engine.pendingWatchCount).toBe(1);
    controller.abort();
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retains the graceful shutdown message without adding a restart interruption", async () => {
    const s = setup();
    const id = s.create();
    s.engine.command({ type: "send", commandId: "closing-send", sessionId: id, text: "Work" });
    await vi.waitFor(() => expect(s.turn()).toBeDefined());
    await s.engine.close("update");
    const recovered = new HostEngine(s.store, { codex: s.provider }, {
      bootId: "next", startedAt: 20_000, lastStop: { at: 15_000, reason: "update" },
    });
    expect(s.store.session(id).session.blocks.filter((block) => block.role === "system"))
      .toEqual([expect.objectContaining({ text: hostInterruptedMessage("update") })]);
    await recovered.close();
  });

  describe("a turn cut short by a clean stop", () => {
    const works = (s: ReturnType<typeof setup>) => s.turn().onEvent({ type: "message.delta", text: "On it." });
    async function cut(prepare: (s: ReturnType<typeof setup>, id: string) => void = works, intent?: "plan") {
      const s = setup();
      const lead = s.create("lead");
      const id = s.create();
      const made = s.store.session(id);
      s.store.save({ ...made, revision: made.revision + 1, session: { ...made.session, providerSessionId: "thread", startedBy: lead } },
        { type: "test" });
      s.engine.command({ type: "send", commandId: "cut-send", sessionId: id, text: "Work",
        ...(intent ? { intent } : {}) });
      await vi.waitFor(() => expect(s.turn()).toBeDefined());
      prepare(s, id);
      await s.engine.close();
      const next = new HostEngine(s.store, { codex: s.provider }, {
        bootId: "next", startedAt: 20_000, lastStop: { at: 15_000, reason: "stopped" },
      });
      cleanups.push(() => next.close());
      const prompts = () => s.store.session(id).session.blocks.filter((block) => block.role === "user" && !block.draft)
        .map((block) => block.text);
      return { s, id, lead, next, prompts };
    }

    it("goes on once the host serves, one time only, before the messages waiting behind it", async () => {
      const { s, id, next, prompts } = await cut((s, id) => {
        works(s);
        s.engine.command({ type: "send", commandId: "waiting", sessionId: id, text: "Then this" });
      });
      expect(s.store.session(id).status).toBe("interrupted");
      expect(prompts()).toEqual(["Work"]);
      next.continueCutOff();
      next.continueCutOff();
      expect(prompts()).toEqual(["Work", CONTINUE_PROMPT]);
      await vi.waitFor(() => expect(s.turn().text).toContain(CONTINUE_PROMPT));
      s.finish();
      await vi.waitFor(() => expect(prompts()).toEqual(["Work", CONTINUE_PROMPT, "Then this"]));
    });

    it("keeps waiting when the owner wrote first, stopped it, or archived it", async () => {
      const wrote = await cut();
      wrote.next.command({ type: "send", commandId: "own", sessionId: wrote.id, text: "Mine" });
      wrote.next.continueCutOff();
      expect(wrote.prompts()).toEqual(["Work", "Mine"]);
      const stopped = await cut((s, id) => {
        works(s);
        s.engine.command({ type: "cancel", commandId: "cancel", sessionId: id, runId: s.store.session(id).runId! });
      });
      stopped.next.continueCutOff();
      expect(stopped.prompts()).toEqual(["Work"]);
      const archived = await cut();
      const kept = archived.s.store.session(archived.id);
      archived.s.store.save({ ...kept, revision: kept.revision + 1, archived: true }, { type: "test" });
      archived.next.continueCutOff();
      expect(archived.prompts()).toEqual(["Work"]);
    });

    it("keeps a planning turn planning", async () => {
      const { s, next, prompts } = await cut(works, "plan");
      next.continueCutOff();
      expect(prompts()).toEqual(["Work", CONTINUE_PROMPT]);
      await vi.waitFor(() => expect(s.turn()).toMatchObject({ text: expect.stringContaining(CONTINUE_PROMPT), intent: "plan" }));
    });

    it("leaves a message the agent may never have got, and a turn that had already ended", async () => {
      const unheard = await cut(() => {});
      unheard.next.continueCutOff();
      expect(unheard.prompts()).toEqual(["Work"]);
      const ended = await cut((s) => {
        works(s);
        s.turn().onTurnResult?.({ status: "completed" });
      });
      ended.next.continueCutOff();
      expect(ended.prompts()).toEqual(["Work"]);
      const mark = await cut((s) => s.turn().onEvent({ type: "message.delta", text: "." }));
      expect(mark.s.store.session(mark.id).continueOnStart).toBeUndefined();
    });

    describe("with background work", () => {
      const job = { id: "job", kind: "shell" as const, description: "Build", startedAt: 1 };
      const say = (text: string) => ({ type: "message.delta" as const, text });
      /** A chat whose turn ended with a job still running. */
      async function idle(intent?: "plan", patch: object = {}) {
        const s = setup();
        let watcher!: ProviderSessionWatcher;
        s.provider.watchSession = (_, watch) => { watcher = watch; return () => {}; };
        const lead = s.create("lead");
        const id = s.create();
        const edit = (session: object, rest: object = {}) => {
          const made = s.store.session(id);
          s.store.save({ ...made, ...rest, revision: made.revision + 1, session: { ...made.session, ...session } }, { type: "test" });
        };
        edit({ providerSessionId: "thread", startedBy: lead });
        s.engine.command({ type: "send", commandId: "job-send", sessionId: id, text: "Work", ...(intent ? { intent } : {}) });
        await vi.waitFor(() => expect(s.turn()).toBeDefined());
        works(s);
        watcher.jobs([job]);
        s.finish();
        await vi.waitFor(() => expect(s.store.session(id).status).toBe("idle"));
        edit(patch);
        const blocks = () => s.store.session(id).session.blocks;
        return {
          s, id, edit, watcher: () => watcher, blocks,
          cards: () => s.store.session(lead).session.blocks.length,
          prompts: () => blocks().filter((block) => block.role === "user" && !block.draft).map((block) => block.text),
          restart: async () => {
            await s.engine.close();
            const next = new HostEngine(s.store, { codex: s.provider }, {
              bootId: "next", startedAt: 20_000, lastStop: { at: 15_000, reason: "stopped" },
            });
            cleanups.push(() => next.close());
            return next;
          },
        };
      }
      const waiting = { queuedMessages: [{ id: "later", text: "Then this", attachments: [] }] };

      it("says what stopped and checks on it at the next start, once, under the same intent", async () => {
        const t = await idle("plan");
        expect(t.cards()).toBe(1);
        const next = await t.restart();
        expect(t.s.store.session(t.id).status).toBe("idle");
        expect(t.blocks().at(-1)).toMatchObject({ role: "system", notice: "interrupt", text: `${BACKGROUND_STOPPED}: Build.` });
        next.continueCutOff();
        next.continueCutOff();
        expect(t.prompts()).toEqual(["Work", BACKGROUND_CONTINUE_PROMPT]);
        await vi.waitFor(() => expect(t.s.turn()).toMatchObject({
          text: expect.stringContaining(BACKGROUND_CONTINUE_PROMPT), intent: "plan" }));
        t.s.finish();
        await vi.waitFor(() => expect(t.s.store.session(t.id).status).toBe("idle"));
        // Its starter heard when the message ended, and a wake does not tell it again.
        expect(t.cards()).toBe(1);
      });

      it("keeps messages waiting that already waited for the owner", async () => {
        const t = await idle(undefined, { ...waiting, queueStatus: "paused", queueStopped: true });
        const next = await t.restart();
        next.continueCutOff();
        await vi.waitFor(() => expect(t.s.turn().text).toContain(BACKGROUND_CONTINUE_PROMPT));
        t.s.finish();
        await vi.waitFor(() => expect(t.s.store.session(t.id).status).toBe("idle"));
        expect(t.s.store.session(t.id).session).toMatchObject({ queueStatus: "paused", queueStopped: true });
        expect(t.prompts()).toEqual(["Work", BACKGROUND_CONTINUE_PROMPT]);
      });

      it("does not count messages that only wait for their own fix as held", async () => {
        const t = await idle(undefined, { queueStatus: "paused",
          queuedMessages: [{ ...waiting.queuedMessages[0], error: "Too long" }] });
        t.watcher().turnStarted("job")(say("The build passed."));
        await t.restart();
        expect(t.s.store.session(t.id).continueOnStart).toEqual({ wake: { held: false } });
      });

      it("leaves chats the owner stopped, wrote in, archived or that hit a limit", async () => {
        const wrote = await idle();
        const next = await wrote.restart();
        next.command({ type: "send", commandId: "own", sessionId: wrote.id, text: "Mine" });
        next.continueCutOff();
        expect(wrote.prompts()).toEqual(["Work", "Mine"]);
        const limited = await idle(undefined, { usageLimit: { resetsAt: 1 } });
        (await limited.restart()).continueCutOff();
        expect(limited.prompts()).toEqual(["Work"]);
        const archived = await idle();
        const later = await archived.restart();
        archived.edit({}, { archived: true });
        later.continueCutOff();
        expect(archived.prompts()).toEqual(["Work"]);
        const done = await idle();
        done.watcher().jobs([]);
        (await done.restart()).continueCutOff();
        expect(done.prompts()).toEqual(["Work"]);
      });

      it("goes on with a turn a job woke, then sends what was queued behind it", async () => {
        const t = await idle("plan");
        t.watcher().turnStarted("job")(say("The build passed."));
        t.s.engine.command({ type: "send", commandId: "behind", sessionId: t.id, text: "Then this" });
        const next = await t.restart();
        expect(t.s.store.session(t.id)).toMatchObject({ status: "interrupted", continueOnStart: { intent: "plan", wake: { held: false } } });
        next.continueCutOff();
        expect(t.prompts()).toEqual(["Work", CONTINUE_PROMPT]);
        await vi.waitFor(() => expect(t.s.turn()).toMatchObject({ text: expect.stringContaining(CONTINUE_PROMPT), intent: "plan" }));
        t.s.finish();
        await vi.waitFor(() => expect(t.prompts()).toEqual(["Work", CONTINUE_PROMPT, "Then this"]));
        expect(t.cards()).toBe(1);
      });

      it("goes on with a turn held open for a job's question, and then hands back", async () => {
        const t = await idle();
        t.s.engine.command({ type: "send", commandId: "more", sessionId: t.id, text: "More" });
        await vi.waitFor(() => expect(t.s.turn().text).toContain("More"));
        t.s.turn().onEvent({ type: "approval.requested", requestId: 7, title: "Run it" } as never);
        t.s.finish();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(t.s.store.session(t.id).status).toBe("running");
        const next = await t.restart();
        expect(t.s.store.session(t.id).continueOnStart).toEqual({});
        expect(t.cards()).toBe(1);
        next.continueCutOff();
        expect(t.prompts()).toEqual(["Work", "More", CONTINUE_PROMPT]);
        await vi.waitFor(() => expect(t.s.turn().text).toContain(CONTINUE_PROMPT));
        t.s.finish();
        await vi.waitFor(() => expect(t.cards()).toBe(2));
      });

      it("keeps planning after a later message that never reached the agent", async () => {
        const t = await idle("plan");
        const send = t.s.provider.send;
        t.s.provider.send = async () => { throw new Error("Could not start"); };
        t.s.engine.command({ type: "send", commandId: "lost", sessionId: t.id, text: "Now build" });
        await vi.waitFor(() => expect(t.s.store.session(t.id).status).toBe("idle"));
        // Claude reports a failed turn, and then ends the send without an error.
        t.s.provider.send = async (input) => { input.onTurnResult?.({ status: "failed", error: "No write" }); };
        t.s.engine.command({ type: "send", commandId: "lost-2", sessionId: t.id, text: "Now build" });
        await vi.waitFor(() => expect(t.prompts()).toHaveLength(3));
        await vi.waitFor(() => expect(t.s.store.session(t.id).status).toBe("idle"));
        // OpenCode only says so in the chat.
        t.s.provider.send = async (input) => { input.onEvent({ type: "session.error", message: "No write" }); };
        t.s.engine.command({ type: "send", commandId: "lost-3", sessionId: t.id, text: "Now build" });
        await vi.waitFor(() => expect(t.prompts()).toHaveLength(4));
        await vi.waitFor(() => expect(t.s.store.session(t.id).status).toBe("idle"));
        t.s.provider.send = send;
        await t.restart();
        expect(t.s.store.session(t.id).continueOnStart).toEqual({ intent: "plan", wake: { held: false } });
      });

      it("leaves a turn the owner stopped, though an outside model's report is still open and a draft was saved", async () => {
        const t = await idle();
        t.s.engine.command({ type: "send", commandId: "more", sessionId: t.id, text: "More" });
        await vi.waitFor(() => expect(t.s.turn().text).toContain("More"));
        t.s.engine.reportRun(t.id, { action: "start", id: "run", route: "codex" });
        t.s.engine.command({ type: "cancel", commandId: "stop", sessionId: t.id, runId: t.s.store.session(t.id).runId! });
        await vi.waitFor(() => expect(t.s.store.session(t.id).status).toBe("idle"));
        t.edit({ blocks: [...t.blocks(), { id: "draft", role: "user", text: "Maybe", draft: true }] });
        expect(t.s.engine.hasBackgroundWork(t.id)).toBe(true);
        (await t.restart()).continueCutOff();
        expect(t.prompts()).toEqual(["Work", "More"]);
        const idled = await idle();
        idled.s.engine.reportRun(idled.id, { action: "start", id: "run", route: "codex" });
        await idled.s.engine.stopSession(idled.id);
        (await idled.restart()).continueCutOff();
        expect(idled.prompts()).toEqual(["Work"]);
      });

      it("leaves a woken turn that ended just before the stop, and a chat stopped before it goes on", async () => {
        const t = await idle();
        const emit = t.watcher().turnStarted("job");
        t.watcher().jobs([]);
        emit(say("The build passed."));
        t.watcher().turnEnded({ status: "completed" });
        await t.restart();
        expect(t.s.store.session(t.id).continueOnStart).toBeUndefined();
        const stopped = await idle();
        const next = await stopped.restart();
        await next.stopSession(stopped.id);
        expect(stopped.s.store.session(stopped.id).continueOnStart).toBeUndefined();
        next.continueCutOff();
        expect(stopped.prompts()).toEqual(["Work"]);
      });

      it("marks idle chats before it waits for a slow agent", async () => {
        const t = await idle();
        const other = t.s.create("busy");
        t.s.engine.command({ type: "send", commandId: "busy-send", sessionId: other, text: "Busy" });
        await vi.waitFor(() => expect(t.s.turn().text).toContain("Busy"));
        const closing = t.s.engine.close();
        expect(t.s.store.session(t.id).continueOnStart).toEqual({ wake: { held: false } });
        await closing;
      });

      it("leaves a failed message that only a woken turn kept open", async () => {
        const t = await idle();
        t.s.provider.send = async () => { throw new Error("Could not start"); };
        t.watcher().jobs([{ ...job, id: "two" }]);
        t.s.engine.command({ type: "send", commandId: "lost", sessionId: t.id, text: "More" });
        t.watcher().turnStarted("job")(say("The build passed."));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(t.s.store.session(t.id).status).toBe("running");
        await t.restart();
        expect(t.s.store.session(t.id)).toMatchObject({ status: "interrupted" });
        expect(t.s.store.session(t.id).continueOnStart).toBeUndefined();
      });

      it("keeps the mark when the job asks something while the host stops, and closes past a chat it cannot save", async () => {
        const t = await idle();
        const other = t.s.create("busy");
        t.s.engine.command({ type: "send", commandId: "busy-send", sessionId: other, text: "Busy" });
        await vi.waitFor(() => expect(t.s.turn().text).toContain("Busy"));
        const closing = t.s.engine.close();
        t.watcher().turnStarted("follow-up", 9);
        await closing;
        expect(t.s.store.session(t.id).continueOnStart).toEqual({ wake: { held: false } });
        expect(t.s.engine.sync(t.id)).not.toHaveProperty("value.session.running");
        const broken = await idle();
        const save = broken.s.store.save.bind(broken.s.store);
        vi.spyOn(broken.s.store, "save").mockImplementation((value, event) => {
          if ((event as { type: string }).type.startsWith("background")) throw new Error("disk full");
          return save(value, event);
        });
        vi.spyOn(console, "error").mockImplementation(() => {});
        await expect(broken.s.engine.close()).resolves.toBeUndefined();
        vi.restoreAllMocks();
      });

      it("keeps those rules when the continued turn is cut off too", async () => {
        const t = await idle("plan", { ...waiting, queueStatus: "paused", queueStopped: true });
        const next = await t.restart();
        next.continueCutOff();
        await vi.waitFor(() => expect(t.s.turn().text).toContain(BACKGROUND_CONTINUE_PROMPT));
        works(t.s);
        await next.close();
        expect(t.s.store.session(t.id).continueOnStart).toEqual({ intent: "plan", wake: { held: true } });
        expect(t.cards()).toBe(1);
      });
    });

    it("leaves a message that a woken turn joined before it went out", async () => {
      const s = setup();
      let watcher!: ProviderSessionWatcher;
      s.provider.watchSession = (_, watch) => { watcher = watch; return () => {}; };
      const made = s.store.session(s.create());
      s.store.save({ ...made, revision: made.revision + 1, session: { ...made.session, providerSessionId: "thread" } },
        { type: "test" });
      const id = made.session.id;
      s.engine.command({ type: "send", commandId: "joined-send", sessionId: id, text: "Work" });
      await vi.waitFor(() => expect(s.turn()).toBeDefined());
      watcher.turnStarted("job")({ type: "message.delta", text: "The build passed." });
      await s.engine.close();
      expect(s.store.session(id)).toMatchObject({ status: "interrupted" });
      expect(s.store.session(id).continueOnStart).toBeUndefined();
    });

    it("hands back to the chat that started it once it has really finished", async () => {
      const { s, lead, next } = await cut();
      const cards = () => s.store.session(lead).session.blocks.length;
      expect(cards()).toBe(0);
      next.continueCutOff();
      await vi.waitFor(() => expect(s.turn().text).toContain(CONTINUE_PROMPT));
      s.finish();
      await vi.waitFor(() => expect(cards()).toBe(1));
    });

    it("says so in the chat when the message cannot go out", async () => {
      const { s, id, next } = await cut();
      vi.spyOn(next, "command").mockImplementation(() => { throw new Error("no agent"); });
      next.continueCutOff();
      const value = s.store.session(id);
      expect(value.session.blocks.at(-1)).toMatchObject({ role: "system", notice: "error",
        text: expect.stringContaining("Could not continue this turn by itself") });
      expect(value.continueOnStart).toBeUndefined();
    });
  });

  it.each([null, [], { known: null }, { known: [] }, { known: { id: 1.5 } },
    { known: { ["x".repeat(129)]: 1 } }, { known: Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`id-${i}`, 1])) },
    { known: {}, listRevision: 1.1 }, { known: {}, timeoutMs: NaN },
  ])("rejects invalid watch params %#", async (params) => {
    const s = setup();
    await expect(s.engine.watch(params as SessionWatchParams, s.signal)).rejects.toThrow("Invalid");
    expect(s.engine.pendingWatchCount).toBe(0);
  });

  it.each(["stopped", "update", "crashed", "rebooted", undefined] as const)("recovers running turns with reason %s exactly once", async (reason) => {
    const s = setup();
    const id = s.create();
    const value = s.store.session(id);
    s.store.save({ ...value, status: "running", revision: value.revision + 1 }, { type: "test" });
    const boot: HostBoot = { bootId: "recovery", startedAt: 20_000,
      ...(reason ? { lastStop: { at: null, reason } } : {}) };
    const recovered = new HostEngine(s.store, { codex: s.provider }, boot);
    const next = new HostEngine(s.store, { codex: s.provider }, boot);
    expect(s.store.session(id).session.blocks.filter((block) => block.role === "system"))
      .toEqual([expect.objectContaining({ text: hostInterruptedMessage(reason ?? "crashed") })]);
    await recovered.close();
    await next.close();
  });
});
