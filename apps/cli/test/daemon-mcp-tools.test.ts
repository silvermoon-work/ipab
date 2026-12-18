import { mkdirSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { canonicalJson, type BundleType } from "@ipab/bundle";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { CarBlockIterator } from "@ipld/car/iterator";
import { skillType } from "../src/skill-definition.js";
import * as skillSources from "../src/skill-source.js";
import { templateSchema } from "../src/template-definition.js";
import * as templateSources from "../src/template-source.js";
import { seedTemplateNames } from "../src/template-source.js";
import type * as IdentityModule from "../src/identity.js";
import { accountIdentity } from "../src/identity.js";
import { appSchema } from "../src/space.js";
import {
  installFakeSessionBackend,
  LOCAL,
  startHarness,
  type Harness,
} from "./daemon-mcp-harness.js";
import { content, importFiles } from "./helpers.js";

vi.mock("../src/identity.js", async (original) => {
  const identity = await original<typeof IdentityModule>();
  return {
    ...identity,
    secureNew: identity.protectedPath,
    verifyAccountOnlyPaths: () => Promise.resolve(),
  };
});

vi.mock("../src/state-storage-windows.js", () => ({
  windowsStateAccess: (root: string, _entries: string[], action: string) => {
    if (action === "prepare") mkdirSync(root, { recursive: true });
    return false;
  },
  protectWindowsPrivateFiles: () => {},
}));

async function tinySeedFixture(
  title: string,
  entry: string,
  definition: BundleType,
  value: string,
  resources: Record<string, string> = {},
) {
  const manifest = { title, description: "", entry, type: ".bundle-type.yaml" };
  const tree = memoryTree(
    new Map(
      Object.entries({
        ".bundle.yaml": JSON.stringify(manifest),
        ".bundle-type.yaml": JSON.stringify(definition),
        [entry]: value,
        ...resources,
      }).map(([path, text]) => [path, new TextEncoder().encode(text)]),
    ),
  );
  const encoded = await encodeBundleCar(tree);
  try {
    const iterator = await CarBlockIterator.fromIterable(
      streamChunks(encoded.stream),
    );
    const blocks = new Map<string, Uint8Array>();
    for await (const block of iterator)
      blocks.set(block.cid.toString(), block.bytes);
    return { cid: encoded.cid.toString(), tree, manifest, blocks };
  } finally {
    await encoded.close();
  }
}

const seedTemplates = new Map<
  (typeof seedTemplateNames)[number],
  Awaited<ReturnType<typeof templateSources.seedTemplateSource>>
>();
let defaultSeedSkill: Awaited<ReturnType<typeof skillSources.seedSkillSource>>;

beforeAll(async () => {
  for (const selector of seedTemplateNames) {
    seedTemplates.set(
      selector,
      await tinySeedFixture(
        `MCP ${selector}`,
        "template.json",
        templateSchema,
        JSON.stringify({
          version: 1,
          root: "project",
          render: { suffix: ".liquid" },
          parameters: {
            name: { type: "string", required: true },
            description: { type: "string", default: "" },
          },
        }),
        { "project/README.md.liquid": `# ${selector}: {{ name }}\n` },
      ),
    );
  }
  defaultSeedSkill = await tinySeedFixture(
    "ipab",
    "SKILL.md",
    skillType,
    "---\nname: ipab\ndescription: Local fixture skill\n---\n\n# ipab\n",
  );
});

beforeEach(() => {
  vi.spyOn(templateSources, "seedTemplateSource").mockImplementation(
    (selector) => {
      const source = seedTemplates.get(selector);
      if (!source)
        return Promise.reject(new Error("Missing local template fixture"));
      return Promise.resolve(source);
    },
  );
  vi.spyOn(skillSources, "seedSkillSource").mockResolvedValue(defaultSeedSkill);
});

let harness: Harness | undefined;
let home: string | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await harness?.close();
  harness = undefined;
  if (home) {
    await rm(home, { recursive: true, force: true });
    home = undefined;
  }
});

const DOMAIN_PREFIXES = [
  "swarm_",
  "fs_",
  "session_",
  "profile_",
  "config_",
  "daemon_",
  "app_",
  "template_",
  "skill_",
] as const;

const APP_ONLY_TOOLS = [
  "session_ui_fetch",
  "session_ui_call",
  "session_ui_read_resource",
  "session_ui_wait",
] as const;

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> }).content;
  return content?.[0]?.text ?? "";
}

async function seedTemplate(target: Harness, name: string): Promise<string> {
  const cid = await importFiles(target.store, {
    ".bundle.yaml": canonicalJson({
      title: `Template ${name}`,
      entry: "template.json",
      type: ".bundle-type.yaml",
    }),
    ".bundle-type.yaml": canonicalJson(templateSchema),
    "template.json": JSON.stringify({
      version: 1,
      root: "project",
      render: { suffix: ".liquid" },
      parameters: {
        name: { type: "string", required: true },
        description: { type: "string", default: "" },
      },
    }),
    "project/README.md.liquid": "# {{ name }}\n",
  });
  await target.client.swarms.fsSet({
    kind: "template",
    swarm: LOCAL,
    name,
    source: cid,
  });
  return cid;
}

async function seedSkill(target: Harness, name: string): Promise<string> {
  const cid = await importFiles(target.store, {
    ".bundle.yaml": canonicalJson({
      title: name,
      entry: "SKILL.md",
      type: ".bundle-type.yaml",
    }),
    ".bundle-type.yaml": canonicalJson(skillType),
    "SKILL.md": `---\nname: ${name}\ndescription: Fixture skill\n---\n\n# ${name}\n`,
  });
  await target.client.swarms.fsSet({
    kind: "skill",
    swarm: LOCAL,
    global: true,
    skill: cid,
  });
  return cid;
}

