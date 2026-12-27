import { resolveWorkspaceFileReference } from "../../../shared/lib/paths";

type MarkdownNode = {
  type: string;
  url?: string;
  value?: string;
  children?: MarkdownNode[];
};

type FileReference = NonNullable<
  ReturnType<typeof resolveWorkspaceFileReference>
>;

/** A full path written as plain text, after a space, bracket or quote. */
const BARE_PATH = /(^|[\s([{"'“‘])((?:~\/|\/[^\s/]+\/)[^\s"'<>“”‘’`]+)/g;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}…]+$/;
const FILE_ENDING =
  /[^/]\.[A-Za-z][A-Za-z0-9]{0,9}(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)?$/;
/** Folders on a disk, so a website route such as /blog/feed.xml stays text. */
const DISK_ROOT =
  /^\/(?:Users|home|root|private|tmp|var|etc|opt|usr|srv|mnt|media|Volumes|Applications|Library)\//;

function fileHref(file: FileReference): string {
  const path = file.path.startsWith("/") ? file.path : `/${file.path}`;
  let href = path.split("/").map(encodeURIComponent).join("/");
  // Preserve a UNC path as a path, not a protocol-relative web origin.
  if (href.startsWith("//")) href = `/%2F${href.slice(2)}`;
  const target = file.navigation;
  return (
    href +
    (target
      ? `:${target.line}${target.column ? `:${target.column}` : ""}`
      : "")
  );
}

function bareFile(path: string, cwd?: string): FileReference | undefined {
  if (!FILE_ENDING.test(path)) return undefined;
  const file = resolveWorkspaceFileReference(path, cwd);
  if (!file) return undefined;
  const known =
    path.startsWith("~/") ||
    DISK_ROOT.test(path) ||
    (!!cwd && file.path.startsWith(`${cwd.replace(/\/+$/, "")}/`));
  return known ? file : undefined;
}

/** Split plain text around the full file paths in it. */
function linkBarePaths(text: string, cwd?: string): MarkdownNode[] | undefined {
  const out: MarkdownNode[] = [];
  let end = 0;
  for (const match of text.matchAll(BARE_PATH)) {
    const path = match[2].replace(TRAILING_PUNCTUATION, "");
    const file = bareFile(path, cwd);
    if (!file) continue;
    const start = match.index + match[1].length;
    if (start > end) out.push({ type: "text", value: text.slice(end, start) });
    out.push({
      type: "link",
      url: fileHref(file),
      children: [{ type: "text", value: path }],
    });
    end = start + path.length;
  }
  if (!out.length) return undefined;
  if (end < text.length) out.push({ type: "text", value: text.slice(end) });
  return out;
}

/**
 * Normalize local file links before URL sanitizing; keep all other URLs intact.
 * With `barePaths`, full paths written as plain text become links too.
 */
export function remarkWorkspaceFileLinks({
  cwd,
  barePaths,
}: {
  cwd?: string;
  barePaths?: boolean;
}) {
  function visit(node: MarkdownNode) {
    if ((node.type === "link" || node.type === "definition") && node.url) {
      const file = resolveWorkspaceFileReference(node.url, cwd);
      if (file) node.url = fileHref(file);
    }
    if (!node.children) return;
    for (const child of node.children) visit(child);
    if (!barePaths || node.type === "link" || node.type === "linkReference") {
      return;
    }
    node.children = node.children.flatMap(
      (child) =>
        (child.type === "text" && child.value
          ? linkBarePaths(child.value, cwd)
          : undefined) ?? [child],
    );
  }
  return visit;
}
