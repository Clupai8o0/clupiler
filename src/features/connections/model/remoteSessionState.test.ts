import { afterEach, describe, expect, it } from "vitest";
import { newSession, type Session } from "../../sessions/model/session";
import { shouldPersistSession } from "../../sessions/data/sessionStore";
import type { HostSession } from "./protocol";
import { setLocalEngineEnvironment } from "./localFolder";
import { mirrorRemoteIdentity, remoteSessionState } from "./remoteSessionState";

it("keeps a host transcript in normal session state under its local tab ID", () => {
  const shell = newSession("codex", "remote://env/home/me/repo");
  const snapshot = {
    projectId: "project",
    revision: 2,
    status: "idle",
    updatedAt: 1,
    session: {
      ...shell,
      id: "host-session",
      cwd: "/home/me/repo-worktrees/dev",
      title: "Fix the build",
      blocks: [
        { id: "turn", role: "user", text: "Fix it" },
        { id: "plan", role: "plan", text: "Build the fix" },
      ],
    },
  } as HostSession;
  const session = remoteSessionState(shell, snapshot, {
    key: shell.cwd,
    environmentId: "env",
    projectId: "project",
    cwd: "/home/me/repo",
  });
  expect(session).toMatchObject({
    id: shell.id,
    cwd: shell.cwd,
    worktreeCwd: "remote://env/home/me/repo-worktrees/dev",
    title: "Fix the build",
    blocks: snapshot.session.blocks,
  });
  expect(shouldPersistSession(session)).toBe(false);
});

describe("mirrorRemoteIdentity", () => {
  const project = { environmentId: "env" };
  const hosted = (shell: Session, accountId?: string) =>
    ({
      projectId: "project",
      revision: 1,
      status: "running",
      updatedAt: 1,
      accountId,
      session: {
        ...shell,
        id: "host-session",
        harness: "claude",
        model: "claude:opus",
        title: "Fix the build",
        busy: true,
        usageLimit: {},
        blocks: [{ id: "turn", role: "user", text: "Fix it" }],
      },
    }) as HostSession;
  afterEach(() => setLocalEngineEnvironment(undefined));

  it("tells the tab which agent, model, account and title the chat has, and nothing it could act on", () => {
    setLocalEngineEnvironment("env");
    const shell = newSession("codex", "remote://env/repo");
    const next = mirrorRemoteIdentity(shell, hosted(shell, "account-cx"), project);
    expect(next).toEqual({
      ...shell,
      harness: "claude",
      model: "claude:opus",
      title: "Fix the build",
      providerAccountId: "account-cx",
    });
    expect(shouldPersistSession(next)).toBe(false);
    // Snapshots stream in; one that says the same changes nothing.
    expect(mirrorRemoteIdentity(next, hosted(shell, "account-cx"), project)).toBe(next);
    expect(mirrorRemoteIdentity(shell, hosted(shell), project).providerAccountId).toBe("default");
  });

  it("does not take another machine's account for one of this Mac's", () => {
    const shell = newSession("codex", "remote://env/repo");
    const next = mirrorRemoteIdentity(shell, hosted(shell, "account-cx"), project);
    expect(next.harness).toBe("claude");
    expect(next.providerAccountId).toBe(shell.providerAccountId);
  });
});
