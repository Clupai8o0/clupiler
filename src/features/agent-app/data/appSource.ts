import { readTextFile } from "../../../platform/tauri/fs";
import { pathKey } from "../../../shared/lib/paths";
import { isLocalProject } from "../../projects/model/recents";

/** The app's own identifiers. They outlive renames, unlike its folder or product name. */
const APP_IDENTIFIERS = ["com.monocode.desktop", "com.monocode.next", "com.monocode.next.dev"];

function isAppConfig(text: string): boolean {
  try {
    return APP_IDENTIFIERS.includes(
      (JSON.parse(text) as { identifier?: string } | null)?.identifier ?? "",
    );
  } catch {
    return false;
  }
}

/**
 * The open project that holds MonoCode's own source, where bug reports go.
 * The main checkout wins over a linked worktree opened as its own project.
 */
export async function findAppSource(
  projects: readonly string[],
): Promise<string | undefined> {
  const local = [
    ...new Map(
      projects.filter(isLocalProject).map((path) => [pathKey(path), path]),
    ).values(),
  ];
  const found = await Promise.all(
    local.map(async (path) => {
      const config = await readTextFile(`${path}/src-tauri/tauri.conf.json`).catch(() => "");
      if (!isAppConfig(config)) return undefined;
      // Only a linked worktree has a .git file; a main checkout has a folder.
      const linked = await readTextFile(`${path}/.git`).then(() => true, () => false);
      return { path, linked };
    }),
  );
  const sources = found.filter((entry) => entry !== undefined);
  return (sources.find((entry) => !entry.linked) ?? sources[0])?.path;
}