describe(
  "TC-01: static tool set without dynamic pollution",
  { tags: ["unit"] },
  () => {
    it("keeps an identical static tool set across sessions and never emits tools/list_changed", async () => {
      harness = await startHarness({ startupTimeoutMs: 2_000, graceMs: 50 });
      installFakeSessionBackend(harness.registry);

      const clientA = await harness.connectClient({ name: "client-a" });
      const clientB = await harness.connectClient({ name: "client-b" });

      // The server advertises no listChanged capability, so no dynamic tool
      // updates can be announced in the first place.
      const capabilities = clientA.getServerCapabilities();
      expect(capabilities?.tools).toBeDefined();
      expect(
        (capabilities?.tools as { listChanged?: boolean } | undefined)
          ?.listChanged,
      ).toBeFalsy();

      const first = await clientA.listTools();
      const namesA = first.tools.map((tool) => tool.name).sort();
      const namesB = (await clientB.listTools()).tools
        .map((t) => t.name)
        .sort();
      expect(namesB).toEqual(namesA);

      // 7 domains are represented with the expected snake_case families.
      for (const prefix of DOMAIN_PREFIXES) {
        expect(
          namesA.some((name) => name.startsWith(prefix)),
          prefix,
        ).toBe(true);
      }
      const visible = namesA.filter(
        (name) => !(APP_ONLY_TOOLS as readonly string[]).includes(name),
      );
      expect(visible).toHaveLength(50);
      expect(visible.filter((n) => n.startsWith("swarm_"))).toHaveLength(9);
      expect(visible.filter((n) => n.startsWith("fs_"))).toHaveLength(6);
      expect(visible.filter((n) => n.startsWith("bundle_"))).toHaveLength(1);
      expect(visible.filter((n) => n.startsWith("history_"))).toHaveLength(1);
      expect(
        visible.filter(
          (n) => n.startsWith("session_") && !n.startsWith("session_ui_"),
        ),
      ).toHaveLength(11);
      expect(
        visible.filter(
          (n) =>
            n.startsWith("profile_") ||
            n === "config_get" ||
            n === "daemon_status",
        ),
      ).toHaveLength(4);
      expect(visible.filter((n) => n.startsWith("app_"))).toHaveLength(4);
      expect(visible.filter((n) => n.startsWith("binding_"))).toHaveLength(5);
      expect(visible.filter((n) => n.startsWith("template_"))).toHaveLength(4);
      expect(visible.filter((n) => n.startsWith("skill_"))).toHaveLength(5);

      // App-only tools are hidden from the model via `_meta.ui.visibility`.
      for (const hidden of APP_ONLY_TOOLS) {
        const tool = first.tools.find((entry) => entry.name === hidden);
        expect(tool, hidden).toBeDefined();
        const meta = tool!._meta as { ui?: { visibility?: string[] } };
        expect(meta.ui?.visibility).toEqual(["app"]);
      }

      const opened = await clientA.callTool({
        name: "session_open",
        arguments: {
          target: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        },
      });
      expect(opened.isError, textOf(opened)).toBeFalsy();
      const sessionId = (opened.structuredContent as { sessionId: string })
        .sessionId;

      const duringOpen = (await clientB.listTools()).tools.map((t) => t.name);
      expect(duringOpen.sort()).toEqual(namesA);

      const closed = await clientA.callTool({
        name: "session_close",
        arguments: { sessionId, save: false },
      });
      expect(closed.isError, textOf(closed)).toBeFalsy();

      const afterClose = (await clientA.listTools()).tools.map((t) => t.name);
      expect(afterClose.sort()).toEqual(namesA);
    });

    it("DR-07: documents bare console App name on daemon_status and session_exec without builtin://<app> remnants", async () => {
      harness = await startHarness();
      const client = await harness.connectClient({
        name: "system-console-nav",
      });
      const { tools } = await client.listTools();

      for (const tool of tools) {
        const serialized = JSON.stringify({
          description: tool.description,
          inputSchema: tool.inputSchema,
        });
        expect(serialized, tool.name).not.toContain("builtin://console");
        expect(serialized, tool.name).not.toContain("builtin://<app>");
        expect(serialized, tool.name).not.toContain("builtin://<name>");
      }

      const daemonStatus = tools.find((tool) => tool.name === "daemon_status");
      expect(daemonStatus?.description).toContain('"console"');
      expect(daemonStatus?.description).toContain("session_exec");
      expect(daemonStatus?.description).toContain("openBrowser: false");

      const sessionExec = tools.find((tool) => tool.name === "session_exec");
      expect(sessionExec?.description).toContain('"console"');
      expect(sessionExec?.description).toContain("openBrowser");

      const properties = (
        sessionExec?.inputSchema as {
          properties?: Record<string, { description?: string }>;
        }
      ).properties;
      expect(properties?.app?.description).toContain('"console"');
      expect(properties?.openBrowser?.description).toContain("false");
    });

    it("exposes server instructions and session tool descriptions warning against duplicate session_view calls", async () => {
      harness = await startHarness({ startupTimeoutMs: 2_000, graceMs: 50 });
      installFakeSessionBackend(harness.registry);
      const client = await harness.connectClient({
        name: "session-ui-guidance",
      });

      const instructions = client.getInstructions();
      expect(instructions).toBeTruthy();
      expect(instructions).toContain("session_open");
      expect(instructions).toContain("session_exec");
      expect(instructions).toMatch(/Do NOT call session_view immediately/i);

      const { tools } = await client.listTools();
      const sessionOpen = tools.find((tool) => tool.name === "session_open");
      const sessionExec = tools.find((tool) => tool.name === "session_exec");
      const sessionView = tools.find((tool) => tool.name === "session_view");

      expect(sessionOpen?.description).toContain("embedded MCP Apps UI");
      expect(sessionOpen?.description).toMatch(
        /Do NOT call session_view immediately/i,
      );
      expect(sessionExec?.description).toContain("embedded MCP Apps UI");
      expect(sessionExec?.description).toMatch(
        /Do NOT call session_view immediately/i,
      );
      expect(sessionView?.description).toMatch(/^Re-attach/i);
      expect(sessionView?.description).toMatch(
        /Do NOT call immediately after session_open or session_exec/i,
      );
      expect(sessionView?.description).not.toMatch(/^Open or re-attach/i);

      const opened = await client.callTool({
        name: "session_open",
        arguments: { target: "ipab://local/doc" },
      });
      expect(opened.isError, textOf(opened)).toBeFalsy();
      expect(textOf(opened)).toContain(
        "Embedded MCP Apps UI is already rendered in the host (do not call session_view).",
      );

      const execed = await client.callTool({
        name: "session_exec",
        arguments: { app: "bafyapp" },
      });
      expect(execed.isError, textOf(execed)).toBeFalsy();
      expect(textOf(execed)).toContain(
        "Embedded MCP Apps UI is already rendered in the host (do not call session_view).",
      );
    });
  },
);

describe(
  "TC-02: dual-shape returns and unified errors",
  { tags: ["unit"] },
  () => {
    it("returns readable content plus structuredContent and stable error codes", async () => {
      harness = await startHarness();
      const client = await harness.connectClient({ name: "tc02" });

      const ok = await client.callTool({
        name: "swarm_list",
        arguments: {},
      });
      expect(ok.isError).toBeFalsy();
      expect(textOf(ok).length).toBeGreaterThan(0);
      expect(ok.structuredContent).toBeTypeOf("object");

      const failure = await client.callTool({
        name: "fs_stat",
        arguments: { target: "ipab://local/definitely-missing-path" },
      });
      expect(failure.isError).toBe(true);
      const text = textOf(failure);
      expect(text).toMatch(/^\[[A-Z_]+\] /);
      const structured = failure.structuredContent as {
        code?: string;
        message?: string;
      };
      expect(structured.code).toMatch(/^[A-Z_]+$/);
      expect(structured.message?.length ?? 0).toBeGreaterThan(0);
      expect(text).toContain(structured.code!);
      expect("error" in structured).toBe(false);
    });
  },
);

