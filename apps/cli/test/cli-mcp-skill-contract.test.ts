import { readFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import {
  COMMAND_SPECS,
  SUBGROUPS,
  TOP_LEVEL_GROUPS,
  TOP_LEVEL_LEAVES,
  renderHelp,
} from "../src/cli-spec.js";
import { createL1McpServer } from "../src/l1-mcp.js";
import type { WorkbenchClient } from "../src/workbench-client.js";

const GLOBAL_LONG_OPTIONS = new Set([
  "state-dir",
  "remote",
  "json",
  "help",
  "version",
]);
const FORBIDDEN_REMOVED_TOOLS = [
  "session_exec",
  "session_view",
  "session_call",
  "session_close",
] as const;
const FORBIDDEN_LEGACY_FLAGS = ["--source", "--swarm"] as const;

interface DocFile {
  readonly label: string;
  readonly url: URL;
}

const SKILL_DOCS: readonly DocFile[] = [
  {
    label: "skills/ipab/SKILL.md",
    url: new URL("../../../skills/ipab/SKILL.md", import.meta.url),
  },
  {
    label: "skills/ipab/references/USAGE.md",
    url: new URL("../../../skills/ipab/references/USAGE.md", import.meta.url),
  },
];

async function listServerTools(): Promise<
  readonly {
    readonly name: string;
    readonly inputSchema: Record<string, unknown>;
  }[]
> {
  const dummyClient = {} as unknown as WorkbenchClient;
  const server = createL1McpServer({ client: dummyClient });

  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({
    name: "cli-mcp-skill-contract-test",
    version: "1.0.0",
  });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  try {
    const result = await client.listTools();
    return result.tools.map((tool) => ({
      name: tool.name,
      inputSchema: tool.inputSchema,
    }));
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

interface ExtractedIpabInvocation {
  readonly raw: string;
  readonly commandPath: string;
  readonly longOptions: readonly string[];
}

function tokenizeCommandLine(line: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "#" && current === "") {
      break;
    }
    if (ch === "|" || ch === ";" || ch === ">" || ch === "<") {
      if (current) {
        tokens.push(current);
        current = "";
      }
      break;
    }
    if (ch === "&" && line[i + 1] === "&") {
      if (current) {
        tokens.push(current);
        current = "";
      }
      break;
    }
    if (/\s/u.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) {
    tokens.push(current);
  }
  return tokens;
}

function parseIpabLine(raw: string): ExtractedIpabInvocation | null {
  const tokens = tokenizeCommandLine(raw.trim());
  if (tokens[0] !== "ipab") return null;

  const argv = tokens.slice(1);
  const longOptions: string[] = [];
  const remaining: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok === "--") {
      break;
    }
    if (tok === "-h" || tok === "-V") {
      continue;
    }
    if (tok.startsWith("--")) {
      const eqIdx = tok.indexOf("=");
      const optName = (
        eqIdx === -1 ? tok.slice(2) : tok.slice(2, eqIdx)
      ).trim();
      if (!optName || optName.includes("<") || optName.includes(">")) {
        continue;
      }
      longOptions.push(optName);
      if ((optName === "state-dir" || optName === "remote") && eqIdx === -1) {
        i += 1;
      }
      continue;
    }
    remaining.push(tok);
  }

  const cmdTokens: string[] = [];
  for (const tok of remaining) {
    if (
      tok.startsWith("-") ||
      tok.startsWith("<") ||
      tok.includes("/") ||
      tok.startsWith(".")
    ) {
      break;
    }
    cmdTokens.push(tok);
    const candidate = cmdTokens.join(" ");
    if (TOP_LEVEL_LEAVES.has(candidate)) break;
    if (COMMAND_SPECS[candidate]) break;
    if (cmdTokens.length === 1 && !TOP_LEVEL_GROUPS[candidate]) break;
    if (cmdTokens.length === 2 && !SUBGROUPS[candidate]) break;
  }

  return {
    raw: raw.trim(),
    commandPath: cmdTokens.join(" "),
    longOptions,
  };
}

