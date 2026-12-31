import { describe, expect, it, vi } from "vitest";
import type { HostCommand } from "../../connections/model/protocol";
import type { SessionSummary } from "../../sessions/data/sessionStore";
import type { Block, Session } from "../../sessions/model/session";
import { projectRuntime } from "../../sessions/runtime/appRuntimes";
import { flush, setup } from "../../sessions/runtime/sessionRuntime.testkit";
import {
  buildEntry, lookPaths, needsContent, phoneCommand, pickSessions, projectsFor, windowQueueError,
  type HubChat,
} from "./phoneHub";

const now = 1_800_000_000_000;
const cutoff = now - 14 * 86_400_000;
const client = "/Users/me/Documents/projects/Upwork/private";
const row: SessionSummary = {
  id: "chat", title: "Example", harness: "codex", cwd: "/work/example",
  runtimeMode: "supervised", model: "model", createdAt: cutoff, updatedAt: now,
};
const session: Session = {
  ...row, modelSettings: {},
  blocks: Array.from({ length: 65 }, (_, i) => ({ id: String(i), role: "user", text: "message" })),
};
const chat: HubChat = { row, session };

describe("Mac mirror", () => {
  it("uses the published cwd for rail duplicates so remote matches are exact", () => {
    const projects = projectsFor([buildEntry(chat, true)]);
    expect(lookPaths(["/pin", "/pin/"], projects)).toEqual(["/pin", row.cwd]);
    expect(lookPaths([row.cwd + "/"], projects)).toEqual([row.cwd]);
  });

  it("keeps old pins before the age and 200 chat cuts", () => {
    const chats = Array.from({ length: 201 }, (_, i) => ({
      row: { ...row, id: String(i), updatedAt: cutoff + i, pinned: i === 0 },
    }));
    const selected = pickSessions([...chats, { row: { ...row, archived: true } }], now);
    expect(selected).toHaveLength(200);
    expect(selected[0].row.id).toBe("0");
    expect(selected.at(-1)?.row.id).toBe("2");
    expect(pickSessions(chats.slice(0, 2), now + 1).map(c => c.row.id)).toEqual(["0", "1"]);
    const question = { row, session: { ...session, pendingQuestion: { requestId: 1, questions: [] } } };
    const pinned = chats.map(({ row }) => ({ row: { ...row, pinned: true } }));
    expect(pickSessions([...pinned, question], now)[0]).toBe(question);
  });

  it("takes client paths when a phone may see them, but never a remote shell", () => {
    const now = row.updatedAt;
    const picked = pickSessions([
      { row: { ...row, id: "a", cwd: client } },
      { row: { ...row, id: "b", worktreeCwd: client }, session: { ...session, cwd: client } },
      { row: { ...row, id: "c", cwd: "remote://lab/Documents/projects/upwork/x" } },
    ], now, true);
    expect(picked.map(chat => chat.row.id)).toEqual(["a", "b"]);
  });

  it("excludes remote shells and client paths in history, live chats and worktrees", () => {
    const hidden = [
      { row: { ...row, cwd: client } },
      { row: { ...row, worktreeCwd: client }, session },
      { row: { ...row, cwd: "remote://lab/remote" } },
      { row, session: { ...session, cwd: client } },
      { row, session: { ...session, worktreeCwd: "~/Documents/projects/x/../upwork/proj" } },
    ];
    expect(pickSessions(hidden, now)).toEqual([]);
    const entries = [buildEntry(chat, true), buildEntry({ row: { ...row, id: "two" } }, false)];
    expect(projectsFor(entries)).toEqual([
      { id: entries[0].summary.projectId, cwd: row.cwd, name: "example" },
    ]);
  });

  it("publishes the idle session fixture decoded by the phone, including explicit null run ids", async () => {
    const idle: Session = {
      ...session, blocks: [
        { id: "prompt", role: "user", text: "Run tests" },
        { id: "ask", role: "approval", text: "Allow?", approval: { requestId: 7, decided: "allow" } },
        { id: "reply", role: "assistant", text: "Tests passed" },
      ],
    };
    const entry = buildEntry({ row, session: idle }, true);
    expect(entry.summary.runId).toBeNull();
    expect(entry.content?.runId).toBeNull();
    await expect(JSON.stringify(entry, null, 2) + "\n").toMatchFileSnapshot(
      "../../../../phone/core/src/jvmTest/resources/mac-idle-session.json",
    );
  });

  it("sends a host snapshot of the tail with the live turn and pending input", () => {
    const live: HubChat = {
      ...chat, session: { ...session, pendingQuestion: { requestId: 1, questions: [] } },
      runtime: { revision: 4, phase: "running", turn: { seq: 8 } },
    };
    const entry = buildEntry(live, true);
    expect(entry.summary).toMatchObject({
      id: "chat", harness: "codex", updatedAt: now, needsInput: true, status: "running", runId: "turn-8",
    });
    expect(entry.content).toMatchObject({
      runId: "turn-8", status: "running", projectId: entry.summary.projectId,
      session: { id: "chat", blocks: session.blocks.slice(-60) },
    });
    expect(session.blocks).toHaveLength(65);
    expect(buildEntry({ row, session: { ...session, harness: "cursor", busy: true } }, true)
      .summary).toMatchObject({ harness: "cursor", status: "running" });
  });

  it("keeps pending input before the latest 60 blocks without duplicating recent asks", () => {
    const ask = { id: "ask", role: "approval" as const, text: "Allow?", approval: { requestId: 1 } };
    const done = { ...ask, id: "done", approval: { requestId: 0, decided: "deny" as const } };
    const recent = { ...ask, id: "new", approval: { requestId: 3 } };
    const pendingQuestion = { requestId: 2, questions: [] };
    const blocks = [done, ask, ...session.blocks, recent];
    const entry = buildEntry({ row, session: { ...session, pendingQuestion, blocks } }, true);
    expect(entry.content?.session.blocks.map(block => block.id))
      .toEqual([ask, ...blocks.slice(-60)].map(block => block.id));
    expect(entry.content?.session.pendingQuestion).toEqual(pendingQuestion);
    expect(entry.summary.needsInput).toBe(true);
  });

  it("keeps only earlier files, pictures and openable text outside fences", () => {
    const file = { id: "pdf", name: "a.pdf", size: 4, mimeType: "application/pdf", kind: "file" as const, path: "/a.pdf" };
    const folder = { ...file, id: "folder", mimeType: "inode/directory" };
    const image = { name: "shot.png", path: "/shot.png", mimeType: "image/png", size: 3 };
    const text = [
      "Read [the plan](<docs/my plan.pdf>) and ![shot](shot.png) on [the site](https://site/a(b)).",
      "````md", "[ignore](a.pdf)", "```", "https://hidden", "````",
      "  ~~~", "`hidden.ts`", "  ~~~",
      "Try http://example.org/a, _https://example.org/b_ or `src/file.ts:3`, `out/mock.html`, `http://localhost:5173`, `npm test`, `1.2.3`.",
      "```", "https://unfinished",
    ].join("\n");
    const blocks: Block[] = [
      { id: "tool", role: "tool", text: "https://tool", attachments: [{ ...file, data: "bytes", previewUrl: "blob:" }, folder] },
      { id: "shot", role: "image", text: "caption", image },
      { id: "answer", role: "assistant", text, startedAt: 1 },
      { id: "dir", role: "user", text: "folder", attachments: [folder] },
      { id: "hidden", role: "user", text: "https://hidden", internal: true, attachments: [file] },
      { id: "draft", role: "user", text: "https://draft", draft: true, attachments: [file] },
      { id: "live", role: "assistant", text: "https://live", streaming: true, attachments: [file] },
      ...session.blocks,
    ];
    expect(buildEntry({ row, session: { ...session, blocks } }, true).content!.session.earlier).toEqual([
      { id: "tool", role: "tool", text: "", attachments: [file] },
      { id: "shot", role: "image", text: "", image },
      { id: "answer", role: "assistant", text: [
        "[the plan](<docs/my plan.pdf>)", "![shot](shot.png)", "[the site](https://site/a(b))",
        "http://example.org/a", "https://example.org/b", "`out/mock.html`", "`http://localhost:5173`",
      ].join("\n") },
    ]);
    expect(buildEntry(chat, true).content!.session).not.toHaveProperty("earlier");
  });

  it("keeps the newest copy of each part and never repeats a published block", () => {
    const ask: Block = {
      id: "ask", role: "tool", text: "", approval: { requestId: 1 },
      attachments: [{ id: "a", name: "a", size: 1, kind: "file", mimeType: "text/plain" }],
    };
    const first = { id: "first", role: "user" as const, text: "https://a https://b https://c" };
    const last = { id: "last", role: "assistant" as const, text: "https://b https://b" };
    const recent = { ...first, id: "recent", text: "See https://c" };
    const blocks = [first, ask, last, ...session.blocks.slice(-59), recent];
    const result = buildEntry({ row, session: { ...session, blocks } }, true).content!.session;
    expect(result.blocks).toEqual([ask, ...blocks.slice(-60)]);
    expect(result.earlier).toEqual([{ ...first, text: "https://a" }, { ...last, text: "https://b" }]);
  });

  it("lists what the phone does from each side of the chat", () => {
    const older = (blocks: Block[]) => buildEntry({ row, session: { ...session, blocks: [...blocks, ...session.blocks] } }, true)
      .content!.session.earlier?.map(block => block.text);
    // The assistant's file stays when a person mentions it later.
    expect(older([
      { id: "a", role: "assistant", text: "[Plan](docs/plan.pdf)" },
      { id: "b", role: "user", text: "Fix [Plan](docs/plan.pdf) and `out/a.html`, see [it](<https://a.org/x y>)\n```\nhttps://b.org\n```" },
    ])).toEqual(["[Plan](docs/plan.pdf)", "[it](<https://a.org/x y>)\nhttps://b.org"]);
    const links = [
      '[Plan](docs/plan.pdf "Final")', "[Plan](docs/plan.pdf 'v2 :)')", '[a](https://a.org/b(c) "x")', "[my plan](docs/my plan.pdf)",
      "[Guide](docs/v1(copy(final)).pdf)", "https://a.org/b(c(d)e)", "`out/plan.pdf#page=2`", "`out/plan.pdf:3`",
      "http://[::1]", "http://[::1]:80/{id}", "https://a.org/b[1]",
    ];
    expect(older([{ id: "a", role: "assistant", text: links.join("\n") }])).toEqual([links.join("\n")]);
    expect(older([{ id: "a", role: "assistant", text: "[see https://a.org/b] {https://c.org}." }])).toEqual(["https://a.org/b\nhttps://c.org"]);
  });

  it("reuses unchanged history as the answer streams and picks up a replaced block", () => {
    const old: Block = { id: "old", role: "user", text: "See https://one" };
    const publish = (block: Block, text: string) => {
      const tail: Block = { id: "live", role: "assistant", text, streaming: true };
      const blocks = [block, ...session.blocks, tail];
      return buildEntry({ row, session: { ...session, blocks } }, true).content!.session.earlier![0];
    };
    expect(publish(old, "Run")).toBe(publish(old, "Running"));
    expect(publish({ ...old, text: "See https://two" }, "Running")).toEqual({ ...old, text: "https://two" });
  });

  it("takes the newest 100 earlier blocks within 16 KiB of JSON, skipping oversized blocks", () => {
    const publish = (older: Block[]) => buildEntry({ row, session: { ...session, blocks: [...older, ...session.blocks] } }, true)
      .content!.session.earlier;
    const links = Array.from({ length: 101 }, (_, i) => ({
      id: `link-${i}`, role: "user" as const, text: `https://example.org/${i}`,
    }));
    expect(publish(links)).toEqual(links.slice(1));
    const big = links.slice(0, 2).map(block => ({ ...block, text: block.text + "é".repeat(4_200) }));
    const huge = { ...links[2], text: links[2].text + "x".repeat(16 * 1024) };
    expect(publish([...big, huge, links[3]])).toEqual([big[1], links[3]]);
  });

  it("marks idle shell work as waiting on the summary", () => {
    const active = {
      row,
      session: {
        ...session,
        jobs: [{ id: "j", description: "Build", kind: "shell" as const, startedAt: now }],
      },
    };
    const entry = buildEntry(active, true);
    expect(entry.summary).toMatchObject({ status: "idle", background: 1, waiting: true });
  });

  it("refreshes an idle chat on model start, partial expiry and end with no transcript change", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const run = { id: "a", startedAt: now, expiresAt: now + 1000, task: "review" as const, route: "cursor:gpt-6.3-astra" };
      const modelRuns = [run, { ...run, id: "b", expiresAt: now + 2000 }];
      const active = { row, session: { ...session, modelRuns } };
      expect(needsContent(active, buildEntry(chat, true), new Set())).toBe(true);
      const entry = buildEntry(active, true);
      expect(entry.summary).toMatchObject({ status: "idle", runId: null, background: 2 });
      expect(buildEntry(active, false).summary.background).toBe(2);
      expect(entry.content?.session.running).toHaveLength(2);
      expect(JSON.stringify(entry)).not.toContain(run.route);
      expect(needsContent(active, entry, new Set())).toBe(false);
      clock.mockReturnValue(run.expiresAt);
      expect(needsContent(active, entry, new Set())).toBe(true);
      const remaining = buildEntry(active, true);
      expect(remaining.summary.background).toBe(1);
      expect(remaining.content?.session.running).toEqual([
        { id: "b", name: "GPT-6.3 Astra", startedAt: now, kind: "agent", harness: "codex", task: "review" },
      ]);
      expect(needsContent(chat, remaining, new Set())).toBe(true);
      const stale = buildEntry({ ...active, saved: true }, true);
      expect(stale.summary).not.toHaveProperty("background");
      expect(stale.content?.session).not.toHaveProperty("modelRuns");
      expect(stale.content?.session).not.toHaveProperty("running");
    } finally {
      clock.mockRestore();
    }
  });

  it("includes content only for a new key, a changed key or a hub request", () => {
    const entry = buildEntry(chat, true);
    expect(needsContent(chat, undefined, new Set())).toBe(true);
    expect(needsContent(chat, entry, new Set())).toBe(false);
    expect(needsContent({ row }, entry, new Set(["chat"]))).toBe(true);
    expect(needsContent({ ...chat, row: { ...row, updatedAt: now + 1 } }, entry, new Set())).toBe(true);
    expect(needsContent({ ...chat, runtime: { phase: "idle", revision: 1 } }, entry, new Set())).toBe(true);
    expect(buildEntry(chat, false)).not.toHaveProperty("content");
  });
});

