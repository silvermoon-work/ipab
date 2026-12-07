import { describe, expect, it } from "vitest";
import { parseMarkdownBlocks } from "../src/markdown-blocks.js";

describe("Markdown block parsing (TC-18)", { tags: ["unit"] }, () => {
  it("deterministically splits title, headings, paragraphs, fenced code, lists, and quotes", () => {
    const note = {
      title: "Architecture Notes",
      text: [
        "# Overview",
        "",
        "First paragraph line one",
        "and line two.",
        "",
        "```ts",
        "# not a heading",
        "",
        "const x = 1;",
        "```",
        "",
        "## Checklist",
        "- item one",
        "  continuation",
        "- item two",
        "",
        "> quoted line",
        "> second quoted line",
      ].join("\n"),
    };

    const first = parseMarkdownBlocks(note);
    const second = parseMarkdownBlocks(note);
    expect(first).toEqual(second);

    expect(first.map((b) => ({ id: b.id, kind: b.kind }))).toEqual([
      { id: "title", kind: "title" },
      { id: "block-0", kind: "heading" },
      { id: "block-1", kind: "paragraph" },
      { id: "block-2", kind: "code" },
      { id: "block-3", kind: "heading" },
      { id: "block-4", kind: "list" },
      { id: "block-5", kind: "quote" },
    ]);

    expect(first[0]).toMatchObject({
      id: "title",
      kind: "title",
      label: "Architecture Notes",
      heading: "Architecture Notes",
    });
    expect(first[1]).toMatchObject({
      kind: "heading",
      level: 1,
      heading: "Overview",
      label: "Overview",
    });
    expect(first[2]).toMatchObject({
      kind: "paragraph",
      heading: "Overview",
      raw: "First paragraph line one\nand line two.",
    });
    expect(first[3]).toMatchObject({
      kind: "code",
      label: "Code (ts)",
      heading: "Overview",
    });
    expect(first[3]!.raw).toContain("# not a heading");
    expect(first[3]!.raw).toContain("\n\nconst x = 1;");
    expect(first[4]).toMatchObject({
      kind: "heading",
      level: 2,
      heading: "Checklist",
    });
    expect(first[5]).toMatchObject({
      kind: "list",
      heading: "Checklist",
    });
    expect(first[6]).toMatchObject({
      kind: "quote",
      heading: "Checklist",
    });
  });

  it("handles empty text, whitespace-only text, empty title, CRLF, unclosed fences, and excerpt truncation", () => {
    const empty = parseMarkdownBlocks({ title: "", text: "" });
    expect(empty).toHaveLength(1);
    expect(empty[0]).toMatchObject({
      id: "title",
      kind: "title",
      label: "(Untitled)",
      excerpt: "(Untitled)",
    });

    const whitespaceOnly = parseMarkdownBlocks({
      title: "Only Title",
      text: "   \n\t\r\n  ",
    });
    expect(whitespaceOnly).toHaveLength(1);
    expect(whitespaceOnly[0]!.id).toBe("title");

    const lf = parseMarkdownBlocks({
      title: "Doc",
      text: "# H1\n\nPara\n\n1. One\n2. Two",
    });
    const crlf = parseMarkdownBlocks({
      title: "Doc",
      text: "# H1\r\n\r\nPara\r\n\r\n1. One\r\n2. Two",
    });
    expect(crlf).toEqual(lf);

    const unclosed = parseMarkdownBlocks({
      title: "Unclosed",
      text: "~~~\nline one\n# comment\nline two",
    });
    expect(unclosed).toHaveLength(2);
    expect(unclosed[1]).toMatchObject({
      id: "block-0",
      kind: "code",
      label: "Code block",
    });
    expect(unclosed[1]!.raw).toContain("line two");

    const longText = "word ".repeat(60).trim();
    const truncated = parseMarkdownBlocks(
      { title: "Long", text: longText },
      { maxExcerptLength: 40 },
    );
    expect(truncated[1]!.excerpt.length).toBeLessThanOrEqual(40);
    expect(truncated[1]!.excerpt.endsWith("…")).toBe(true);
  });

  it("handles adjacent block transitions without blank lines and empty headings", () => {
    const blocks = parseMarkdownBlocks({
      title: "Tight",
      text: [
        "Intro paragraph",
        "# ",
        "- list item",
        "> quote",
        "```",
        "```",
        "Tail paragraph",
      ].join("\n"),
    });

    expect(blocks.map((b) => b.kind)).toEqual([
      "title",
      "paragraph",
      "heading",
      "list",
      "quote",
      "code",
      "paragraph",
    ]);
    expect(blocks[2]!.label).toBe("Heading 1");
    expect(blocks[3]!.label).toBe("List");
    expect(blocks[4]!.label).toBe("Quote");
    expect(blocks[5]!.label).toBe("Code block");
    expect(blocks[6]!.label).toBe("Paragraph");
  });
});