describe("TC-03: unified target addressing", { tags: ["unit"] }, () => {
  it("resolves ipab:// URIs, explicit swarm+path and exact CIDs, rejecting invalid input", async () => {
    harness = await startHarness();
    const fixture = await content(harness.store, { hello: "world" });
    await harness.client.swarms.fsSet({
      kind: "fs",
      swarm: LOCAL,
      path: "/notes/hello",
      cid: fixture.root,
    });
    const client = await harness.connectClient({ name: "tc03" });

    const viaUri = await client.callTool({
      name: "fs_stat",
      arguments: { target: "ipab://local/notes/hello" },
    });
    expect(viaUri.isError, textOf(viaUri)).toBeFalsy();
    expect((viaUri.structuredContent as { cid?: string }).cid ?? "").toBe(
      fixture.root,
    );

    const viaPath = await client.callTool({
      name: "fs_stat",
      arguments: { swarm: LOCAL, path: "/notes/hello" },
    });
    expect(viaPath.isError, textOf(viaPath)).toBeFalsy();
    expect((viaPath.structuredContent as { cid?: string }).cid).toBe(
      fixture.root,
    );

    const viaCid = await client.callTool({
      name: "fs_stat",
      arguments: { target: fixture.root },
    });
    expect(viaCid.isError, textOf(viaCid)).toBeFalsy();

    const invalid = await client.callTool({
      name: "fs_stat",
      arguments: { target: "ipab://   " },
    });
    expect(invalid.isError).toBe(true);
  });
});

describe("TC-04: swarm_list and swarm_meta", { tags: ["unit"] }, () => {
  it("lists registered swarms including local and reports swarm metadata with headCid", async () => {
    harness = await startHarness();
    const client = await harness.connectClient({ name: "tc04" });

    const list = await client.callTool({ name: "swarm_list", arguments: {} });
    expect(list.isError, textOf(list)).toBeFalsy();
    const listed = list.structuredContent as {
      defaultSwarm?: string;
      swarms?: Array<{ alias?: string; local?: boolean; url?: string }>;
    };
    expect(listed.defaultSwarm).toBeTypeOf("string");
    expect(listed.swarms?.length).toBeGreaterThan(0);
    const local = listed.swarms?.find((entry) => entry.local === true);
    expect(local).toBeDefined();
    expect(local?.alias).toBe("local");

    const meta = await client.callTool({
      name: "swarm_meta",
      arguments: { swarm: LOCAL },
    });
    expect(meta.isError, textOf(meta)).toBeFalsy();
    const metaBody = meta.structuredContent as Record<string, unknown>;
    expect(metaBody.swarm).toBeTypeOf("string");
    expect(metaBody).toHaveProperty("headCid");
  });
});

describe(
  "TC-05: swarm_status, swarm_members and swarm_sync",
  { tags: ["unit"] },
  () => {
    it("reports connectivity, members and a refreshed head", async () => {
      harness = await startHarness();
      const client = await harness.connectClient({ name: "tc05" });

      const status = await client.callTool({
        name: "swarm_status",
        arguments: { swarm: LOCAL },
      });
      expect(status.isError, textOf(status)).toBeFalsy();
      const statusBody = status.structuredContent as Record<string, unknown>;
      expect(statusBody).toHaveProperty("reachable");
      expect(statusBody).toHaveProperty("transport");
      expect(statusBody).toHaveProperty("headCid");

      const members = await client.callTool({
        name: "swarm_members",
        arguments: { swarm: LOCAL },
      });
      expect(members.isError, textOf(members)).toBeFalsy();
      expect(
        Array.isArray(
          (members.structuredContent as { members?: unknown }).members,
        ),
      ).toBe(true);

      const sync = await client.callTool({
        name: "swarm_sync",
        arguments: { swarm: LOCAL },
      });
      expect(sync.isError, textOf(sync)).toBeFalsy();
      const syncBody = sync.structuredContent as Record<string, unknown>;
      expect(syncBody).toHaveProperty("headCid");
      expect(syncBody).toHaveProperty("updated");
    });
  },
);

describe("TC-06: fs_ls, fs_stat and fs_get reads", { tags: ["unit"] }, () => {
  it("enumerates directories, reports binding metadata and reads bundle content with truncation", async () => {
    harness = await startHarness();
    const fixture = await content(harness.store, { greeting: "hello world" });
    await harness.client.swarms.fsSet({
      kind: "fs",
      swarm: LOCAL,
      path: "/notes/hello",
      cid: fixture.root,
    });
    const client = await harness.connectClient({ name: "tc06" });

    const rootLs = await client.callTool({
      name: "fs_ls",
      arguments: { swarm: LOCAL, path: "/" },
    });
    expect(rootLs.isError, textOf(rootLs)).toBeFalsy();
    expect(textOf(rootLs)).toContain("at / in");
    expect(textOf(rootLs)).not.toContain("at  in");
    const rootEntries = (
      rootLs.structuredContent as {
        path?: string;
        entries?: Array<{ name?: string; kind?: string }>;
      }
    ).entries;
    expect(rootEntries?.find((entry) => entry.name === "notes")?.kind).toBe(
      "directory",
    );

    const ls = await client.callTool({
      name: "fs_ls",
      arguments: { swarm: LOCAL, path: "/notes" },
    });
    expect(ls.isError, textOf(ls)).toBeFalsy();
    const entries = (
      ls.structuredContent as {
        entries?: Array<{ name?: string; kind?: string }>;
      }
    ).entries;
    expect(entries?.some((entry) => entry.name === "hello")).toBe(true);

    const recLs = await client.callTool({
      name: "fs_ls",
      arguments: { swarm: LOCAL, path: "/", recursive: true },
    });
    expect(recLs.isError, textOf(recLs)).toBeFalsy();
    const recEntries = (
      recLs.structuredContent as {
        entries?: Array<{ path?: string; kind?: string }>;
      }
    ).entries;
    expect(recEntries?.find((entry) => entry.path === "notes")?.kind).toBe(
      "directory",
    );

    const stat = await client.callTool({
      name: "fs_stat",
      arguments: { swarm: LOCAL, path: "/notes/hello" },
    });
    expect(stat.isError, textOf(stat)).toBeFalsy();
    const statBody = stat.structuredContent as {
      exists?: boolean;
      cid?: string;
      schemaCid?: string;
    };
    expect(statBody.exists).toBe(true);
    expect(statBody.cid).toBe(fixture.root);
    expect(statBody.schemaCid).toBe(fixture.schema);

    const read = await client.callTool({
      name: "bundle_inspect",
      arguments: { target: fixture.root, filePath: "data.json" },
    });
    expect(read.isError, textOf(read)).toBeFalsy();
    const readBody = read.structuredContent as {
      cid?: string;
      files?: unknown;
      content?: string;
      truncated?: boolean;
    };
    expect(readBody.cid).toBe(fixture.root);
    expect(readBody.content).toContain("hello world");

    const truncated = await client.callTool({
      name: "bundle_inspect",
      arguments: { target: fixture.root, filePath: "data.json", maxBytes: 4 },
    });
    expect(truncated.isError, textOf(truncated)).toBeFalsy();
    const truncatedBody = truncated.structuredContent as {
      content?: string;
      truncated?: boolean;
    };
    expect(truncatedBody.truncated).toBe(true);
    expect((truncatedBody.content ?? "").length).toBeLessThanOrEqual(4);

    // ipfs://<CID> URI in metadata mode and filePath mode
    const ipfsMeta = await client.callTool({
      name: "bundle_inspect",
      arguments: { target: `ipfs://${fixture.root}` },
    });
    expect(ipfsMeta.isError, textOf(ipfsMeta)).toBeFalsy();
    const ipfsMetaBody = ipfsMeta.structuredContent as {
      cid?: string;
      schemaCid?: string;
    };
    expect(ipfsMetaBody.cid).toBe(fixture.root);
    expect(ipfsMetaBody.schemaCid).toBe(fixture.schema);

    const ipfsFile = await client.callTool({
      name: "bundle_inspect",
      arguments: { target: `ipfs://${fixture.root}`, filePath: "data.json" },
    });
    expect(ipfsFile.isError, textOf(ipfsFile)).toBeFalsy();
    const ipfsFileBody = ipfsFile.structuredContent as {
      cid?: string;
      content?: string;
    };
    expect(ipfsFileBody.cid).toBe(fixture.root);
    expect(ipfsFileBody.content).toContain("hello world");

    // Invalid ipfs:// URIs return clean INVALID_ARGUMENT errors
    for (const badUri of [
      "ipfs://",
      "ipfs://not-a-cid",
      `ipfs://${fixture.root}/data.json`,
    ]) {
      const bad = await client.callTool({
        name: "bundle_inspect",
        arguments: { target: badUri },
      });
      expect(bad.isError).toBe(true);
      expect(textOf(bad)).toContain("INVALID_ARGUMENT");
      expect(textOf(bad)).not.toContain("INTERNAL_ERROR");
      expect(textOf(bad)).not.toContain("ENOENT");
    }
  });
});

