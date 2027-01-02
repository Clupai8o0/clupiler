import { describe, expect, it } from "vitest";
import { fileKind, splitHidden, sumChanges } from "./fileKinds";

describe("what kind of file a path is", () => {
  it.each([
    "src/auth.test.ts", "src/auth.spec.tsx", "src/__tests__/auth.ts", "tests/smoke/a.json",
    "test/helpers.js", "pkg/store_test.go", "app/test_views.py", "app/views_test.py",
    "src-tauri/src/checkpoint/turn/tests.rs", "src-tauri/src/checkpoint/turn/apart_tests.rs",
    "src/__snapshots__/a.snap", "e2e/login.ts", "spec/models/user_spec.rb", "src/Auth.Tests.cs",
  ])("%s is a test", (path) => {
    expect(fileKind(path)).toBe("test");
  });

  it.each([
    "package-lock.json", "web/pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock", "Cargo.lock",
    "poetry.lock", "uv.lock", "Gemfile.lock", "go.sum", "composer.lock", "Podfile.lock",
    "dist/app.js", "web/build/index.html", "out/main.js", "static/app.min.js", "a.min.css",
    "app.js.map", "src/api.generated.ts", "src/__generated__/types.ts", "proto/a.pb.go",
    "lib/model.g.dart", "src/gen/schema.ts", "src-tauri/gen/schemas/acl.json",
    "android/app/build/outputs/a.json", "packages/ui/dist/index.js", "dist/src/index.js",
    "build/src/main.js", "web/out/src/App.js",
  ])("%s is generated", (path) => {
    expect(fileKind(path)).toBe("generated");
  });

  it.each([
    "src/auth.ts", "src/latest.ts", "src/contest.ts", "src/testing.md", "docs/build.md",
    "src/builder/index.ts", "src/distance.ts", "README.md", "src/generate.ts", "lockfile.ts",
    "src/attest/index.ts", "src/outline.ts", "src/build/index.ts", "web/src/out/render.ts",
    "spec.md", "docs/api.spec.md", "notes/test.txt", "src/dist/measure.ts",
  ])("%s is code", (path) => {
    expect(fileKind(path)).toBe("code");
  });

  it("reads Windows separators and ignores case in names", () => {
    expect(fileKind("src\\__tests__\\auth.ts")).toBe("test");
    expect(fileKind("Package-Lock.json")).toBe("generated");
  });
});

describe("hiding files from a review", () => {
  const files = [
    { path: "src/auth.ts", additions: 10, deletions: 2 },
    { path: "src/auth.test.ts", additions: 40, deletions: 0 },
    { path: "package-lock.json", additions: 900, deletions: 850 },
    { path: "src/view.tsx", additions: 3, deletions: 3 },
  ];

  it("hides nothing by default and keeps the order", () => {
    const split = splitHidden(files, { tests: false, generated: false });
    expect(split.shown).toEqual(files);
    expect(split.hidden).toEqual([]);
  });

  it("hides tests, generated files, or both", () => {
    expect(splitHidden(files, { tests: true, generated: false }).shown.map((file) => file.path))
      .toEqual(["src/auth.ts", "package-lock.json", "src/view.tsx"]);
    expect(splitHidden(files, { tests: false, generated: true }).hidden.map((file) => file.path))
      .toEqual(["package-lock.json"]);
    const both = splitHidden(files, { tests: true, generated: true });
    expect(both.shown.map((file) => file.path)).toEqual(["src/auth.ts", "src/view.tsx"]);
    expect(both.hidden.map((file) => file.path)).toEqual(["src/auth.test.ts", "package-lock.json"]);
  });

  it("counts only what is shown", () => {
    const both = splitHidden(files, { tests: true, generated: true });
    expect(sumChanges(both.shown)).toEqual({ files: 2, additions: 13, deletions: 5 });
    expect(sumChanges(both.hidden)).toEqual({ files: 2, additions: 940, deletions: 850 });
    expect(sumChanges([])).toEqual({ files: 0, additions: 0, deletions: 0 });
  });
});