function extractIpabInvocations(markdown: string): ExtractedIpabInvocation[] {
  const invocations: ExtractedIpabInvocation[] = [];
  const lines = markdown.split(/\r?\n/u);
  let inFence = false;

  for (const line of lines) {
    if (/^\s*```/u.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      const trimmed = line.trim();
      if (trimmed.startsWith("ipab ") || trimmed === "ipab") {
        const parsed = parseIpabLine(trimmed);
        if (parsed) invocations.push(parsed);
      }
      continue;
    }

    const inlineCodePattern = /`([^`]+)`/gu;
    for (const match of line.matchAll(inlineCodePattern)) {
      const snippet = match[1]?.trim() ?? "";
      if (snippet.startsWith("ipab ")) {
        const parsed = parseIpabLine(snippet);
        if (parsed) invocations.push(parsed);
      }
    }
  }

  return invocations;
}

function extractMcpToolNames(markdown: string): string[] {
  const pattern = /\b(?:host|service|session|trust|fs)_[a-z][a-z0-9_]*\b/gu;
  const found = new Set<string>();
  for (const match of markdown.matchAll(pattern)) {
    found.add(match[0]);
  }
  return [...found].sort();
}

describe(
  "Tier 1B static contract: CLI spec, in-process MCP tools/list, and skills/ipab docs",
  { tags: ["unit"] },
  () => {
    it("unconditionally exposes all 18 tools via real in-process MCP tools/list", async () => {
      const tools = await listServerTools();

      expect(tools).toHaveLength(18);

      const toolNames = new Set(tools.map((t) => t.name));
      expect(toolNames.has("host_status")).toBe(true);
      expect(toolNames.has("fs_ls")).toBe(true);
      expect(toolNames.has("fs_stat")).toBe(true);

      for (const tool of tools) {
        expect(tool.inputSchema.type).toBe("object");
        const required = tool.inputSchema.required;
        if (Array.isArray(required)) {
          const properties = tool.inputSchema.properties as
            Record<string, unknown> | undefined;
          expect(properties).toBeDefined();
          for (const key of required) {
            expect(typeof key).toBe("string");
            expect(properties).toHaveProperty(String(key));
          }
        }
      }
    });

    it("verifies every ipab command path and long option in SKILL.md and USAGE.md against COMMAND_SPECS", async () => {
      for (const doc of SKILL_DOCS) {
        const content = await readFile(doc.url, "utf8");
        const invocations = extractIpabInvocations(content);
        expect(invocations.length).toBeGreaterThan(0);

        for (const inv of invocations) {
          if (inv.commandPath === "") {
            for (const opt of inv.longOptions) {
              expect(
                GLOBAL_LONG_OPTIONS.has(opt),
                `${doc.label}: invalid root option --${opt} in "${inv.raw}"`,
              ).toBe(true);
            }
            continue;
          }

          const spec = COMMAND_SPECS[inv.commandPath];
          const isGroup =
            Boolean(TOP_LEVEL_GROUPS[inv.commandPath]) ||
            Boolean(SUBGROUPS[inv.commandPath]);

          expect(
            Boolean(spec) || isGroup,
            `${doc.label}: unknown command "${inv.commandPath}" in "${inv.raw}"`,
          ).toBe(true);

          if (!spec) {
            for (const opt of inv.longOptions) {
              expect(
                GLOBAL_LONG_OPTIONS.has(opt),
                `${doc.label}: invalid group option --${opt} in "${inv.raw}"`,
              ).toBe(true);
            }
            continue;
          }

          const allowedOptions = new Set<string>([
            ...GLOBAL_LONG_OPTIONS,
            ...spec.booleans,
            ...spec.values,
            ...spec.repeatableValues,
          ]);

          for (const opt of inv.longOptions) {
            expect(
              allowedOptions.has(opt),
              `${doc.label}: unknown option --${opt} for "ipab ${spec.path}" in "${inv.raw}"`,
            ).toBe(true);
            if (opt === "json") {
              expect(
                spec.acceptsJson,
                `${doc.label}: command "ipab ${spec.path}" does not accept --json in "${inv.raw}"`,
              ).toBe(true);
            }
          }
        }
      }
    });

    it("verifies every MCP tool name in SKILL.md and USAGE.md exists in tools/list and bans removed tools/flags", async () => {
      const authoritativeTools = await listServerTools();
      const authoritativeToolNames = new Set(
        authoritativeTools.map((t) => t.name),
      );

      for (const doc of SKILL_DOCS) {
        const content = await readFile(doc.url, "utf8");

        for (const forbiddenTool of FORBIDDEN_REMOVED_TOOLS) {
          expect(
            content.includes(forbiddenTool),
            `${doc.label}: must not reference removed MCP tool "${forbiddenTool}"`,
          ).toBe(false);
        }

        for (const forbiddenFlag of FORBIDDEN_LEGACY_FLAGS) {
          expect(
            new RegExp(`(?:^|[\\s\`])${forbiddenFlag}(?:[\\s\`=]|$)`, "u").test(
              content,
            ),
            `${doc.label}: must not reference removed legacy flag "${forbiddenFlag}"`,
          ).toBe(false);
        }

        const referencedTools = extractMcpToolNames(content);
        for (const toolName of referencedTools) {
          expect(
            authoritativeToolNames.has(toolName),
            `${doc.label}: unknown MCP tool "${toolName}" not returned by tools/list`,
          ).toBe(true);
        }
      }

      const usageContent = await readFile(SKILL_DOCS[1]!.url, "utf8");
      const usageTools = new Set(extractMcpToolNames(usageContent));
      for (const toolName of authoritativeToolNames) {
        expect(
          usageTools.has(toolName),
          `skills/ipab/references/USAGE.md: missing documentation for MCP tool "${toolName}"`,
        ).toBe(true);
      }
    });

    it("renders non-empty --help text for root and every authoritative command spec", () => {
      expect(renderHelp("")).toBeTruthy();
      for (const path of Object.keys(COMMAND_SPECS)) {
        expect(
          renderHelp(path),
          `renderHelp("${path}") should return help text`,
        ).toBeTruthy();
      }
    });
  },
);
