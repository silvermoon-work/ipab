import { ContentBundleError } from "@ipab/bundle";

export type DiffSide = "base" | "target";

export class TextLineLimitError extends ContentBundleError {
  constructor(readonly side: DiffSide) {
    super("LIMIT_EXCEEDED", "Text line budget exceeded.");
  }
}

export function diffLimit(message: string): never {
  throw new ContentBundleError("LIMIT_EXCEEDED", message);
}

export function escapeTerminal(text: string): string {
  return text.replace(
    /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function patchPath(prefix: string, path: string): string {
  const label = `${prefix}/${path}`;
  return escapeTerminal(label) !== label || /["\\]/u.test(label)
    ? `"${escapeTerminal(JSON.stringify(label).slice(1, -1))}"`
    : label;
}

function lines(text: string, limit: number, side: DiffSide): string[] {
  let count = text.endsWith("\n") || !text ? 0 : 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10 && ++count > limit)
      throw new TextLineLimitError(side);
  }
  if (count > limit) throw new TextLineLimitError(side);
  return text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
}

const EQUAL = 0;
const DELETE = 1;
const INSERT = 2;

function editScript(a: string[], b: string[], budget: { cells: number }) {
  let start = 0;
  let endA = a.length;
  let endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const edits = new Uint8Array(a.length + b.length);
  let length = start;
  const m = endA - start;
  const n = endB - start;
  const cells = m * n;
  let i = 0;
  let j = 0;
  if (cells > 0 && cells <= 1_000_000 && cells <= budget.cells) {
    budget.cells -= cells;
    const ids = new Map<string, number>();
    const id = (line: string) => {
      const current = ids.get(line);
      if (current !== undefined) return current;
      const next = ids.size;
      ids.set(line, next);
      return next;
    };
    const oldIds = a.slice(start, endA).map(id);
    const newIds = b.slice(start, endB).map(id);
    const width = n + 1;
    const lcs = new Uint32Array((m + 1) * width);
    for (let row = m - 1; row >= 0; row--) {
      for (let col = n - 1; col >= 0; col--) {
        const k = row * width + col;
        lcs[k] =
          oldIds[row] === newIds[col]
            ? lcs[k + width + 1]! + 1
            : Math.max(lcs[k + width]!, lcs[k + 1]!);
      }
    }
    while (i < m && j < n) {
      const k = i * width + j;
      if (oldIds[i] === newIds[j]) {
        edits[length++] = EQUAL;
        i++;
        j++;
      } else if (lcs[k + width]! >= lcs[k + 1]!) {
        edits[length++] = DELETE;
        i++;
      } else {
        edits[length++] = INSERT;
        j++;
      }
    }
  }
  edits.fill(DELETE, length, length + m - i);
  length += m - i;
  edits.fill(INSERT, length, length + n - j);
  length += n - j;
  return edits.subarray(0, length + a.length - endA);
}

export function writePatch(
  path: string,
  before: string | null,
  after: string | null,
  lineLimit: number,
  budget: { cells: number },
  write: (part: string) => void,
): void {
  const a = lines(before ?? "", lineLimit, "base");
  const b = lines(after ?? "", lineLimit, "target");
  const edits = editScript(a, b, budget);
  write(`--- ${before === null ? "/dev/null" : patchPath("a", path)}\n`);
  write(`+++ ${after === null ? "/dev/null" : patchPath("b", path)}\n`);

  let pos = 0;
  let oldLine = 0;
  let newLine = 0;
  while (pos < edits.length) {
    const sameStart = pos;
    while (pos < edits.length && edits[pos] === EQUAL) pos++;
    if (pos === edits.length) break;
    const context = Math.min(3, pos - sameStart);
    oldLine += pos - sameStart - context;
    newLine += pos - sameStart - context;
    const first = pos - context;
    let end = pos;
    let oldCount = context;
    let newCount = context;
    let equal = 0;
    while (end < edits.length) {
      const edit = edits[end++]!;
      if (edit === EQUAL) {
        if (++equal === 7) break;
      } else {
        oldCount += equal + Number(edit === DELETE);
        newCount += equal + Number(edit === INSERT);
        equal = 0;
      }
    }
    const trailing = Math.min(3, equal);
    oldCount += trailing;
    newCount += trailing;
    pos = end - equal + trailing;
    write(
      `@@ -${oldLine + Number(oldCount > 0)},${oldCount} +${newLine + Number(newCount > 0)},${newCount} @@\n`,
    );
    for (let k = first; k < pos; k++) {
      const edit = edits[k];
      const line = edit === INSERT ? b[newLine]! : a[oldLine]!;
      write(`${edit === DELETE ? "-" : edit === INSERT ? "+" : " "}${line}`);
      if (!line.endsWith("\n")) write("\n\\ No newline at end of file\n");
      if (edit !== INSERT) oldLine++;
      if (edit !== DELETE) newLine++;
    }
  }
}
