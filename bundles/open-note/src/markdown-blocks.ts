export type MarkdownBlockKind =
  "title" | "heading" | "paragraph" | "code" | "list" | "quote";

export interface MarkdownBlock {
  readonly id: string;
  readonly kind: MarkdownBlockKind;
  readonly label: string;
  readonly heading?: string;
  readonly level?: number;
  readonly excerpt: string;
  readonly raw: string;
}

export interface ParseMarkdownBlocksOptions {
  readonly maxExcerptLength?: number;
}

const DEFAULT_MAX_EXCERPT_LENGTH = 160;
const FENCE_OPEN_RE = /^(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^(#{1,6})(?:\s+(.*?))?\s*#*$/;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s+/;
const QUOTE_RE = /^>\s?/;

function truncateExcerpt(text: string, maxLength: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

function isBlankLine(line: string): boolean {
  return line.trim().length === 0;
}

function isClosingFence(
  line: string,
  fenceChar: string,
  minLength: number,
): boolean {
  const trimmed = line.trim();
  if (trimmed.length < minLength) return false;
  for (const ch of trimmed) {
    if (ch !== fenceChar) return false;
  }
  return true;
}

/** Deterministically split a Note's title and Markdown body into addressable blocks. */
export function parseMarkdownBlocks(
  note: { readonly title: string; readonly text: string },
  options: ParseMarkdownBlocksOptions = {},
): readonly MarkdownBlock[] {
  const maxExcerptLength =
    options.maxExcerptLength ?? DEFAULT_MAX_EXCERPT_LENGTH;
  const normalizedTitle = note.title.trim();
  const blocks: MarkdownBlock[] = [
    {
      id: "title",
      kind: "title",
      label: normalizedTitle || "(Untitled)",
      ...(normalizedTitle ? { heading: normalizedTitle } : {}),
      excerpt: truncateExcerpt(
        normalizedTitle || "(Untitled)",
        maxExcerptLength,
      ),
      raw: note.title,
    },
  ];

  const normalized = note.text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalized.trim().length === 0) {
    return blocks;
  }

  const lines = normalized.split("\n");
  let index = 0;
  let blockNumber = 0;
  let currentHeading: string | undefined;

  const pushBlock = (block: Omit<MarkdownBlock, "id">): void => {
    blocks.push({
      id: `block-${String(blockNumber++)}`,
      ...block,
    });
  };

  while (index < lines.length) {
    const line = lines[index]!;
    if (isBlankLine(line)) {
      index++;
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const fence = fenceMatch[1]!;
      const fenceChar = fence[0]!;
      const language = fenceMatch[2]!.trim().split(/\s+/)[0] ?? "";
      const rawLines: string[] = [line];
      index++;
      while (index < lines.length) {
        const current = lines[index]!;
        rawLines.push(current);
        index++;
        if (isClosingFence(current, fenceChar, fence.length)) {
          break;
        }
      }
      const raw = rawLines.join("\n");
      const innerLines = rawLines.slice(
        1,
        rawLines.length > 1 &&
          isClosingFence(
            rawLines[rawLines.length - 1]!,
            fenceChar,
            fence.length,
          )
          ? -1
          : undefined,
      );
      const excerptSource = innerLines.join(" ").trim() || raw;
      pushBlock({
        kind: "code",
        label: language ? `Code (${language})` : "Code block",
        ...(currentHeading ? { heading: currentHeading } : {}),
        excerpt: truncateExcerpt(excerptSource, maxExcerptLength),
        raw,
      });
      continue;
    }

    const headingMatch = HEADING_RE.exec(line);
    if (
      headingMatch &&
      (line.length === headingMatch[1]!.length ||
        line[headingMatch[1]!.length] === " " ||
        line[headingMatch[1]!.length] === "\t")
    ) {
      const level = headingMatch[1]!.length;
      const headingText = (headingMatch[2] ?? "").trim();
      if (headingText) {
        currentHeading = headingText;
      }
      pushBlock({
        kind: "heading",
        label: headingText || `Heading ${String(level)}`,
        ...(headingText ? { heading: headingText } : {}),
        level,
        excerpt: truncateExcerpt(headingText || line, maxExcerptLength),
        raw: line,
      });
      index++;
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const rawLines: string[] = [];
      while (index < lines.length && QUOTE_RE.test(lines[index]!)) {
        rawLines.push(lines[index]!);
        index++;
      }
      const raw = rawLines.join("\n");
      const stripped = rawLines
        .map((item) => item.replace(QUOTE_RE, ""))
        .join(" ");
      pushBlock({
        kind: "quote",
        label: currentHeading ? `Quote in ${currentHeading}` : "Quote",
        ...(currentHeading ? { heading: currentHeading } : {}),
        excerpt: truncateExcerpt(stripped || raw, maxExcerptLength),
        raw,
      });
      continue;
    }

    if (LIST_ITEM_RE.test(line)) {
      const rawLines: string[] = [];
      while (index < lines.length) {
        const current = lines[index]!;
        if (isBlankLine(current)) break;
        if (
          rawLines.length > 0 &&
          (FENCE_OPEN_RE.test(current) ||
            HEADING_RE.test(current) ||
            QUOTE_RE.test(current))
        ) {
          break;
        }
        if (
          rawLines.length === 0 ||
          LIST_ITEM_RE.test(current) ||
          /^\s+/.test(current)
        ) {
          rawLines.push(current);
          index++;
        } else {
          break;
        }
      }
      const raw = rawLines.join("\n");
      pushBlock({
        kind: "list",
        label: currentHeading ? `List in ${currentHeading}` : "List",
        ...(currentHeading ? { heading: currentHeading } : {}),
        excerpt: truncateExcerpt(raw, maxExcerptLength),
        raw,
      });
      continue;
    }

    const rawLines: string[] = [];
    while (index < lines.length) {
      const current = lines[index]!;
      if (isBlankLine(current)) break;
      if (
        rawLines.length > 0 &&
        (FENCE_OPEN_RE.test(current) ||
          LIST_ITEM_RE.test(current) ||
          QUOTE_RE.test(current) ||
          /^#{1,6}(?:\s|$)/.test(current))
      ) {
        break;
      }
      rawLines.push(current);
      index++;
    }
    const raw = rawLines.join("\n");
    pushBlock({
      kind: "paragraph",
      label: currentHeading ? `Paragraph in ${currentHeading}` : "Paragraph",
      ...(currentHeading ? { heading: currentHeading } : {}),
      excerpt: truncateExcerpt(raw, maxExcerptLength),
      raw,
    });
  }

  return blocks;
}
