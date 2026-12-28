import { describe, expect, it } from "vitest";
import {
  EMPTY_OPERATOR_POLICY,
  operatorProject,
  operatorProjectClient,
  operatorModelRoles,
  operatorProjectOn,
  operatorReach,
  operatorVerifyCommand,
  parseOperatorPolicy,
  reachableProjects,
  withCanonicalPaths,
  withProjectAccess,
  withProjectRule,
  type OperatorPolicy,
} from "./operatorPolicy";

const policy: OperatorPolicy = {
  version: 1,
  clientFolders: ["/a/client"],
  projects: {
    "/a/personal-client": { client: true },
    "/a/client/exception": { client: false },
    "/a/off": { operator: false },
  },
};

describe("operator policy", () => {
  it.each([
    ["/a/client", true],
    ["/a/client/nested/project", true],
    ["/a/clientele", false],
    ["/a/personal-client", true],
    ["/a/client/exception", false],
  ])("classifies %s as client=%s", (path, client) => {
    expect(operatorProject(policy, path)).toMatchObject({ path, client });
  });

  it("defaults Operator on and carries the project's verification command", () => {
    const next = withProjectRule(policy, "/a/personal", {
      verifyCommand: "npm test",
    });
    expect(operatorProject(next, "/a/personal/")).toEqual({
      path: "/a/personal/",
      name: "personal",
      client: false,
      operator: true,
      verifyCommand: "npm test",
    });
    expect(operatorProject(policy, "/a/off").operator).toBe(false);
  });

  it.each([
    ["/a/off", "/a/client", "source-off", "Operator is off in off."],
    [
      "/a/client",
      "/a/off",
      "source-client",
      "client is a client project, so this session can only reach sessions in client.",
    ],
    ["/a/personal", "/a/off", "target-off", "Operator is off in off."],
    [
      "/a/personal",
      "/a/client",
      "target-client",
      "That session is in a client project (client), which other projects cannot reach.",
    ],
  ])("checks reach from %s to %s", (source, target, code, message) => {
    expect(operatorReach(policy, source, target)).toEqual({ code, message });
  });

  it("checks off before client on each side", () => {
    const both = withProjectRule(policy, "/a/client", { operator: false });
    expect(operatorReach(both, "/a/client", "/a/off")?.code).toBe("source-off");
    expect(operatorReach(both, "/a/personal", "/a/client")?.code).toBe(
      "target-off",
    );
  });

  it.each(["/a/client", "/a/off"])(
    "always reaches the same project %s",
    (path) => {
      expect(operatorReach(policy, path, `${path}/`)).toBeNull();
    },
  );

  it("compares Windows project and client-folder paths by their keys", () => {
    const windows = { ...policy, clientFolders: ["C:\\Client"] };
    expect(operatorProject(windows, "c:/client/nested").client).toBe(true);
    expect(
      operatorReach(windows, "C:\\Client\\App", "c:/client/app/"),
    ).toBeNull();
  });

  it("matches client folders and rules whatever the letter case", () => {
    expect(operatorProject(policy, "/A/Client/App").client).toBe(true);
    expect(operatorProject(policy, "/a/PERSONAL-client").client).toBe(true);
    expect(operatorProject(policy, "/a/Off").operator).toBe(false);
    expect(operatorReach(policy, "/a/one", "/A/CLIENT/app")?.code).toBe(
      "target-client",
    );
    // An exact key still wins over a case variant.
    // Two rules, as on a disk where these are two folders: each keeps its own.
    const both = {
      ...policy,
      projects: { ...policy.projects, "/a/Off": { client: true } },
    };
    expect(withProjectRule(both, "/a/Off", { client: undefined }).projects).toEqual(
      policy.projects,
    );
    expect(operatorProject(both, "/a/Off").operator).toBe(true);
    expect(operatorProject(both, "/a/off").operator).toBe(false);
  });

  it("allows personal projects to reach each other", () => {
    expect(operatorReach(policy, "/a/one", "/a/two")).toBeNull();
  });

  it("lists own first, deduplicates paths and retains reachable known order", () => {
    const projects = reachableProjects(policy, "/a/own", [
      "/a/two",
      "/a/client",
      "/a/own/",
      "/a/off",
      "/a/two/",
      "/a/one",
    ]);
    expect(projects.map(({ path }) => path)).toEqual([
      "/a/own",
      "/a/two",
      "/a/one",
    ]);
    expect(reachableProjects(policy, "/a/off", ["/a/one"])).toEqual([
      operatorProject(policy, "/a/off"),
    ]);
  });

  it.each([null, undefined, {}, { version: 1 }])(
    "defaults missing policy fields: %j",
    (raw) => {
      expect(parseOperatorPolicy(raw)).toEqual(EMPTY_OPERATOR_POLICY);
    },
  );

  it("drops extra fields, normalizes project keys and trims verification commands", () => {
    expect(
      parseOperatorPolicy({
        version: 1,
        clientFolders: ["/a/client"],
        ignored: true,
        projects: {
          "/a/project/": {
            client: false,
            operator: true,
            verifyCommand: "  npm test  ",
            ignored: 4,
          },
          "/a/empty": { verifyCommand: " " },
        },
      }),
    ).toEqual({
      version: 1,
      clientFolders: ["/a/client"],
      projects: {
        "/a/project": {
          client: false,
          operator: true,
          verifyCommand: "npm test",
        },
        "/a/empty": {},
      },
    });
  });

  it.each([
    false,
    1,
    "{}",
    [],
    { version: 2 },
    { version: null },
    { clientFolders: null },
    { clientFolders: [1] },
    { projects: [] },
    { projects: null },
    { projects: { a: null } },
    { projects: { a: [] } },
    { projects: { a: { client: "yes" } } },
    { projects: { a: { operator: 0 } } },
    { projects: { a: { verifyCommand: false } } },
    { projects: { a: { verifyCommand: "x".repeat(2001) } } },
  ])("refuses malformed policy: %j", (raw) => {
    expect(() => parseOperatorPolicy(raw)).toThrow(
      /^Operator policy is malformed: .+/,
    );
  });

  it("accepts a verification command at the length limit after trimming", () => {
    expect(
      parseOperatorPolicy({
        projects: { a: { verifyCommand: ` ${"x".repeat(2000)} ` } },
      }).projects.a.verifyCommand,
    ).toHaveLength(2000);
  });

  it("changes rules immutably, clears fields and removes the last field's rule", () => {
    const next = withProjectRule(policy, "/a/off/", { client: true });
    expect(next.projects["/a/off"]).toEqual({ operator: false, client: true });
    expect(policy.projects["/a/off"]).toEqual({ operator: false });
    expect(next).not.toBe(policy);
    expect(next.projects).not.toBe(policy.projects);
    const cleared = withProjectRule(next, "/a/off", { operator: undefined });
    expect(cleared.projects["/a/off"]).toEqual({ client: true });
    expect(
      withProjectRule(cleared, "/a/off", { client: undefined }).projects,
    ).not.toHaveProperty("/a/off");
    expect(withProjectRule(policy, "/a/missing", {})).toEqual(policy);
  });
});

