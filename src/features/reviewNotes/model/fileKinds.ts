export type FileKind = "test" | "generated" | "code";
export type HideKinds = { tests: boolean; generated: boolean };

// A generated file stays generated even in a test folder.
const rules: [FileKind, RegExp][] = [
  ["generated", /(^|\/)(package-lock\.json|pnpm-lock\.yaml|go\.sum|bun\.lockb)$/],
  ["generated", /(^|\/)(yarn|bun|cargo|poetry|uv|gemfile|composer|podfile)\.lock$/],
  ["generated", /(^|\/)(gen|generated|__generated__)\//],
  // Output folders, but not a source folder that happens to share the name.
  ["generated", /^(?!(.*\/)?src\/)(.*\/)?(dist|build|out)\//],
  ["generated", /\.(min\.(js|css)|map|pb\.go|g\.dart)$/],
  ["generated", /\.generated\.[^/]+$/],
  ["test", /(^|\/)(tests?|specs?|__tests__|__snapshots__|e2e)\//],
  // By name, unless it is a document: `spec.md` is a specification.
  ["test", /(^|[./_])(tests?|spec)\.(?!(md|mdx|txt|rst|adoc)$)[^/]+$/],
  ["test", /(^|\/)test_[^/]+\.py$/],
  ["test", /\.snap$/],
];

export function fileKind(path: string): FileKind {
  const name = path.replace(/\\/g, "/").toLowerCase();
  return rules.find(([, pattern]) => pattern.test(name))?.[0] ?? "code";
}

export function splitHidden<T extends { path: string }>(
  files: readonly T[],
  hide: HideKinds,
): { shown: T[]; hidden: T[] } {
  if (!hide.tests && !hide.generated) {
    return { shown: [...files], hidden: [] };
  }
  const shown: T[] = [];
  const hidden: T[] = [];
  for (const file of files) {
    const kind = fileKind(file.path);
    if ((hide.tests && kind === "test") || (hide.generated && kind === "generated")) {
      hidden.push(file);
    } else {
      shown.push(file);
    }
  }
  return { shown, hidden };
}

export function sumChanges(files: readonly { additions: number; deletions: number }[]) {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return { files: files.length, additions, deletions };
}
