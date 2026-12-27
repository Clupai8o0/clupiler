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
/** Where one path in brackets ends and the next begins: `(a.html),(b.html)`. */
const NEXT_PATH = /[)\]}][,;]?[([{]/;
const TRAILING_PUNCTUATION = ".,;:!?)]}…";
const FILE_ENDING =
  /[^/]\.[A-Za-z][A-Za-z0-9]{0,9}(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)?$/;
/** Folders on a disk, so a website route such as /blog/feed.xml stays text. */
const DISK_ROOT =
  /^\/(?:Users|home|root|private|tmp|var|etc|opt|usr|srv|mnt|media|Volumes|Applications|Library)\//;

/** Counts back from the end: a regex here is quadratic on long runs of dots. */
function trimPunctuation(path: string): string {
  let end = path.length;
  while (end > 0 && TRAILING_PUNCTUATION.includes(path[end - 1])) end -= 1;
  return path.slice(0, end);
}

function fileHref(file: FileReference): string {
  // The project's own machine is added back when the link is opened.
  const local = file.path.replace(/^remote:\/\/[^/]+(?=\/)/, "");
  const path = local.startsWith("/") ? local : `/${local}`;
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
  BARE_PATH.lastIndex = 0;
  for (let match = BARE_PATH.exec(text); match; match = BARE_PATH.exec(text)) {
    const start = match.index + match[1].length;
    const next = match[2].search(NEXT_PATH);
    if (next >= 0) BARE_PATH.lastIndex = start + next + 1;
    const path = trimPunctuation(
      next >= 0 ? match[2].slice(0, next) : match[2],
    );
    const file = bareFile(path, cwd);
    if (!file) continue;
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
  function visit(node: MarkdownNode, inLink = false) {
    if ((node.type === "link" || node.type === "definition") && node.url) {
      const file = resolveWorkspaceFileReference(node.url, cwd);
      if (file) node.url = fileHref(file);
    }
    if (!node.children) return;
    const linked =
      inLink || node.type === "link" || node.type === "linkReference";
    for (const child of node.children) visit(child, linked);
    if (!barePaths || linked) return;
    node.children = node.children.flatMap(
      (child) =>
        (child.type === "text" && child.value
          ? linkBarePaths(child.value, cwd)
          : undefined) ?? [child],
    );
  }
  return (tree: MarkdownNode) => visit(tree);
}