describe("withCanonicalPaths", () => {
  const real = async (path: string) => path.replace(/^\/tmp(?=\/|$)/, "/private/tmp");

  it("adds each folder and rule at its real location", async () => {
    const expanded = await withCanonicalPaths(
      {
        version: 1,
        clientFolders: ["/tmp/clients"],
        projects: { "/tmp/off": { operator: false } },
      },
      real,
    );
    expect(operatorProject(expanded, "/private/tmp/clients/x").client).toBe(true);
    expect(operatorProject(expanded, "/private/tmp/off").operator).toBe(false);
    expect(operatorProject(expanded, "/tmp/off").operator).toBe(false);
  });

  it("keeps an explicit rule over a resolved twin", async () => {
    const expanded = await withCanonicalPaths(
      {
        version: 1,
        clientFolders: [],
        projects: {
          "/tmp/app": { client: true },
          "/private/tmp/app": { client: false },
        },
      },
      real,
    );
    expect(operatorProject(expanded, "/private/tmp/app").client).toBe(false);
    expect(operatorProject(expanded, "/tmp/app").client).toBe(true);
  });

  it("keeps the original path when resolving fails, and expands once", async () => {
    let calls = 0;
    const failing = async (path: string) => {
      calls += 1;
      if (path === "/gone") throw new Error("missing");
      return real(path);
    };
    const expanded = await withCanonicalPaths(
      { version: 1, clientFolders: ["/gone", "/tmp/c"], projects: {} },
      failing,
    );
    expect(expanded.clientFolders).toEqual(["/gone", "/tmp/c", "/private/tmp/c"]);
    const before = calls;
    expect(await withCanonicalPaths(expanded, failing)).toBe(expanded);
    expect(calls).toBe(before);
  });
});

