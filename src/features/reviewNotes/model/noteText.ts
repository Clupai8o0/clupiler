import { isEqualOrInside, pathKey, slash } from "../../../shared/lib/paths";

export const MAX_QUOTE_CHARS = 600;

export function cutQuote(text: string): string {
  return text.length > MAX_QUOTE_CHARS ? `${text.slice(0, MAX_QUOTE_CHARS - 1)}…` : text;
}

/** The path as the chat's agent would write it: short inside its folder. */
export function chatPath(path: string, cwd: string): string {
  if (!cwd || !isEqualOrInside(path, cwd) || pathKey(path) === pathKey(cwd)) {
    return path;
  }
  const root = slash(cwd).replace(/\/+$/, "");
  return slash(path).slice(root.length + 1);
}
