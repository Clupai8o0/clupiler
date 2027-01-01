export type KeyHit = { start: number; end: number; kind: string };

const shapes: [RegExp, string][] = [
  [/\b(?:sk|pk|rk|xai)-[\w-]{16,}/g, "API key"],
  [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, "Stripe key"],
  [/\b(?:gsk|hf|npm)_[\w-]{20,}/g, "API key"],
  [/\b(?:gh[pousr]_|github_pat_)[\w-]{20,}/g, "GitHub token"],
  [/\bxox[abprs]-[\w-]{10,}/g, "Slack token"],
  [/\bAIza[\w-]{35}/g, "Google key"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "AWS key"],
  [/(?<![\w-])eyJ[\w-]{10,}\.[\w-]{3,}\.[\w-]{10,}/g, "login token"],
];

const address = /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb|rediss?|mssql|sqlserver|cockroachdb)(?:\+[\w-]+)?:\/\/[^\s/:@?#"']*:([^\s/@?#"']+)@/gi;
const assignment = /(?<![\w-])([\w-]+)["']?[ \t]*[:=][ \t]*["']?([\w+/-]{20,}={0,2})/g;
const keyName = /(?:^|[_-])(?:password|passwd|secret|token|(?:access|refresh)[_-]?token|(?:api|secret|access|private|secret[_-]?access)[_-]?key)$/i;

export function findKeys(text: string, restored: KeyHit[] = []): KeyHit[] {
  // Index by offset so merging the fixed set of passes takes linear time.
  const starts = new Map<number, KeyHit>();
  function add(start: number, end: number, kind: string) {
    const previous = starts.get(start);
    if (!previous || end > previous.end) starts.set(start, { start, end, kind });
  }

  // Bound the header as well as skipping the body. Another BEGIN can look
  // like a word in an unfinished header, causing repeated suffix searches.
  const begin = /-----BEGIN (?:[A-Z0-9-]{1,32} ){0,3}PRIVATE KEY(?: BLOCK)?-----/g;
  const end = /-----END (?:[A-Z0-9-]{1,32} ){0,3}PRIVATE KEY(?: BLOCK)?-----/g;
  for (const hit of restored) add(hit.start, hit.end, hit.kind);
  let block;
  while ((block = begin.exec(text))) {
    end.lastIndex = begin.lastIndex;
    begin.lastIndex = end.test(text) ? end.lastIndex : text.length;
    add(block.index, begin.lastIndex, "private key");
  }
  for (const [pattern, kind] of shapes) {
    for (const match of text.matchAll(pattern)) {
      add(match.index, match.index + match[0].length, kind);
    }
  }
  for (const match of text.matchAll(address)) {
    const stop = match.index + match[0].length - 1;
    add(stop - match[1].length, stop, "database password");
  }
  for (const match of text.matchAll(assignment)) {
    const [, name, value] = match;
    if (!keyName.test(name) || !/[a-z]/i.test(value) || !/\d/.test(value)) continue;
    const stop = match.index + match[0].length;
    if (text[stop] === "(" || (text[stop] === "." && /\w/.test(text[stop + 1] ?? ""))) continue;
    add(stop - value.length, stop, "API key");
  }

  const hits: KeyHit[] = [];
  if (!starts.size) return hits;
  for (let i = 0; i < text.length; i++) {
    const hit = starts.get(i);
    if (!hit) continue;
    const last = hits[hits.length - 1];
    if (last && hit.start < last.end) {
      last.end = Math.max(last.end, hit.end);
      if (hit.kind === "private key") last.kind = hit.kind;
    } else {
      hits.push(hit);
    }
  }
  return hits;
}

function keyMarker(text: string, { start, end, kind }: KeyHit): string {
  return kind === "private key" || end - start <= 4
    ? "[key hidden]"
    : "[key hidden ····" + text.slice(end - 4, end) + "]";
}

export function hideKeys(text: string, hits = findKeys(text)): { text: string; hidden: number } {
  let from = 0;
  let result = "";
  for (const hit of hits) {
    result += text.slice(from, hit.start) + keyMarker(text, hit);
    from = hit.end;
  }
  return { text: result + text.slice(from), hidden: hits.length };
}

// The same shapes with no edge required before them.
const gluedShapes = shapes.map(([pattern, kind]): [RegExp, string] => [
  new RegExp(pattern.source.replace(/^\\b|^\(\?<!\[\\w-\]\)/, ""), "g"), kind,
]);

/** For text about to be saved with no record of where its keys are. Also
 * hides a key pasted straight after a word ("Bearersk-..."), which the
 * normal scan leaves alone. Such a match must look random (upper case, lower
 * case and a digit), so "task-123-fix-the-login-bug" stays as it is. */
export function hideGluedKeys(text: string): string {
  const glued: KeyHit[] = [];
  for (const [pattern, kind] of gluedShapes) {
    for (const match of text.matchAll(pattern)) {
      const value = match[0];
      if (!match.index || !/\w/.test(text[match.index - 1])) continue;
      if (/[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value)) {
        glued.push({ start: match.index, end: match.index + value.length, kind });
      }
    }
  }
  return hideKeys(text, findKeys(text, glued)).text;
}