describe("links to one folder", () => {
  const disk = async (path: string) => (/^\/(a|z)$/.test(path) ? "/real" : path === "/REAL" ? "/real" : path);

  it("makes the folder private when any of them is, whatever their order", async () => {
    const checks = { verifyCommand: "make" };
    for (const projects of [
      { "/z": { client: true }, "/a": checks },
      { "/a": checks, "/z": { client: true } },
    ]) {
      const followed = await withCanonicalPaths({ version: 1, clientFolders: [], projects }, disk);
      expect(operatorProject(followed, "/real").client).toBe(true);
    }
  });

  it("makes it private when the folder's own rule says nothing about that", async () => {
    const at = async (own: OperatorPolicy["projects"][string]) =>
      operatorProject(
        await withCanonicalPaths({ version: 1, clientFolders: [], projects: { "/a": { client: true }, "/real": own } }, disk),
        "/real",
      );
    expect(await at({ verifyCommand: "make" })).toMatchObject({ client: true, verifyCommand: "make" });
    expect((await at({ client: false })).client).toBe(false);
  });

  it("opens a private folder only by the folder's own rule, in any letter case", async () => {
    const at = async (key: string) =>
      operatorProject(
        await withCanonicalPaths({ version: 1, clientFolders: ["/real"], projects: { [key]: { client: false } } }, disk),
        "/real",
      ).client;
    expect([await at("/a"), await at("/REAL"), await at("/real")]).toEqual([true, false, false]);
  });
});

describe("operatorVerifyCommand", () => {
  const real = (path: string) => path.replace(/^\/alias(?=\/|$)/, "/real");

  it("follows Rust: the rule at the path wins, even without a command", async () => {
    const rules: OperatorPolicy = {
      version: 1,
      clientFolders: [],
      projects: { "/alias": { client: true }, "/real": { verifyCommand: "npm test" } },
    };
    expect(await operatorVerifyCommand(rules, "/alias", real)).toBeUndefined();
    expect(await operatorVerifyCommand(rules, "/real", real)).toBe("npm test");
  });

  it("matches case, then the real location, and survives a failed lookup", async () => {
    const rules: OperatorPolicy = {
      version: 1,
      clientFolders: [],
      projects: { "/Work/App": { verifyCommand: "make" }, "/real": { verifyCommand: "npm test" } },
    };
    expect(await operatorVerifyCommand(rules, "/work/app", real)).toBe("make");
    expect(await operatorVerifyCommand(rules, "/alias", real)).toBe("npm test");
    const broken = async () => {
      throw new Error("missing");
    };
    expect(await operatorVerifyCommand(rules, "/gone", broken)).toBeUndefined();
  });

  it("tries keys in Rust's sorted order and drops Windows device prefixes", async () => {
    const folded: OperatorPolicy = {
      version: 1,
      clientFolders: [],
      projects: { "/repo": {}, "/Repo": { verifyCommand: "npm test" } },
    };
    // Rust's map is sorted, so "/Repo" comes before "/repo".
    expect(await operatorVerifyCommand(folded, "/REPO", (path) => path)).toBe("npm test");
    const device: OperatorPolicy = {
      version: 1,
      clientFolders: [],
      projects: { "C:/alias": { verifyCommand: "make" }, "\\\\?\\C:\\repo": {} },
    };
    const alias = (path: string) => path.replace(/^C:\/alias/i, "C:/repo");
    expect(await operatorVerifyCommand(device, "C:/repo", alias)).toBeUndefined();
    const unc: OperatorPolicy = {
      version: 1,
      clientFolders: [],
      projects: { "//Server/Share/Repo": { verifyCommand: "npm test" } },
    };
    expect(await operatorVerifyCommand(unc, "\\\\?\\UNC\\Server\\Share\\Repo\\", () => "/none")).toBe("npm test");
  });
});