describe(
  "TC-07: fs_set and fs_rm optimistic locking",
  { tags: ["unit"] },
  () => {
    it("writes and removes bindings when expectedCid matches and reports PATH_CONFLICT otherwise", async () => {
      harness = await startHarness();
      const first = await content(harness.store, { version: 1 });
      const second = await content(harness.store, { version: 2 });
      const client = await harness.connectClient({ name: "tc07" });

      const set = await client.callTool({
        name: "fs_set",
        arguments: { target: `ipab://local/notes/locked`, cid: first.root },
      });
      expect(set.isError, textOf(set)).toBeFalsy();

      const conflict = await client.callTool({
        name: "fs_set",
        arguments: {
          target: `ipab://local/notes/locked`,
          cid: second.root,
          expectedCid: second.root,
        },
      });
      expect(conflict.isError).toBe(true);
      expect(textOf(conflict)).toContain("PATH_CONFLICT");

      const updated = await client.callTool({
        name: "fs_set",
        arguments: {
          target: `ipab://local/notes/locked`,
          cid: second.root,
          expectedCid: first.root,
        },
      });
      expect(updated.isError, textOf(updated)).toBeFalsy();

      const badRemove = await client.callTool({
        name: "fs_rm",
        arguments: {
          target: `ipab://local/notes/locked`,
          expectedCid: first.root,
        },
      });
      expect(badRemove.isError).toBe(true);
      expect(textOf(badRemove)).toContain("PATH_CONFLICT");

      const removed = await client.callTool({
        name: "fs_rm",
        arguments: {
          target: `ipab://local/notes/locked`,
          expectedCid: second.root,
        },
      });
      expect(removed.isError, textOf(removed)).toBeFalsy();

      const gone = await client.callTool({
        name: "fs_stat",
        arguments: { target: `ipab://local/notes/locked` },
      });
      const goneBody = gone.structuredContent as { exists?: boolean };
      expect(goneBody.exists === false || gone.isError).toBe(true);

      // Invalid cid / expectedCid name the offending parameter and do not leak CLI help text.
      const badCid = await client.callTool({
        name: "fs_set",
        arguments: {
          target: `ipab://local/notes/locked`,
          cid: "not-a-cid",
        },
      });
      expect(badCid.isError).toBe(true);
      expect(textOf(badCid)).toContain("VALIDATION_ERROR");
      expect(textOf(badCid)).toContain('"cid"');
      expect(textOf(badCid)).not.toContain("ipab --help");

      const badExpectSet = await client.callTool({
        name: "fs_set",
        arguments: {
          target: `ipab://local/notes/locked`,
          cid: first.root,
          expectedCid: "bad-expect",
        },
      });
      expect(badExpectSet.isError).toBe(true);
      expect(textOf(badExpectSet)).toContain("VALIDATION_ERROR");
      expect(textOf(badExpectSet)).toContain('"expectedCid"');
      expect(textOf(badExpectSet)).not.toContain("ipab --help");

      const badExpectRm = await client.callTool({
        name: "fs_rm",
        arguments: {
          target: `ipab://local/notes/locked`,
          expectedCid: "bad-expect",
        },
      });
      expect(badExpectRm.isError).toBe(true);
      expect(textOf(badExpectRm)).toContain("VALIDATION_ERROR");
      expect(textOf(badExpectRm)).toContain('"expectedCid"');
      expect(textOf(badExpectRm)).not.toContain("ipab --help");
    });
  },
);

describe(
  "TC-08: fs_search, fs_pin and history_list",
  { tags: ["unit"] },
  () => {
    it("searches the swarm, manages local pins and reports run history", async () => {
      harness = await startHarness();
      const fixture = await content(harness.store, { searchable: "needle" });
      await harness.client.swarms.fsSet({
        kind: "fs",
        swarm: LOCAL,
        path: "/notes/searchable",
        cid: fixture.root,
      });
      const client = await harness.connectClient({ name: "tc08" });

      const search = await client.callTool({
        name: "fs_search",
        arguments: { query: "searchable", swarm: LOCAL },
      });
      expect(search.isError, textOf(search)).toBeFalsy();
      const searchItems = (
        search.structuredContent as {
          items?: Array<{
            target?: string;
            cid?: string | null;
            schemaCid?: string | null;
          }>;
        }
      ).items;
      expect(Array.isArray(searchItems)).toBe(true);
      expect(searchItems!.length).toBeGreaterThanOrEqual(1);
      const matched = searchItems!.find((item) => item.cid === fixture.root);
      expect(matched).toBeDefined();
      expect(matched!.target).toBeTypeOf("string");
      expect(matched!.target).toContain("searchable");
      expect(matched!.cid).toBe(fixture.root);
      expect(matched!.schemaCid).toBeTypeOf("string");
      expect(matched!.schemaCid!.length).toBeGreaterThan(0);

      const pinned = await client.callTool({
        name: "fs_pin",
        arguments: { action: "pin", ref: fixture.root },
      });
      expect(pinned.isError).toBe(true);
      expect(textOf(pinned)).toContain("TOOL_NOT_FOUND");

      const history = await client.callTool({
        name: "history_list",
        arguments: { limit: 5 },
      });
      expect(history.isError, textOf(history)).toBeFalsy();
      expect(
        "items" in (history.structuredContent as Record<string, unknown>) ||
          "runs" in (history.structuredContent as Record<string, unknown>),
      ).toBe(true);
    });
  },
);