describe("phone commands", () => {
  const ids = { commandId: "abc", sessionId: "chat", requestId: 9, runId: "other" };
  it("edits and removes only the requested row without closing a different editor", () => {
    const h = setup();
    h.send("turn");
    h.send("a");
    h.send("b");
    h.runtime.dispatch({ type: "queue.editing", id: "a" });
    const target = { ...ids, messageId: "b" };
    const edit = phoneCommand({ ...target, type: "editQueued", text: " revised " })!;
    const remove = phoneCommand({ ...target, type: "removeQueued" })!;
    expect(edit).toEqual({ type: "queue.edit", id: "b", text: " revised " });
    expect(remove).toEqual({ type: "queue.remove", id: "b" });
    h.runtime.dispatch(edit);
    expect(h.runtime.snapshot()).toMatchObject({ editingId: "a", queue: [{ id: "a" }, { id: "b", text: " revised " }] });
    h.runtime.dispatch(remove);
    expect(h.runtime.snapshot()).toMatchObject({ editingId: "a", queue: [{ id: "a" }] });
  });

  it("checks the window's live queue before accepting phone changes", () => {
    const row = { id: "q", text: "old", attachments: [] };
    const edit = { type: "queue.edit", id: "q", text: " " } as const;
    for (const command of [edit, { type: "queue.remove", id: "q" } as const]) {
      expect(windowQueueError(command, [row], "q", false)).toBe("This message is being edited on the Mac");
      expect(windowQueueError(command, [row], undefined, true)).toBe("This message is already being sent");
      expect(windowQueueError(command, [], undefined, false)).toBe("This message was already sent or removed");
    }
    expect(windowQueueError(edit, [row], "other", false)).toBe("Invalid prompt");
    expect(windowQueueError(edit, [{ ...row, handoffCard: { from: "codex", to: "claude", brief: "go" } }],
      "other", false)).toBeUndefined();
    expect(windowQueueError(edit, [{ ...row, monoSessionCompletion: { sessionId: "s", title: "job", status: "failed" } }],
      undefined, false)).toBe("This message can't be edited");
  });

  it("moves up from the runtime's current position after earlier messages leave", () => {
    const h = setup();
    h.send("turn");
    for (const id of ["a", "b", "c", "d", "e", "f"]) h.send(id);
    const move = phoneCommand({ ...ids, type: "moveQueued", messageId: "e" })!;
    for (const id of ["a", "b"]) h.runtime.dispatch({ type: "queue.remove", id });
    h.runtime.dispatch(move);
    expect(h.ids()).toEqual(["c", "e", "d", "f"]);
  });

  it("moves and sends the original queue id through the runtime", async () => {
    const h = setup();
    h.send("first");
    h.turns[0].sink.accepted();
    h.send("a");
    h.send("b");
    const target = { sessionId: "chat", messageId: "b" };
    h.runtime.dispatch(phoneCommand({ ...target, commandId: "move", type: "moveQueued" })!);
    expect(h.ids()).toEqual(["b", "a"]);
    h.runtime.dispatch(phoneCommand({ ...target, commandId: "now", type: "sendQueued" })!);
    expect(h.ids()).toEqual(["a"]);
    expect(h.steers).toHaveLength(1);
    const published = () => buildEntry({ row, session: projectRuntime(session, h.runtime.snapshot()) }, true)
      .content!.session.queuedMessages?.map(m => m.id);
    expect(published()).toEqual(["b", "a"]);
    h.steers[0].resolve();
    await flush();
    expect(published()).toEqual(["a"]);
  });

  it.each([true, false])("keeps a selected message in place until confirmation (starting: %s)", async starting => {
    const h = setup();
    h.send("turn");
    if (!starting) h.turns[0].sink.accepted();
    for (const id of ["first", "selected", "later"]) h.send(id);
    const cmd = phoneCommand({ ...ids, type: "sendQueued", messageId: "selected" })!;
    expect(h.runtime.dispatch(cmd).accepted).toBe(true);
    const projected = () => projectRuntime(session, h.runtime.snapshot()).queuedMessages;
    expect(projected()?.map(m => m.id)).toEqual(["first", "selected", "later"]);
    expect(h.persist.mock.calls.at(-1)?.[0]).toMatchObject({
      queue: [{ id: "first" }, { id: "selected" }, { id: "later" }], unconfirmed: ["selected"],
    });
    expect(h.runtime.dispatch(cmd).accepted).toBe(false);
    expect(h.runtime.dispatch({ type: "queue.move", id: "selected", index: 0 }).accepted).toBe(false);
    h.runtime.dispatch({ type: "queue.move", id: "first", index: 1 });
    expect(projected()?.map(m => m.id)).toEqual(["selected", "first", "later"]);
    h.runtime.dispatch({ type: "queue.move", id: "first", index: 0 });
    if (starting) h.turns[0].sink.accepted();
    expect(h.steers).toHaveLength(1);
    h.steers[0].reject(new Error("Refused"));
    await flush();
    expect(projected()).toMatchObject([{ id: "first" }, { id: "selected", error: "Refused" }, { id: "later" }]);
    h.turns[0].resolve({ status: "completed" });
    await flush();
    expect(h.turns[1].request.id).toBe("first");
  });

  it("delivers Allow to the provider exactly once through a real SessionRuntime", () => {
    const h = setup();
    h.send("question");
    h.turns[0].sink.accepted();
    h.turns[0].sink.event({ type: "approval.requested", requestId: 9, title: "Run tests" });
    const command = phoneCommand({ type: "approve", ...ids, decision: "allow" })!;
    expect(h.runtime.dispatch(command).accepted).toBe(true);
    expect(h.runtime.dispatch(command).accepted).toBe(false);
    expect(h.port.respondApproval).toHaveBeenCalledExactlyOnceWith(9, "allow");
  });
  it("maps decisions and replies to runtime request ids", () => {
    for (const decision of ["allow", "deny"] as const) {
      expect(phoneCommand({ type: "approve", ...ids, decision })).toEqual({
        type: "approve", requestId: 9, decision,
      });
    }
    const reply = { kind: "answered", answers: { one: ["A"] } } as const satisfies
      Extract<HostCommand, { type: "answer" }>["reply"];
    expect(phoneCommand({ type: "answer", ...ids, reply })).toEqual({ type: "answer", requestId: 9, reply });
  });

  it("maps cancellation and text, and refuses other operations", () => {
    expect(phoneCommand({ type: "cancel", ...ids })).toEqual({ type: "stop" });
    expect(phoneCommand({ type: "send", ...ids, text: "Go", intent: "plan" })).toMatchObject({
      type: "send", message: { id: expect.any(String), text: "Go", attachments: [], intent: "plan" },
    });
    expect(phoneCommand({ type: "compact", ...ids })).toBeUndefined();
  });
});