describe("making a project private", () => {
  const asWritten = async (path: string) => path;
  const policy: OperatorPolicy = {
    version: 1,
    clientFolders: ["/work/clients"],
    projects: { "/code/App": { verifyCommand: "npm test" } },
  };

  it("sets and clears a rule for a project outside every private folder", async () => {
    const on = await withProjectAccess(policy, "/code/site", { private: true }, asWritten);
    expect(on.projects["/code/site"]).toEqual({ client: true });
    const off = await withProjectAccess(on, "/code/site", { private: false }, asWritten);
    expect(off.projects["/code/site"]).toBeUndefined();
  });

  it("opens up one project inside a private folder, then follows the folder again", async () => {
    const off = await withProjectAccess(policy, "/work/clients/acme", { private: false }, asWritten);
    expect(off.projects["/work/clients/acme"]).toEqual({ client: false });
    const on = await withProjectAccess(off, "/work/clients/acme", { private: true }, asWritten);
    expect(on.projects["/work/clients/acme"]).toBeUndefined();
    expect(operatorProject(on, "/work/clients/acme").client).toBe(true);
  });

  it("opens up the folder behind a link too, so both pages say the same", async () => {
    const linked = async (path: string) => path.replace("/tmp", "/work/clients");
    const off = await withProjectAccess(policy, "/tmp/acme", { private: false }, linked);
    expect(off.projects).toEqual({ ...policy.projects, "/work/clients/acme": { client: false } });
    expect(await operatorProjectClient(off, "/tmp/acme", linked)).toBe(false);
    expect(await operatorProjectClient(off, "/work/clients/acme", linked)).toBe(false);
    expect(await withProjectAccess(off, "/tmp/acme", { private: true }, linked)).toEqual(policy);
  });

  it("opens up a project inside a private folder that is itself a link", async () => {
    const linked = async (path: string) => path.replace(/^\/link/, "/real");
    const inside = { ...policy, clientFolders: ["/link"] };
    const off = await withProjectAccess(inside, "/link/acme", { private: false }, linked);
    expect(await operatorProjectClient(off, "/link/acme", linked)).toBe(false);
    expect(await operatorProjectClient(off, "/real/acme", linked)).toBe(false);
  });

  it("opens up a project kept under another letter case than its folder has", async () => {
    const disk = async (path: string) => (path.toLowerCase() === "/work/clients/acme" ? "/work/clients/Acme" : path);
    for (const projects of [{}, { "/work/clients/acme": { verifyCommand: "make" } }]) {
      const off = await withProjectAccess({ ...policy, projects }, "/work/clients/acme", { private: false }, disk);
      expect(await operatorProjectClient(off, "/work/clients/acme", disk)).toBe(false);
      expect(await operatorProjectClient(off, "/work/clients/Acme", disk)).toBe(false);
    }
  });

  it("says so when the linked folder's own rule would keep the project private", async () => {
    const linked = async (path: string) => path.replace("/tmp", "/code");
    const real = { ...policy, projects: { "/code/acme": { client: true } } };
    await expect(
      withProjectAccess(real, "/tmp/acme", { private: false }, linked),
    ).rejects.toThrow("the folder this project links to is private");
  });

  it("keeps the rest of a rule stored under another letter case", async () => {
    const on = await withProjectAccess(policy, "/code/app", { private: true }, asWritten);
    expect(operatorProject(on, "/code/app")).toMatchObject({
      client: true,
      verifyCommand: "npm test",
    });
    const off = await withProjectAccess(
      { ...policy, projects: { "/code/App": { client: true } } },
      "/code/app",
      { private: false },
      asWritten,
    );
    expect(operatorProject(off, "/code/app").client).toBe(false);
  });

  it("changes a rule where it is kept, whatever the path's letter case", async () => {
    const off = await withProjectAccess(
      { ...policy, projects: { "/code/App": { client: true, verifyCommand: "make" } } },
      "/code/app",
      { private: false },
      // The real folder is /code/App, however the path was typed.
      async (path) => (path === "/code/app" ? "/code/App" : path),
    );
    expect(off.projects).toEqual({ "/code/App": { verifyCommand: "make" } });
  });

  it("opens up a folder that has two rules, but never a second folder", async () => {
    const twice: OperatorPolicy = {
      ...policy,
      projects: { "/code/App": { client: true }, "/code/app": { client: true } },
    };
    // One folder: its real spelling is /code/App.
    const disk = async (path: string) => (path === "/code/app" ? "/code/App" : path);
    const one = await withProjectAccess(twice, "/code/app", { private: false }, disk);
    expect(await operatorProjectClient(one, "/code/app", disk)).toBe(false);
    // Two folders, on a disk where letter case matters.
    const off = await withProjectAccess(twice, "/code/app", { private: false }, asWritten);
    expect(operatorProject(off, "/code/app").client).toBe(false);
    expect(operatorProject(off, "/code/App").client).toBe(true);
  });
});