describe("TC-09: profile_get and profile_update", { tags: ["unit"] }, () => {
  it("reads identity and persists name and description updates", async () => {
    home = await mkdtemp(join(await realpath(tmpdir()), "ipab-profile-home-"));
    const env = { HOME: home, USERPROFILE: home };
    await accountIdentity(env, true);
    harness = await startHarness({ env });
    const client = await harness.connectClient({ name: "tc09" });

    const before = await client.callTool({
      name: "profile_get",
      arguments: {},
    });
    expect(before.isError, textOf(before)).toBeFalsy();
    const expectedIdentityId = (
      before.structuredContent as { identityId?: string }
    ).identityId;
    expect(expectedIdentityId).toBeTruthy();

    const updated = await client.callTool({
      name: "profile_update",
      arguments: { name: "Daemon Tester", description: "integration fixture" },
    });
    expect(updated.isError, textOf(updated)).toBeFalsy();
    const updatedBody = updated.structuredContent as {
      identityId?: string;
      name?: string;
      description?: string;
      updated?: boolean;
    };
    expect(updatedBody.identityId).toBe(expectedIdentityId);
    expect(updatedBody.name).toBe("Daemon Tester");
    expect(textOf(updated)).toContain(
      `Updated profile for ${expectedIdentityId}.`,
    );

    const after = await client.callTool({
      name: "profile_get",
      arguments: {},
    });
    const body = after.structuredContent as { name?: string };
    expect(body.name).toBe("Daemon Tester");
  });
});

describe(
  "TC-10: config_get redaction and daemon_status",
  { tags: ["unit"] },
  () => {
    it("redacts secrets in configuration and reports accurate daemon runtime counters", async () => {
      harness = await startHarness({
        env: {
          IPAB_POINTERS_API_KEY: Buffer.alloc(32, 7).toString("base64url"),
        },
      });
      installFakeSessionBackend(harness.registry);
      const client = await harness.connectClient({ name: "tc10" });

      const config = await client.callTool({
        name: "config_get",
        arguments: {},
      });
      expect(config.isError, textOf(config)).toBeFalsy();
      expect(JSON.stringify(config.structuredContent)).not.toContain(
        Buffer.alloc(32, 7).toString("base64url"),
      );

      const opened = await client.callTool({
        name: "session_open",
        arguments: {
          target: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        },
      });
      expect(opened.isError, textOf(opened)).toBeFalsy();

      const status = await client.callTool({
        name: "daemon_status",
        arguments: {},
      });
      expect(status.isError, textOf(status)).toBeFalsy();
      const body = status.structuredContent as {
        pid?: number;
        startedAt?: string;
        activeSessions?: number;
        detachedSessions?: number;
        activeViewports?: number;
        maxSessions?: number;
        activeSlots?: number;
        tierCounts?: {
          foreground?: number;
          backgroundRetained?: number;
          backgroundReclaimable?: number;
        };
        memoryPressure?: {
          state?: string;
          daemonRssBytes?: number;
        };
        recentReclaims?: unknown[];
      };
      expect(body.pid).toBe(process.pid);
      expect(body.startedAt).toBeTypeOf("string");
      expect(body.activeSessions).toBe(1);
      expect(body.detachedSessions).toBe(0);
      expect(body.activeViewports).toBeGreaterThanOrEqual(1);
      expect(body.maxSessions).toBeGreaterThanOrEqual(1);
      expect(body.activeSlots).toBe(1);
      expect(body.tierCounts).toMatchObject({
        foreground: 1,
        backgroundRetained: 0,
        backgroundReclaimable: 0,
      });
      expect(body.memoryPressure?.state).toBe("normal");
      expect(body.memoryPressure?.daemonRssBytes).toBeGreaterThan(0);
      expect(Array.isArray(body.recentReclaims)).toBe(true);
    });
  },
);