describe("rules on the folder a project links to", () => {
  // /link and /other both lead to /real.
  const real = async (path: string) => (path === "/link" || path === "/other" ? "/real" : path);
  const rules = (projects: OperatorPolicy["projects"]): OperatorPolicy => ({
    ...EMPTY_OPERATOR_POLICY,
    projects,
  });

  it("says chats can't run others when either the link or the real folder is off", async () => {
    expect(await operatorProjectOn(rules({ "/link": { operator: false } }), "/link", real)).toBe(false);
    expect(await operatorProjectOn(rules({ "/real": { operator: false } }), "/link", real)).toBe(false);
    expect(await operatorProjectOn(rules({ "/other": { operator: false } }), "/link", real)).toBe(false);
    expect(await operatorProjectOn(rules({ "/elsewhere": { operator: false } }), "/link", real)).toBe(true);
  });

  it.each([
    { verifyCommand: "npm test" },
    { operator: false },
    { models: { plan: [{ harness: "claude" as const, model: "claude:sonnet-5" }] } },
  ])("keeps a project private when its first rule of its own is %j", async (change) => {
    // Only a link to /real was made private; /real follows it, with or without a rule.
    const before = rules({ "/link": { client: true } });
    const isClient = (policy: OperatorPolicy) => operatorProjectClient(policy, "/real", real);
    expect(await isClient(before)).toBe(true);
    const after = await withProjectAccess(before, "/real", change, real);
    expect(after.projects["/real"]).toEqual(change);
    expect(await isClient(after)).toBe(true);
  });

  it("keeps the check command and the chat limit when a linked project is made private", async () => {
    const before = rules({ "/real": { verifyCommand: "make", operator: false } });
    const after = await withProjectAccess(before, "/link", { private: true }, real);
    expect(await operatorProjectClient(after, "/link", real)).toBe(true);
    expect(await operatorVerifyCommand(after, "/link", real)).toBe("make");
    expect(await operatorProjectOn(after, "/link", real)).toBe(false);
  });

  it("goes by the path as written when the folder can't be found", async () => {
    const lost = async () => Promise.reject(new Error("gone"));
    expect(await operatorProjectOn(rules({ "/link": { operator: false } }), "/link", lost)).toBe(false);
    expect(await operatorProjectOn(rules({ "/real": { operator: false } }), "/link", lost)).toBe(true);
  });

  it("switches on for good, and leaves rules that don't decide alone", async () => {
    const off = rules({ "/link": { operator: false }, "/real": { operator: false, client: true } });
    const on = await withProjectAccess(off, "/link", { operator: true }, real);
    expect(on.projects).toEqual({ "/real": { client: true } });
    expect(await operatorProjectOn(on, "/link", real)).toBe(true);

    // The real folder has its own rule, so the other link's never applies here.
    const other = rules({ "/other": { operator: false }, "/real": { operator: false, client: true } });
    expect((await withProjectAccess(other, "/link", { operator: true }, real)).projects).toEqual({
      "/other": { operator: false },
      "/real": { client: true },
    });
  });

  it("leaves a second folder alone when only letter case tells them apart", async () => {
    const same = async (path: string) => path;
    const twins = rules({ "/code/App": { operator: false }, "/code/app": { operator: false } });
    const on = await withProjectAccess(twins, "/code/app", { operator: true }, same);
    expect(await operatorProjectOn(on, "/code/app", same)).toBe(true);
    expect(await operatorProjectOn(on, "/code/App", same)).toBe(false);

    const checks = rules({ "/code/App": { verifyCommand: "make" }, "/code/app": { verifyCommand: "npm test" } });
    const cleared = await withProjectAccess(checks, "/code/app", { verifyCommand: "" }, same);
    expect(await operatorVerifyCommand(cleared, "/code/app", same)).toBeUndefined();
    expect(await operatorVerifyCommand(cleared, "/code/App", same)).toBe("make");

    const models = { plan: [{ harness: "claude" as const, model: "claude:sonnet-5" }] };
    const lists = rules({ "/code/App": { models }, "/code/app": { models: { ...models, build: models.plan } } });
    const usual = await withProjectAccess(lists, "/code/app", { models: undefined }, same);
    expect(operatorModelRoles(usual, "/code/app").project).toBeUndefined();
    expect(operatorModelRoles(usual, "/code/App").project).toEqual(models);

    // A link to one of them says nothing about the other.
    const toApp = async (path: string) => (path === "/link" ? "/code/app" : path);
    const linked = await withProjectAccess(twins, "/link", { operator: true }, toApp);
    expect(await operatorProjectOn(linked, "/link", toApp)).toBe(true);
    expect(await operatorProjectOn(linked, "/code/App", toApp)).toBe(false);
  });

  it("keeps the real folder's other links private when its own rule goes", async () => {
    const before = {
      ...rules({ "/link": { client: false }, "/real": { verifyCommand: "make" } }),
      clientFolders: ["/real"],
    };
    expect(await operatorProjectClient(before, "/link", real)).toBe(true);
    const after = await withProjectAccess(before, "/real", { verifyCommand: "" }, real);
    expect(await operatorProjectClient(after, "/link", real)).toBe(true);
    expect(await operatorVerifyCommand(after, "/real", real)).toBeUndefined();
  });

  it("switches one folder on when it has a rule under two spellings", async () => {
    const disk = async (path: string) => (path.toLowerCase() === "/code/app" ? "/code/App" : path);
    const twice = rules({ "/code/App": { operator: false }, "/code/app": { operator: false } });
    const on = await withProjectAccess(twice, "/code/app", { operator: true }, disk);
    expect(await operatorProjectOn(on, "/code/app", disk)).toBe(true);
    expect(await operatorProjectOn(on, "/code/App", disk)).toBe(true);
  });

  it("switches a linked project on without giving the folder its check command", async () => {
    const before = rules({ "/link": { verifyCommand: "npm test" }, "/real": { operator: false } });
    const on = await withProjectAccess(before, "/link", { operator: true }, real);
    expect(await operatorProjectOn(on, "/link", real)).toBe(true);
    expect(await operatorVerifyCommand(on, "/link", real)).toBe("npm test");
    expect(await operatorVerifyCommand(on, "/real", real)).toBeUndefined();
  });

  it("switches off only the project asked for", async () => {
    const off = await withProjectAccess(rules({ "/real": { client: true } }), "/link", { operator: false }, real);
    expect(off.projects).toEqual({ "/link": { operator: false }, "/real": { client: true } });
  });

  it("sets and clears a check command without touching the real folder's", async () => {
    const shared = rules({ "/other": { verifyCommand: "lint" }, "/real": { verifyCommand: "make", client: true } });
    const own = await withProjectAccess(shared, "/link", { verifyCommand: "npm test" }, real);
    expect(own.projects).toEqual({ ...shared.projects, "/link": { verifyCommand: "npm test" } });
    expect(await operatorVerifyCommand(own, "/link", real)).toBe("npm test");

    // Clearing gives no command, not the other folder's.
    for (const before of [own, shared]) {
      const cleared = await withProjectAccess(before, "/link", { verifyCommand: "" }, real);
      expect(await operatorVerifyCommand(cleared, "/link", real)).toBeUndefined();
      expect(cleared.projects).toMatchObject(shared.projects);
      expect(await operatorProjectClient(cleared, "/link", real)).toBe(true);
    }
  });

  it("changes one thing and nothing else, whatever rules the folder has", async () => {
    // Every mix of these rules on the folder, two links to it, and a folder
    // whose name differs only in letter case.
    const choices: (OperatorPolicy["projects"][string] | undefined)[] = [
      undefined,
      { client: true },
      { client: false },
      { operator: false },
      { verifyCommand: "make" },
      { client: true, operator: false, verifyCommand: "lint" },
    ];
    const seen = async (policy: OperatorPolicy, path: string) => ({
      private: await operatorProjectClient(policy, path, real),
      operator: await operatorProjectOn(policy, path, real),
      verifyCommand: (await operatorVerifyCommand(policy, path, real)) ?? "",
    });
    const changes = [
      { private: true }, { private: false }, { operator: true }, { operator: false },
      { verifyCommand: "test" }, { verifyCommand: "" },
      { models: { plan: [{ harness: "claude" as const, model: "claude:sonnet-5" }] } },
    ];
    const paths = ["/link", "/real", "/other"];
    // The walls read the rules with links followed, for both spellings of a path.
    const walled = async (policy: OperatorPolicy, path: string) => {
      const followed = await withCanonicalPaths(policy, real);
      return operatorProject(followed, path).client || operatorProject(followed, await real(path)).client;
    };
    let refused = 0;
    for (const inside of [[], ["/real"]])
    for (const link of choices) for (const other of choices) for (const own of choices)
    for (const twin of inside.length ? [undefined] : choices) {
      const before = {
        ...rules(Object.fromEntries(
          Object.entries({ "/other": other, "/link": link, "/real": own, "/LINK": twin })
            .filter((entry): entry is [string, NonNullable<typeof link>] => !!entry[1]),
        )),
        clientFolders: inside,
      };
      const all = new Map(await Promise.all(
        paths.map(async (path) => [path, await seen(before, path)] as const),
      ));
      for (const path of ["/link", "/real"]) {
        const was = all.get(path)!;
        for (const change of changes) {
          const after = await withProjectAccess(before, path, change, real).catch(() => null);
          if (!after) {
            // Only a private real folder can refuse, and only to be opened up.
            expect([path, change, own?.client ?? other?.client]).toEqual(["/link", { private: false }, true]);
            refused += 1;
            continue;
          }
          const { models: _, ...asked } = { models: undefined, ...change };
          expect(await seen(after, path), JSON.stringify([before.projects, path, change, after.projects]))
            .toEqual({ ...was, ...asked });
          const opened = "private" in change && !change.private;
          for (const beside of paths) {
            const now = await seen(after, beside);
            const told = JSON.stringify([before, path, change, after.projects, beside]);
            // No other path to the folder is opened up or switched on by accident,
            // and a project opened here is not still shown as private there.
            if (!opened && all.get(beside)!.private) expect(now.private, told).toBe(true);
            if (!("operator" in change) && !all.get(beside)!.operator) expect(now.operator, told).toBe(false);
            if (opened && beside === "/real") expect(now.private, told).toBe(false);
            if (!("verifyCommand" in change)) expect(now.verifyCommand, told).toBe(all.get(beside)!.verifyCommand);
            expect(await walled(after, beside), told).toBe(now.private);
          }
        }
      }
    }
    expect(refused).toBeGreaterThan(0);
  }, 30_000);
});