describe(
  "TC-11: app_list, app_resolve and app_associate",
  { tags: ["unit"] },
  () => {
    it("lists registered apps, resolves by schema and binds or unbinds associations", async () => {
      harness = await startHarness();
      const schema = await content(harness.store, { value: "typed" });
      const appCid = await importFiles(harness.store, {
        ".bundle.yaml": canonicalJson({
          title: "Fixture App",
          entry: "app.json",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": canonicalJson(appSchema),
        "app.json": JSON.stringify({
          name: "Fixture App",
          version: "0.0.0",
          description: "",
          entry: "resources/app.cjs",
        }),
        "resources/app.cjs": "module.exports = {};",
      });
      const client = await harness.connectClient({ name: "tc11" });

      const associated = await client.callTool({
        name: "binding_set",
        arguments: {
          schemaCid: schema.schema,
          appRef: appCid,
          swarm: LOCAL,
        },
      });
      expect(associated.isError, textOf(associated)).toBeFalsy();

      const list = await client.callTool({
        name: "app_list",
        arguments: { swarm: LOCAL },
      });
      expect(list.isError, textOf(list)).toBeFalsy();
      expect(
        Array.isArray((list.structuredContent as { apps?: unknown }).apps),
      ).toBe(true);

      const resolved = await client.callTool({
        name: "binding_resolve",
        arguments: { schemaCid: schema.schema, swarm: LOCAL },
      });
      expect(resolved.isError, textOf(resolved)).toBeFalsy();
      expect(
        (resolved.structuredContent as { appCid?: string }).appCid,
      ).toBeTruthy();

      const removed = await client.callTool({
        name: "binding_rm",
        arguments: {
          schemaCid: schema.schema,
          swarm: LOCAL,
        },
      });
      expect(removed.isError, textOf(removed)).toBeFalsy();

      // Installing into a real Agent home is a deployment concern (TC-49..TC-56).
      // Here we only require that an unavailable/unwritable agent home is
      // reported explicitly instead of being silently treated as success.
      const sync = await client.callTool({
        name: "skill_sync",
        arguments: { swarm: LOCAL },
      });
      if (sync.isError) {
        expect(textOf(sync)).toContain("Skills synchronization failed");
      } else {
        expect(sync.structuredContent).toHaveProperty("sync");
      }
    });
  },
);

describe(
  "TC-12: template_list, template_inspect and template_set",
  { tags: ["unit"] },
  () => {
    it("enumerates templates and inspects their directory tree", async () => {
      harness = await startHarness();
      await seedTemplate(harness, "fixture-template");
      const client = await harness.connectClient({ name: "tc12-read" });

      const list = await client.callTool({
        name: "template_list",
        arguments: { swarm: LOCAL },
      });
      expect(list.isError, textOf(list)).toBeFalsy();
      const templates = (
        list.structuredContent as { templates?: Array<{ name?: string }> }
      ).templates;
      expect(Array.isArray(templates)).toBe(true);
      const listedName = templates![0]!.name!;
      expect(listedName).toContain("fixture-template");

      // Inspect by short name
      const inspect = await client.callTool({
        name: "template_inspect",
        arguments: { template: "fixture-template", swarm: LOCAL },
      });
      expect(inspect.isError, textOf(inspect)).toBeFalsy();

      // Inspect by full Swarm path returned directly by template_list (MCP-001)
      const inspectByFullPath = await client.callTool({
        name: "template_inspect",
        arguments: { template: listedName, swarm: LOCAL },
      });
      expect(inspectByFullPath.isError, textOf(inspectByFullPath)).toBeFalsy();
      expect(
        (inspectByFullPath.structuredContent as { cid?: string }).cid,
      ).toBe((inspect.structuredContent as { cid?: string }).cid);

      // Inspect by ipab:// URI
      const inspectByUri = await client.callTool({
        name: "template_inspect",
        arguments: { template: `ipab://local/${listedName}`, swarm: LOCAL },
      });
      expect(inspectByUri.isError, textOf(inspectByUri)).toBeFalsy();
      expect((inspectByUri.structuredContent as { cid?: string }).cid).toBe(
        (inspect.structuredContent as { cid?: string }).cid,
      );
    });

    it("maintains template registrations via template_set and template_rm", async () => {
      harness = await startHarness();
      const cid = await seedTemplate(harness, "fixture-template");
      const client = await harness.connectClient({ name: "tc12-write" });

      const set = await client.callTool({
        name: "template_set",
        arguments: {
          name: "another-template",
          cid,
          swarm: LOCAL,
        },
      });
      expect(set.isError, textOf(set)).toBeFalsy();

      const removed = await client.callTool({
        name: "template_rm",
        arguments: {
          name: "another-template",
          swarm: LOCAL,
        },
      });
      expect(removed.isError, textOf(removed)).toBeFalsy();
    }, 15_000);
  },
);

describe(
  "TC-13: skill_list, skill_get, skill_set and skill_sync",
  { tags: ["unit"] },
  () => {
    it("filters skills by type, reads bodies and maintains bindings", async () => {
      home = await mkdtemp(join(await realpath(tmpdir()), "ipab-skill-home-"));
      harness = await startHarness({
        env: { HOME: home, USERPROFILE: home },
      });
      const client = await harness.connectClient({ name: "tc13" });

      const cid = await seedSkill(harness, "fixture-skill");

      const list = await client.callTool({
        name: "skill_list",
        arguments: { swarm: LOCAL },
      });
      expect(list.isError, textOf(list)).toBeFalsy();
      const skills = (
        list.structuredContent as {
          skills?: Array<{ name?: string; cid?: string }>;
        }
      ).skills;
      expect(Array.isArray(skills)).toBe(true);
      expect(skills!.length).toBeGreaterThan(0);

      // Read the body by exact content CID (the stable skill identity).
      const read = await client.callTool({
        name: "skill_get",
        arguments: { skill: cid, swarm: LOCAL },
      });
      expect(read.isError, textOf(read)).toBeFalsy();
      expect(JSON.stringify(read.structuredContent)).toContain("fixture-skill");

      // Read by short skill name and full Swarm path from skill_list (MCP-002).
      const readByShortName = await client.callTool({
        name: "skill_get",
        arguments: { skill: "fixture-skill", swarm: LOCAL },
      });
      expect(readByShortName.isError, textOf(readByShortName)).toBeFalsy();
      expect((readByShortName.structuredContent as { cid?: string }).cid).toBe(
        cid,
      );

      const fullSkillPath = skills![0]!.name!;
      const readByFullPath = await client.callTool({
        name: "skill_get",
        arguments: { skill: fullSkillPath, swarm: LOCAL },
      });
      expect(readByFullPath.isError, textOf(readByFullPath)).toBeFalsy();
      expect((readByFullPath.structuredContent as { cid?: string }).cid).toBe(
        cid,
      );

      const readByUri = await client.callTool({
        name: "skill_get",
        arguments: { skill: `ipab://local/${fullSkillPath}`, swarm: LOCAL },
      });
      expect(readByUri.isError, textOf(readByUri)).toBeFalsy();
      expect((readByUri.structuredContent as { cid?: string }).cid).toBe(cid);

      const set = await client.callTool({
        name: "skill_set",
        arguments: {
          name: "another-skill",
          cid,
          swarm: LOCAL,
        },
      });
      expect(set.isError, textOf(set)).toBeFalsy();

      // Removal targets the global binding name reported by `skill_list`
      // (which reports the full `ipab/skills/global/<name>` path).
      const globalName = skills![0]!.name?.split("/").pop();
      expect(globalName).toBeTypeOf("string");
      const removed = await client.callTool({
        name: "skill_rm",
        arguments: {
          name: globalName,
          swarm: LOCAL,
        },
      });
      expect(removed.isError, textOf(removed)).toBeFalsy();
    });

    it("syncs skills to the isolated agent home or reports failure explicitly", async () => {
      home = await mkdtemp(join(await realpath(tmpdir()), "ipab-skill-home-"));
      harness = await startHarness({
        env: { HOME: home, USERPROFILE: home },
      });
      const client = await harness.connectClient({ name: "tc13-sync" });

      // Installing into a real Agent home is a deployment concern (TC-49..TC-56).
      // Here we only require that an unavailable/unwritable agent home is
      // reported explicitly instead of being silently treated as success.
      const sync = await client.callTool({
        name: "skill_sync",
        arguments: { swarm: LOCAL },
      });
      if (sync.isError) {
        expect(textOf(sync)).toContain("Skills synchronization failed");
      } else {
        expect(sync.structuredContent).toHaveProperty("sync");
      }
    });

    it("dispatches fs_cat, fs_ls, and fs_stat via MCP with minimal and full options", async () => {
      harness = await startHarness();
      const client = await harness.connectClient({ name: "tc-fs-cat-mcp" });
      const cid = await importFiles(harness.store, {
        "hello.txt": "0123456789abcdef",
      });
      const setRes = await client.callTool({
        name: "fs_set",
        arguments: { target: "ipab://local/cat-mcp/dir", cid },
      });
      expect(setRes.isError, textOf(setRes)).toBeFalsy();

      // fs_cat with all optional arguments + truncation
      const catFull = await client.callTool({
        name: "fs_cat",
        arguments: {
          target: "ipab://local/cat-mcp/dir/hello.txt",
          swarm: LOCAL,
          path: "cat-mcp/dir/hello.txt",
          offset: 2,
          maxBytes: 4,
          raw: true,
        },
      });
      expect(catFull.isError, textOf(catFull)).toBeFalsy();
      expect(textOf(catFull)).toContain("truncated");

      // fs_cat with minimal arguments (non-truncated)
      const catMin = await client.callTool({
        name: "fs_cat",
        arguments: { target: `ipfs://${cid}/hello.txt` },
      });
      expect(catMin.isError, textOf(catMin)).toBeFalsy();
      expect(textOf(catMin)).toContain("16 byte(s)");

      // fs_ls with ipfs:// target + recursive + all
      const lsIpfs = await client.callTool({
        name: "fs_ls",
        arguments: { target: `ipfs://${cid}`, recursive: true, all: true },
      });
      expect(lsIpfs.isError, textOf(lsIpfs)).toBeFalsy();
      expect(textOf(lsIpfs)).toContain(`ipfs://${cid}`);

      // fs_ls with swarm + path
      const lsSwarm = await client.callTool({
        name: "fs_ls",
        arguments: { swarm: LOCAL, path: "cat-mcp/dir", all: true },
      });
      expect(lsSwarm.isError, textOf(lsSwarm)).toBeFalsy();

      // fs_stat with target + swarm + path
      const statRes = await client.callTool({
        name: "fs_stat",
        arguments: {
          swarm: LOCAL,
          path: "cat-mcp/dir/hello.txt",
        },
      });
      expect(statRes.isError, textOf(statRes)).toBeFalsy();

      // fs_stat with ipfs:// target
      const statIpfs = await client.callTool({
        name: "fs_stat",
        arguments: { target: `ipfs://${cid}/hello.txt` },
      });
      expect(statIpfs.isError, textOf(statIpfs)).toBeFalsy();
    });
  },
);

describe(
  "TC-20: MCP session_close unified 4-outcome semantics & save:true migration",
  { tags: ["unit"] },
  () => {
    it("returns structured 4-outcome responses and rejects save:true with VALIDATION_ERROR", async () => {
      harness = await startHarness({ startupTimeoutMs: 2_000, graceMs: 50 });
      installFakeSessionBackend(harness.registry);
      const client = await harness.connectClient({ name: "close-client" });

      const opened = await client.callTool({
        name: "session_open",
        arguments: {
          target: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        },
      });
      expect(opened.isError, textOf(opened)).toBeFalsy();
      const sessionId = (opened.structuredContent as { sessionId: string })
        .sessionId;

      // Legacy save:true is rejected with VALIDATION_ERROR migration message.
      const saveTrue = await client.callTool({
        name: "session_close",
        arguments: { sessionId, save: true },
      });
      expect(saveTrue.isError).toBe(true);
      expect(textOf(saveTrue)).toContain("save");

      const spy = vi.spyOn(harness.registry, "requestGracefulShutdown");

      // 1. rejected
      spy.mockResolvedValueOnce({
        sessionId,
        status: "active",
        saved: false,
        outputCid: null,
        negotiation: {
          outcome: "rejected",
          decision: "rejected",
          appReason: "draft save failed: disk full",
          appCode: "DRAFT_SAVE_FAILED",
          timeoutPhase: null,
          usedLegacyFallback: false,
          exitCode: null,
          signal: null,
        },
      });
      const rejected = await client.callTool({
        name: "session_close",
        arguments: { sessionId },
      });
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent).toMatchObject({
        outcome: "rejected",
        appReason: "draft save failed: disk full",
        appCode: "DRAFT_SAVE_FAILED",
        canForceKill: true,
      });

      // 2. timed_out
      spy.mockResolvedValueOnce({
        sessionId,
        status: "active",
        saved: false,
        outputCid: null,
        negotiation: {
          outcome: "timed_out",
          decision: "no_response",
          appReason: "no response",
          appCode: "NEGOTIATION_TIMEOUT",
          timeoutPhase: "negotiation_response",
          usedLegacyFallback: false,
          exitCode: null,
          signal: null,
        },
      });
      const timedOut = await client.callTool({
        name: "session_close",
        arguments: { sessionId, save: false },
      });
      expect(timedOut.isError).toBe(true);
      expect(timedOut.structuredContent).toMatchObject({
        outcome: "timed_out",
        timeoutPhase: "negotiation_response",
        canForceKill: true,
      });

      // 3. exited_abnormally
      spy.mockResolvedValueOnce({
        sessionId,
        status: "crashed",
        saved: false,
        outputCid: null,
        negotiation: {
          outcome: "exited_abnormally",
          decision: "accepted",
          appReason: null,
          appCode: null,
          timeoutPhase: null,
          usedLegacyFallback: false,
          exitCode: 2,
          signal: null,
        },
      });
      const abnormal = await client.callTool({
        name: "session_close",
        arguments: { sessionId },
      });
      expect(abnormal.isError).toBe(true);
      expect(abnormal.structuredContent).toMatchObject({
        outcome: "exited_abnormally",
        exitCode: 2,
        signal: null,
      });

      // 4. exited_gracefully
      spy.mockResolvedValueOnce({
        sessionId,
        status: "finished",
        saved: true,
        outputCid:
          "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        negotiation: {
          outcome: "exited_gracefully",
          decision: "accepted",
          appReason: "draft suspended",
          appCode: "DRAFT_SUSPENDED",
          timeoutPhase: null,
          usedLegacyFallback: false,
          exitCode: 0,
          signal: null,
        },
      });
      const ok = await client.callTool({
        name: "session_close",
        arguments: { sessionId },
      });
      expect(ok.isError).toBeFalsy();
      expect(ok.structuredContent).toMatchObject({
        outcome: "exited_gracefully",
        status: "finished",
        outputCid:
          "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      });
      spy.mockRestore();

      // Verify MCP tool schema & description polish contracts (MCP-003, MCP-004).
      const listedTools = await client.listTools();
      const byName = new Map(listedTools.tools.map((t) => [t.name, t]));
      const closeProps = (
        byName.get("session_close")?.inputSchema as
          { properties?: Record<string, unknown> } | undefined
      )?.properties;
      expect(closeProps).toBeDefined();
      expect(Object.hasOwn(closeProps!, "save")).toBe(false);
      expect(byName.get("fs_search")?.description).toContain(
        "Bundle manifest metadata",
      );
      expect(byName.get("fs_stat")?.description).toContain("expectedCid");
      expect(byName.get("bundle_inspect")?.description).toContain(
        "fs_stat.cid",
      );
      expect(byName.get("swarm_rm")).toBeDefined();
      expect(byName.get("history_list")).toBeDefined();
      expect(byName.get("binding_resolve")).toBeDefined();
      expect(byName.get("binding_set")).toBeDefined();
      expect(byName.get("binding_rm")).toBeDefined();
      expect(byName.get("template_rm")).toBeDefined();
      expect(byName.get("skill_rm")).toBeDefined();
      expect(
        (
          byName.get("swarm_sync")?.inputSchema as
            { properties?: { swarm?: { description?: string } } } | undefined
        )?.properties?.swarm?.description,
      ).toContain("defaults to current default Swarm");

      // Closed/finished session reports archived: true when includeArchived: true.
      await client.callTool({
        name: "session_close",
        arguments: { sessionId },
      });
      const archivedList = await client.callTool({
        name: "session_list",
        arguments: { includeArchived: true },
      });
      expect(archivedList.isError, textOf(archivedList)).toBeFalsy();
      const archivedSessions = (
        archivedList.structuredContent as {
          sessions?: Array<{
            sessionId?: string;
            status?: string;
            archived?: boolean;
          }>;
        }
      ).sessions;
      const closedEntry = archivedSessions?.find(
        (s) => s.sessionId === sessionId,
      );
      expect(closedEntry?.status).toBe("finished");
      expect(closedEntry?.archived).toBe(true);
    });
  },
);

describe(
  "TC-13 / Session retention & viewport liveness via MCP",
  { tags: ["unit"] },
  () => {
    it("declares, renews, and releases operator retention via session_retention_set and surfaces additive fields", async () => {
      harness = await startHarness({ startupTimeoutMs: 2_000, graceMs: 50 });
      installFakeSessionBackend(harness.registry);
      const client = await harness.connectClient({ name: "retention-mcp" });

      const listed = await client.listTools();
      const retentionTool = listed.tools.find(
        (t) => t.name === "session_retention_set",
      );
      expect(retentionTool).toBeDefined();
      expect(
        (retentionTool!.inputSchema as { required?: string[] }).required,
      ).toEqual(["sessionId", "reason"]);

      const opened = await client.callTool({
        name: "session_open",
        arguments: {
          target: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        },
      });
      expect(opened.isError, textOf(opened)).toBeFalsy();
      const sessionId = (opened.structuredContent as { sessionId: string })
        .sessionId;

      // Invalid ttlSeconds rejected cleanly
      const badTtl = await client.callTool({
        name: "session_retention_set",
        arguments: { sessionId, reason: "test", ttlSeconds: 0 },
      });
      expect(badTtl.isError).toBe(true);

      // Declare operator retention
      const retained = await client.callTool({
        name: "session_retention_set",
        arguments: {
          sessionId,
          reason: "Long background export",
          ttlSeconds: 300,
        },
      });
      expect(retained.isError, textOf(retained)).toBeFalsy();
      const retainedBody = retained.structuredContent as {
        sessionId: string;
        retention: {
          active: boolean;
          owner: string;
          reason: string;
          ttlMs: number;
        };
        lifecycleTier: string;
      };
      expect(retainedBody.sessionId).toBe(sessionId);
      expect(retainedBody.retention).toMatchObject({
        active: true,
        owner: "operator",
        reason: "Long background export",
        ttlMs: 300_000,
      });

      // session_list & session_inspect expose additive pressure/retention metadata
      const listedSessions = await client.callTool({
        name: "session_list",
        arguments: {},
      });
      expect(listedSessions.isError).toBeFalsy();
      const summary = (
        listedSessions.structuredContent as {
          sessions: Array<Record<string, unknown>>;
        }
      ).sessions.find((s) => s.sessionId === sessionId);
      expect(summary).toMatchObject({
        lifecycleTier: "foreground",
        reclaimable: false,
        backgroundRetention: {
          active: true,
          owner: "operator",
          reason: "Long background export",
        },
      });
      expect(typeof summary?.lastActivityAt).toBe("string");

      const inspected = await client.callTool({
        name: "session_inspect",
        arguments: { sessionId },
      });
      expect(inspected.isError).toBeFalsy();
      const inspectedSession = (
        inspected.structuredContent as { session: Record<string, unknown> }
      ).session;
      expect(inspectedSession.backgroundRetention).toMatchObject({
        active: true,
        owner: "operator",
        reason: "Long background export",
      });

      // Release via reason: null
      const released = await client.callTool({
        name: "session_retention_set",
        arguments: { sessionId, reason: null },
      });
      expect(released.isError, textOf(released)).toBeFalsy();
      expect(released.structuredContent).toMatchObject({
        sessionId,
        retention: null,
        released: true,
      });

      // Second release is idempotent (released: false)
      const releasedAgain = await client.callTool({
        name: "session_retention_set",
        arguments: { sessionId, reason: null },
      });
      expect(releasedAgain.isError).toBeFalsy();
      expect(releasedAgain.structuredContent).toMatchObject({
        sessionId,
        retention: null,
        released: false,
      });
    });

    it("passes viewportId on session_ui_fetch and session_ui_read_resource, but not on session_ui_wait", async () => {
      harness = await startHarness({ startupTimeoutMs: 2_000, graceMs: 50 });
      installFakeSessionBackend(harness.registry);
      const client = await harness.connectClient({ name: "vp-liveness" });

      const opened = await client.callTool({
        name: "session_open",
        arguments: {
          target: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        },
      });
      expect(opened.isError, textOf(opened)).toBeFalsy();
      const sessionId = (opened.structuredContent as { sessionId: string })
        .sessionId;

      const touchSpy = vi.spyOn(
        harness.registry as unknown as {
          touchSessionViewport: (sid: string, vpId: string) => void;
        },
        "touchSessionViewport",
      );

      // Passive wait must NOT refresh attachedViewports
      const waited = await client.callTool({
        name: "session_ui_wait",
        arguments: { sessionId, afterSeq: 0, timeoutMs: 0 },
      });
      expect(waited.isError, textOf(waited)).toBeFalsy();
      expect(touchSpy).not.toHaveBeenCalled();

      // Passive list / inspect / daemon_status must NOT refresh attachedViewports
      await client.callTool({ name: "session_list", arguments: {} });
      await client.callTool({
        name: "session_inspect",
        arguments: { sessionId },
      });
      await client.callTool({ name: "daemon_status", arguments: {} });
      expect(touchSpy).not.toHaveBeenCalled();

      // Active UI fetch MUST pass viewportId and touch attachedViewports
      const fetched = await client.callTool({
        name: "session_ui_fetch",
        arguments: { sessionId },
      });
      expect(fetched.isError, textOf(fetched)).toBeFalsy();
      expect(touchSpy).toHaveBeenCalledTimes(1);

      // Active UI resource read MUST pass viewportId and touch attachedViewports
      const readRes = await client.callTool({
        name: "session_ui_read_resource",
        arguments: { sessionId, uri: "ui://fake-app/view" },
      });
      expect(readRes.isError, textOf(readRes)).toBeFalsy();
      expect(touchSpy).toHaveBeenCalledTimes(2);
    });
  },
);
