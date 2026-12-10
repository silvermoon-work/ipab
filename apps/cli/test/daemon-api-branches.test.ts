import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { canonicalJson, encodeSchema, type BundleType } from "@ipab/bundle";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { CarBlockIterator } from "@ipld/car/iterator";
import { ScopeApiError } from "@ipab/bundle/pointer/scope";
import { IpfsStore } from "@ipab/ipfs-store";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { createDaemonApiHandler, DaemonService } from "../src/daemon-api.js";
import { SessionRegistryError } from "../src/daemon-session-registry.js";
import { HostError } from "../src/errors.js";
import type * as IdentityModule from "../src/identity.js";
import { accountIdentity } from "../src/identity.js";
import * as skillsModule from "../src/skills.js";
import { skillType } from "../src/skill-definition.js";
import * as skillSources from "../src/skill-source.js";
import { templateSchema } from "../src/template-definition.js";
import * as templateSources from "../src/template-source.js";
import { seedTemplateNames } from "../src/template-source.js";
import { app, content, importFiles, schemaCar } from "./helpers.js";

vi.mock("../src/identity.js", async (original) => {
  const identity = await original<typeof IdentityModule>();
  return { ...identity, secureNew: identity.protectedPath };
});

vi.mock("../src/state-storage-windows.js", () => ({
  windowsStateAccess: (root: string, _entries: string[], action: string) => {
    if (action === "prepare") mkdirSync(root, { recursive: true });
    return false;
  },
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

beforeAll(async () => {
  const seedTemplates = new Map<
    (typeof seedTemplateNames)[number],
    Awaited<ReturnType<typeof templateSources.seedTemplateSource>>
  >();
  for (const selector of seedTemplateNames) {
    seedTemplates.set(
      selector,
      await tinySeedFixture(
        `Branches ${selector}`,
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
  const seedSkill = await tinySeedFixture(
    "ipab",
    "SKILL.md",
    skillType,
    "---\nname: ipab\ndescription: Local fixture skill\n---\n\n# ipab\n",
  );
  vi.spyOn(templateSources, "seedTemplateSource").mockImplementation(
    (selector) => {
      const source = seedTemplates.get(selector);
      if (!source)
        return Promise.reject(new Error("Missing local template fixture"));
      return Promise.resolve(source);
    },
  );
  vi.spyOn(skillSources, "seedSkillSource").mockResolvedValue(seedSkill);
});

afterAll(() => {
  vi.restoreAllMocks();
});

interface TestEnv {
  root: string;
  stateDir: string;
  store: IpfsStore;
  service: DaemonService;
  server: Server;
  baseUrl: string;
  diagnostics: string[];
  swarmChanges: Array<string | undefined>;
  close: () => Promise<void>;
}

async function createTestEnv(): Promise<TestEnv> {
  const root = await mkdtemp(
    join(await realpath(tmpdir()), "ipab-daemon-branches-"),
  );
  const homeDir = join(root, "home");
  await mkdir(homeDir, { recursive: true });
  const stateDir = join(root, "state");
  const store = new IpfsStore({
    backend: "local",
    dataDir: join(root, "blocks"),
  });
  const diagnostics: string[] = [];
  const swarmChanges: Array<string | undefined> = [];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    IPAB_STATE_DIR: stateDir,
    IPAB_LOCAL_STORE_DIR: join(root, "blocks"),
  };
  await accountIdentity(env, true);
  const service = await DaemonService.create({
    stateDir,
    env,
    store,
    diagnostic: (text) => {
      diagnostics.push(text);
    },
    onSwarmChange: (url) => {
      swarmChanges.push(url);
    },
  });
  const handler = createDaemonApiHandler(service);
  const server = createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled && !res.writableEnded) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "ROUTE_UNHANDLED" }));
      }
    });
  });
  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => {
      resolveListen();
    });
  });
  const port = (server.address() as AddressInfo).port;
  return {
    root,
    stateDir,
    store,
    service,
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    diagnostics,
    swarmChanges,
    async close() {
      await new Promise<void>((resolveClose) => {
        server.close(() => {
          resolveClose();
        });
      });
      await service.close();
      await store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function reqJson(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const init: RequestInit = {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined
      ? { body: typeof body === "string" ? body : JSON.stringify(body) }
      : {}),
  };
  const res = await fetch(`${baseUrl}${path}`, init);
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Non-JSON (e.g. NDJSON)
  }
  return { status: res.status, json, text };
}

async function seedTemplate(store: IpfsStore, name: string): Promise<string> {
  return importFiles(store, {
    ".bundle.yaml": canonicalJson({
      title: `Template ${name}`,
      description: `Description for ${name}`,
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
}

async function seedSkill(store: IpfsStore, name: string): Promise<string> {
  return importFiles(store, {
    ".bundle.yaml": canonicalJson({
      title: name,
      description: `Skill ${name}`,
      entry: "SKILL.md",
      type: ".bundle-type.yaml",
    }),
    ".bundle-type.yaml": canonicalJson(skillType),
    "SKILL.md": `---\nname: ${name}\ndescription: Skill ${name}\n---\n\n# ${name}\n`,
  });
}

describe(
  "daemon-api HTTP routing, validation, error mapping, and NDJSON",
  { tags: ["unit"] },
  () => {
    let env: TestEnv;

    beforeAll(async () => {
      env = await createTestEnv();
    });

    afterAll(async () => {
      await env.close();
    });

    it("returns unhandled for unknown routes and rejects invalid JSON and bad percent encoding", async () => {
      const unknown = await reqJson(env.baseUrl, "GET", "/v1/does-not-exist");
      expect(unknown.status).toBe(404);
      expect(unknown.json.code).toBe("ROUTE_UNHANDLED");

      const badJson = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/store/inspect",
        "{not-json",
      );
      expect(badJson.status).toBe(400);
      expect(badJson.json.code).toBe("INVALID_ARGUMENT");

      const nonObject = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/store/inspect",
        "[1, 2, 3]",
      );
      expect(nonObject.status).toBe(400);

      const badEncoding = await reqJson(
        env.baseUrl,
        "GET",
        "/v1/store/pins/%E0%A4%A",
      );
      expect(badEncoding.status).toBe(400);
      expect(badEncoding.json.code).toBe("INVALID_ARGUMENT");
    });

    it("validates primitive helper fields (string, boolean, number, string[]) across endpoints", async () => {
      const badRef = await reqJson(env.baseUrl, "POST", "/v1/store/inspect", {
        ref: "",
      });
      expect(badRef.status).toBe(400);

      const badSwarmType = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/store/inspect",
        { ref: "abc", swarm: 42 },
      );
      expect(badSwarmType.status).toBe(400);

      const badNameRefNoSwarm = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/store/inspect",
        { ref: "name:/foo" },
      );
      expect(badNameRefNoSwarm.status).toBe(400);

      const badBool = await reqJson(env.baseUrl, "POST", "/v1/runs/prepare", {
        origin: "exec",
        history: "yes",
      });
      expect(badBool.status).toBe(400);

      const badNum = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/sessions/register",
        { mode: "open", pid: "not-a-number" },
      );
      expect(badNum.status).toBe(400);

      const badArr = await reqJson(env.baseUrl, "POST", "/v1/runs/prepare", {
        origin: "exec",
        argv: [123],
      });
      expect(badArr.status).toBe(400);
    });

    it("handles /v1/store/pins lookup, details, pin/unpin, usage, and gc", async () => {
      const list = await reqJson(env.baseUrl, "GET", "/v1/store/pins");
      expect(list.status).toBe(200);
      expect(Array.isArray(list.json.builtins)).toBe(true);

      const missing = await reqJson(
        env.baseUrl,
        "GET",
        "/v1/store/pins/missing-pin",
      );
      expect(missing.status).toBe(404);
      expect(missing.json.code).toBe("NOT_FOUND");

      const sample = await content(env.store, { k: "v" });
      const missingDetails = await reqJson(
        env.baseUrl,
        "GET",
        `/v1/store/pins/${encodeURIComponent(sample.root)}?details=true`,
      );
      expect(missingDetails.status).toBe(404);

      const added = await reqJson(env.baseUrl, "POST", "/v1/store/pins", {
        ref: sample.root,
      });
      expect(added.status).toBe(200);

      const foundPin = await reqJson(
        env.baseUrl,
        "GET",
        `/v1/store/pins/${encodeURIComponent(sample.root)}`,
      );
      expect(foundPin.status).toBe(200);

      const foundDetails = await reqJson(
        env.baseUrl,
        "GET",
        `/v1/store/pins/${encodeURIComponent(sample.root)}?details=true`,
      );
      expect(foundDetails.status).toBe(200);

      const unpinned = await reqJson(
        env.baseUrl,
        "DELETE",
        `/v1/store/pins/${encodeURIComponent(sample.root)}`,
      );
      expect(unpinned.status).toBe(200);

      const usage = await reqJson(env.baseUrl, "GET", "/v1/store/usage");
      expect(usage.status).toBe(200);

      const gc = await reqJson(env.baseUrl, "POST", "/v1/store/gc", {});
      expect(gc.status).toBe(200);
    });

    it("streams NDJSON result and error frames when Accept includes application/x-ndjson", async () => {
      const okRes = await reqJson(env.baseUrl, "GET", "/v1/swarms", undefined, {
        accept: "application/x-ndjson",
      });
      expect(okRes.status).toBe(200);
      const okFrames = okRes.text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string });
      expect(okFrames.some((f) => f.type === "result")).toBe(true);

      const errRes = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/store/inspect",
        { ref: "" },
        { accept: "application/x-ndjson" },
      );
      expect(errRes.status).toBe(200);
      const errFrames = errRes.text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; code?: string });
      expect(
        errFrames.some(
          (f) => f.type === "error" && f.code === "INVALID_ARGUMENT",
        ),
      ).toBe(true);
    });

    it("maps SessionRegistryError, HostError, ScopeApiError, AbortError, and generic Error to HTTP statuses", async () => {
      const spy = vi.spyOn(env.service.sessionRegistry, "listSessions");
      try {
        spy.mockImplementationOnce(() => {
          throw new SessionRegistryError("MAX_SESSIONS_REACHED", "too many");
        });
        expect((await reqJson(env.baseUrl, "GET", "/v1/sessions")).status).toBe(
          429,
        );

        spy.mockImplementationOnce(() => {
          throw new SessionRegistryError("VALIDATION_ERROR", "bad");
        });
        expect((await reqJson(env.baseUrl, "GET", "/v1/sessions")).status).toBe(
          400,
        );

        spy.mockImplementationOnce(() => {
          throw new HostError("conflict", 1, "CAS_CONFLICT", "swarm");
        });
        expect((await reqJson(env.baseUrl, "GET", "/v1/sessions")).status).toBe(
          409,
        );

        spy.mockImplementationOnce(() => {
          throw new ScopeApiError(
            412,
            "precondition_failed",
            "precondition",
            {},
          );
        });
        const scope412 = await reqJson(env.baseUrl, "GET", "/v1/sessions");
        expect(scope412.status).toBe(409);
        expect(scope412.json.code).toBe("CAS_CONFLICT");

        spy.mockImplementationOnce(() => {
          throw new ScopeApiError(502, "bad_gateway", "bad gateway", {});
        });
        const scope502 = await reqJson(env.baseUrl, "GET", "/v1/sessions");
        expect(scope502.status).toBe(502);
        expect(scope502.json.code).toBe("SCOPE_API_ERROR");

        spy.mockImplementationOnce(() => {
          throw new ScopeApiError(200, "unexpected", "weird status", {});
        });
        expect((await reqJson(env.baseUrl, "GET", "/v1/sessions")).status).toBe(
          500,
        );

        spy.mockImplementationOnce(() => {
          const abortErr = new Error("aborted");
          abortErr.name = "AbortError";
          throw abortErr;
        });
        const aborted = await reqJson(env.baseUrl, "GET", "/v1/sessions");
        expect(aborted.status).toBe(499);
        expect(aborted.json.code).toBe("CANCELLED");

        spy.mockImplementationOnce(() => {
          throw new Error("unexpected boom");
        });
        const internal = await reqJson(env.baseUrl, "GET", "/v1/sessions");
        expect(internal.status).toBe(500);
        expect(internal.json.code).toBe("INTERNAL_ERROR");
      } finally {
        spy.mockRestore();
      }
    });
  },
);

describe("daemon-api /v1/sessions/* HTTP routes", { tags: ["unit"] }, () => {
  let env: TestEnv;

  beforeAll(async () => {
    env = await createTestEnv();
  });

  afterAll(async () => {
    await env.close();
  });

  it("registers, lists, inspects, heartbeats, unregisters, and closes CLI sessions", async () => {
    expect(env.service.hasActiveWork()).toBe(false);
    expect(env.service.hasActiveRuns()).toBe(false);
    env.service.abortActiveRequests();

    const badMode = await reqJson(
      env.baseUrl,
      "POST",
      "/v1/sessions/register",
      { mode: "invalid" },
    );
    expect(badMode.status).toBe(400);

    const trailingEmpty = await reqJson(env.baseUrl, "GET", "/v1/sessions/");
    expect(trailingEmpty.status).toBe(404);
    expect(trailingEmpty.json.code).toBe("ROUTE_UNHANDLED");

    const sample = await content(env.store, { s: 1 });
    const sessionId = `cli-sess-${randomUUID().slice(0, 8)}`;
    const regFull = await reqJson(
      env.baseUrl,
      "POST",
      "/v1/sessions/register",
      {
        mode: "exec",
        sessionId,
        runId: "run-1",
        webUrl: "http://127.0.0.1:9992/",
        target: "ipab://local/doc",
        bundleCid: sample.root,
        appCid: sample.root,
        pid: process.pid,
        readOnly: true,
        revision: 1,
      },
    );
    expect(regFull.status).toBe(200);
    expect(env.service.hasActiveWork()).toBe(true);

    const listAll = await reqJson(env.baseUrl, "GET", "/v1/sessions");
    expect(listAll.status).toBe(200);
    expect(Array.isArray(listAll.json.sessions)).toBe(true);

    const listNoCrashed = await reqJson(
      env.baseUrl,
      "GET",
      "/v1/sessions?includeCrashed=false",
    );
    expect(listNoCrashed.status).toBe(200);

    const inspected = await reqJson(
      env.baseUrl,
      "GET",
      `/v1/sessions/${encodeURIComponent(sessionId)}`,
    );
    expect(inspected.status).toBe(200);

    const missingInspect = await reqJson(
      env.baseUrl,
      "GET",
      "/v1/sessions/does-not-exist",
    );
    expect(missingInspect.status).toBe(404);
    expect(missingInspect.json.code).toBe("SESSION_NOT_FOUND");

    const hbMinimal = await reqJson(
      env.baseUrl,
      "POST",
      `/v1/sessions/${encodeURIComponent(sessionId)}/heartbeat`,
      { checkpoint: ["invalid-array"] },
    );
    expect(hbMinimal.status).toBe(200);

    const hbFull = await reqJson(
      env.baseUrl,
      "POST",
      `/v1/sessions/${encodeURIComponent(sessionId)}/heartbeat`,
      {
        revision: 2,
        webUrl: "http://127.0.0.1:9993/",
        mcpUrl: "http://127.0.0.1:9994/mcp",
        checkpoint: { bundleCid: sample.root, revision: 2 },
      },
    );
    expect(hbFull.status).toBe(200);

    const unreg = await reqJson(
      env.baseUrl,
      "POST",
      `/v1/sessions/${encodeURIComponent(sessionId)}/unregister`,
      { saved: true, outputCid: null, crashed: false },
    );
    expect(unreg.status).toBe(200);

    const regOpen = await reqJson(
      env.baseUrl,
      "POST",
      "/v1/sessions/register",
      { mode: "open" },
    );
    expect(regOpen.status).toBe(200);
    const openId = regOpen.json.sessionId as string;

    const unregCrashed = await reqJson(
      env.baseUrl,
      "POST",
      `/v1/sessions/${encodeURIComponent(openId)}/unregister`,
      { crashed: true, error: "crash-test", outputCid: sample.root },
    );
    expect(unregCrashed.status).toBe(200);

    const closeMissing = await reqJson(
      env.baseUrl,
      "POST",
      "/v1/sessions/missing-id/close",
      { save: false, publishTarget: "ipab://local/out" },
    );
    expect(closeMissing.status).toBe(404);
  });
});

describe(
  "daemon-api /v1/swarms/*, /v1/host/*, /v1/runs/*, and /v1/store/* edge branches",
  { tags: ["unit"] },
  () => {
    let env: TestEnv;

    beforeAll(async () => {
      env = await createTestEnv();
    });

    afterAll(async () => {
      await env.close();
    });

    it("handles swarm metadata, set/remove, members, status, update, and governance validation", async () => {
      const idRes = await reqJson(env.baseUrl, "GET", "/v1/swarms/identity");
      expect(idRes.status).toBe(200);

      const metaRes = await reqJson(
        env.baseUrl,
        "GET",
        "/v1/swarms/local/meta?refresh=true",
      );
      expect(metaRes.status).toBe(200);
      expect(metaRes.json.swarm).toBe(LOCAL_SWARM_URL);

      const swarmUrl1 =
        "https://swarm.example/v1/0123456789abcdef/fedcba9876543210";
      const swarmUrl2 =
        "https://swarm.example/v1/0123456789abcdef/0011223344556677";

      const badExpectedTarget = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/swarms/set",
        { alias: "team", url: swarmUrl1, expectedTarget: 123 },
      );
      expect(badExpectedTarget.status).toBe(400);

      const setFirst = await reqJson(env.baseUrl, "POST", "/v1/swarms/set", {
        alias: "team",
        url: swarmUrl1,
        expectedTarget: null,
      });
      expect(setFirst.status).toBe(200);

      const setSecond = await reqJson(env.baseUrl, "POST", "/v1/swarms/set", {
        alias: "team",
        url: swarmUrl2,
      });
      expect(setSecond.status).toBe(200);

      const rmSwarm = await reqJson(env.baseUrl, "POST", "/v1/swarms/remove", {
        swarm: "team",
      });
      expect(rmSwarm.status).toBe(200);

      const membersRes = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/swarms/members",
        { swarm: "local", refresh: false },
      );
      expect(membersRes.status).toBe(200);

      const statusRes = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/swarms/status",
        { swarm: "local", refresh: false },
      );
      expect(statusRes.status).toBe(200);

      const updateRes = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/swarms/update",
        { swarm: "local", name: "Local Swarm", description: "Updated" },
      );
      expect(updateRes.status).toBe(400);

      const unknownGov = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/swarms/governance/unknown-op",
        {},
      );
      expect(unknownGov.status).toBe(400);
      expect(unknownGov.json.code).toBe("UNKNOWN_ACTION");

      const badRole = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/swarms/governance/request",
        { swarm: "local", role: "superuser" },
      );
      expect(badRole.status).toBe(400);

      const missingApprove = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/swarms/governance/approve",
        {},
      );
      expect(missingApprove.status).toBe(400);

      const profileUpdate = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/swarms/governance/profile",
        { name: "Alice", description: "Dev" },
      );
      expect(profileUpdate.status).toBe(200);
    });

    it("validates /v1/swarms/fs/set and /v1/swarms/search parameter edge cases", async () => {
      const sample = await content(env.store, { v: 1 });

      expect(
        (
          await reqJson(env.baseUrl, "POST", "/v1/swarms/fs/set", {
            swarm: "local",
            snapshot: true,
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await reqJson(env.baseUrl, "POST", "/v1/swarms/fs/set", {
            swarm: "local",
            kind: "weird",
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await reqJson(env.baseUrl, "POST", "/v1/swarms/fs/set", {
            swarm: "local",
            kind: "fs",
            path: "/a",
            cid: sample.root,
            source: sample.root,
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await reqJson(env.baseUrl, "POST", "/v1/swarms/fs/set", {
            swarm: "local",
            kind: "fs",
            path: "/a",
            cid: sample.root,
            wrapArtifact: true,
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await reqJson(env.baseUrl, "POST", "/v1/swarms/fs/set", {
            swarm: "local",
            kind: "fs",
            path: "/a",
            cid: sample.root,
            expect: sample.root,
            replace: true,
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await reqJson(env.baseUrl, "POST", "/v1/swarms/fs/set", {
            swarm: "local",
            kind: "publish",
            name: "doc",
            source: sample.root,
            replace: true,
          })
        ).status,
      ).toBe(400);

      // Search validation and multi-swarm + string/number limit/offset
      expect(
        (await reqJson(env.baseUrl, "POST", "/v1/swarms/search", { q: "x" }))
          .status,
      ).toBe(400);

      expect(
        (
          await reqJson(env.baseUrl, "POST", "/v1/swarms/search", {
            swarm: "local",
            limit: true,
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await reqJson(env.baseUrl, "POST", "/v1/swarms/search", {
            swarm: "local",
            offset: {},
          })
        ).status,
      ).toBe(400);

      const searchArr = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/swarms/search",
        {
          swarms: ["local"],
          q: "doc",
          prefix: "docs",
          limit: "5",
          offset: "0",
        },
      );
      expect(searchArr.status).toBe(200);
    });

    it("handles /v1/host/config GET/PUT/DELETE, /v1/runs/* validation, and /v1/store/import+export edges", async () => {
      const cfgAll = await reqJson(
        env.baseUrl,
        "GET",
        "/v1/host/config?includeSecrets=false",
      );
      expect(cfgAll.status).toBe(200);

      const cfgStateDir = await reqJson(
        env.baseUrl,
        "GET",
        "/v1/host/config?key=state-dir",
      );
      expect(cfgStateDir.status).toBe(200);
      expect(cfgStateDir.json.key).toBe("state-dir");

      const badPut = await reqJson(
        env.baseUrl,
        "PUT",
        "/v1/host/config/history.limit",
        { value: { nested: true } },
      );
      expect(badPut.status).toBe(400);

      const putLimit = await reqJson(
        env.baseUrl,
        "PUT",
        "/v1/host/config/history.limit",
        { value: 25, fromString: false },
      );
      expect(putLimit.status).toBe(200);

      const delLegacy = await reqJson(
        env.baseUrl,
        "DELETE",
        "/v1/host/config/store.rpc",
      );
      expect(delLegacy.status).toBe(200);
      expect(delLegacy.json.legacyReset).toBe(true);

      const delLimit = await reqJson(
        env.baseUrl,
        "DELETE",
        "/v1/host/config/history.limit",
      );
      expect(delLimit.status).toBe(200);

      // /v1/runs/* validation
      expect(
        (
          await reqJson(env.baseUrl, "POST", "/v1/runs/prepare", {
            origin: "bad",
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await reqJson(env.baseUrl, "POST", "/v1/runs/prepare", {
            origin: "exec",
            history: false,
            log: true,
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await reqJson(env.baseUrl, "POST", "/v1/runs/prepare", {
            origin: "exec",
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await reqJson(env.baseUrl, "POST", "/v1/runs/prepare", {
            origin: "open",
            target: "local-doc",
          })
        ).status,
      ).toBe(400);

      const listRuns = await reqJson(env.baseUrl, "POST", "/v1/runs/list", {
        status: "succeeded",
        limit: 5,
      });
      expect(listRuns.status).toBe(200);

      const rmDryRun = await reqJson(env.baseUrl, "POST", "/v1/runs/remove", {
        status: "failed",
        dryRun: true,
      });
      expect(rmDryRun.status).toBe(200);
      expect(rmDryRun.json.ids).toEqual([]);

      const cancelMissing = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/runs/missing-run/cancel",
        { exitCode: 130, reason: "stop" },
      );
      expect(cancelMissing.status).toBe(404);

      // /v1/store/import snapshot invalid path & valid local dir
      const badSnap = await reqJson(env.baseUrl, "POST", "/v1/store/import", {
        mode: "snapshot",
        path: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      });
      expect(badSnap.status).toBe(400);
      expect(badSnap.json.code).toBe("INVALID_INPUT");

      const bundleDir = join(env.root, "snap-bundle");
      await mkdir(bundleDir, { recursive: true });
      await writeFile(
        join(bundleDir, ".bundle.yaml"),
        canonicalJson({
          title: "Snap",
          entry: "data.json",
          type: ".bundle-type.yaml",
        }),
      );
      await writeFile(
        join(bundleDir, ".bundle-type.yaml"),
        canonicalJson({
          schema: { type: "object" },
          contentType: "application/json",
        }),
      );
      await writeFile(join(bundleDir, "data.json"), JSON.stringify({ ok: 1 }));
      const goodSnap = await reqJson(env.baseUrl, "POST", "/v1/store/import", {
        mode: "snapshot",
        path: bundleDir,
      });
      expect(goodSnap.status).toBe(200);
      expect(typeof goodSnap.json.cid).toBe("string");

      // /v1/store/export validation
      expect(
        (
          await reqJson(env.baseUrl, "POST", "/v1/store/export", {
            mode: "get",
            ref: "name:/doc",
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await reqJson(env.baseUrl, "POST", "/v1/store/export", {
            mode: "render-template",
            template: "my-template",
            name: "demo",
          })
        ).status,
      ).toBe(400);
    });
  },
);

describe(
  "daemon-api createMcpBackend() full method and branch coverage",
  { tags: ["unit"] },
  () => {
    let env: TestEnv;

    beforeAll(async () => {
      env = await createTestEnv();
    });

    afterAll(async () => {
      await env.close();
    });

    it("covers swarmList, swarmStatus, swarmMembers, swarmMeta, swarmSync, profileGet, profileUpdate, and configGet", async () => {
      const backend = env.service.createMcpBackend();

      const listedBefore = await backend.swarmList();
      expect(listedBefore.defaultSwarm).toBe(LOCAL_SWARM_URL);

      const alphaUrl =
        "https://alpha.example/v1/0123456789abcdef/fedcba9876543210";
      env.service.state.setSwarm("alpha", alphaUrl, null);
      const listed = await backend.swarmList();
      expect(listed.defaultSwarm).toBe(alphaUrl);
      expect(
        (listed.swarms as Array<{ alias?: string }>).some(
          (s) => s.alias === "alpha",
        ),
      ).toBe(true);

      const status = await backend.swarmStatus({ swarm: "local" });
      expect(status.swarm).toBe(LOCAL_SWARM_URL);
      expect(status.transport).toBe("local");

      const members = await backend.swarmMembers({ swarm: "local" });
      expect(members.swarm).toBe(LOCAL_SWARM_URL);
      expect(Array.isArray(members.members)).toBe(true);

      const meta = await backend.swarmMeta({ swarm: "local" });
      expect(meta.swarm).toBe(LOCAL_SWARM_URL);
      expect(typeof meta.headCid).toBe("string");

      const synced = await backend.swarmSync({ swarm: "local" });
      expect(synced.swarm).toBe(LOCAL_SWARM_URL);
      expect(typeof synced.headCid).toBe("string");

      const updatedProfile = await backend.profileUpdate({
        displayName: "MCP User",
        bio: "Bio line",
      });
      expect(updatedProfile.updated).toBe(true);

      const profile = await backend.profileGet();
      expect(profile.swarmsCount).toBeGreaterThanOrEqual(2);
      expect(profile.displayName).toBe("MCP User");

      const allConfig = await backend.configGet({});
      expect((allConfig.items as unknown[]).length).toBeGreaterThan(0);

      const stateDirCfg = await backend.configGet({ key: "state-dir" });
      expect(stateDirCfg.items).toHaveLength(1);

      const limitCfg = await backend.configGet({ key: "history.limit" });
      expect(limitCfg.items).toHaveLength(1);
    });

    it("covers fsSet, fsLs, fsStat (CID + URI + path), fsGet (meta + file + truncated), fsSearch, fsPin, fsRm, and fsHistory", async () => {
      const backend = env.service.createMcpBackend();
      const doc = await content(env.store, {
        message: "hello world from mcp backend test",
      });

      const setRes = await backend.fsSet({
        target: "ipab://local/docs/greeting",
        cid: doc.root,
      });
      expect(setRes.cid).toBe(doc.root);

      const lsRes = await backend.fsLs({ swarm: "local", path: "/docs" });
      expect((lsRes.entries as unknown[]).length).toBeGreaterThanOrEqual(1);

      // Exact CID stat
      const statCid = await backend.fsStat({ target: doc.root });
      expect(statCid.exists).toBe(true);
      expect(statCid.kind).toBe("bundle");
      expect(statCid.schemaCid).toBe(doc.schema);

      // URI path stat
      const statUri = await backend.fsStat({
        target: "ipab://local/docs/greeting",
      });
      expect(statUri.exists).toBe(true);
      expect(statUri.cid).toBe(doc.root);
      expect(statUri.schemaCid).toBe(doc.schema);

      // Explicit swarm + path stat and relative target stat
      const statPath = await backend.fsStat({
        swarm: "local",
        path: "/docs/greeting",
      });
      expect(statPath.exists).toBe(true);
      const statRel = await backend.fsStat({
        target: "/docs/greeting",
        swarm: "local",
      });
      expect(statRel.exists).toBe(true);

      // fsGet metadata only, full file, and truncated file
      const getMeta = await backend.fsGet({
        target: "ipab://local/docs/greeting",
      });
      expect(getMeta.cid).toBe(doc.root);
      expect(getMeta.schemaCid).toBe(doc.schema);

      const getFull = await backend.fsGet({
        target: "ipab://local/docs/greeting",
        filePath: "data.json",
      });
      expect(getFull.truncated).toBe(false);
      expect(getFull.content).toContain("hello world");

      const getTrunc = await backend.fsGet({
        target: doc.root,
        filePath: "data.json",
        maxBytes: 8,
      });
      expect(getTrunc.truncated).toBe(true);
      expect((getTrunc.content as string).length).toBeLessThanOrEqual(8);

      // fsSearch
      const searchRes = await backend.fsSearch({
        query: "greeting",
        swarm: "local",
        limit: 10,
      });
      expect((searchRes.items as unknown[]).length).toBeGreaterThanOrEqual(1);

      // fsPin: list, missing ref error, pin, unpin
      const pinList = await backend.fsPin({ action: "list" });
      expect(Array.isArray(pinList.builtins)).toBe(true);

      await expect(backend.fsPin({ action: "pin" })).rejects.toMatchObject({
        code: "VALIDATION_ERROR",
      });

      const pinned = await backend.fsPin({
        action: "pin",
        ref: doc.root,
        swarm: "local",
      });
      expect(pinned.pinned).toBe(true);

      const unpinned = await backend.fsPin({
        action: "unpin",
        ref: doc.root,
        swarm: "local",
      });
      expect(unpinned.pinned).toBe(false);

      // fsRm with expectCid
      const rmRes = await backend.fsRm({
        target: "ipab://local/docs/greeting",
        expectCid: doc.root,
      });
      expect(rmRes.target).toBe("ipab://local/docs/greeting");

      // fsHistory
      const hist = await backend.fsHistory({
        limit: 5,
        target: "nonexistent",
        status: "succeeded",
      });
      expect(hist.runs).toEqual([]);
    });

    it("covers appAssociate, appList, appResolve, templateSet/List/Inspect, and skillSet/List/Get", async () => {
      const backend = env.service.createMcpBackend();
      const doc = await content(env.store, { title: "Note" });
      const encodedSchema = await encodeSchema(doc.definition);
      const appCid = await app(
        env.store,
        "module.exports = () => {};",
        schemaCar([encodedSchema.cid], [encodedSchema]),
      );
      await backend.fsSet({
        target: "ipab://local/notes/one",
        cid: doc.root,
      });

      // appAssociate validation + set + list + resolve (by schema and by target) + remove + not found
      await expect(
        backend.appAssociate({ action: "set", schemaCid: doc.schema }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

      const assoc = await backend.appAssociate({
        action: "set",
        schemaCid: doc.schema,
        appRef: appCid,
        swarm: "local",
      });
      expect(assoc.updated).toBe(true);

      const apps = await backend.appList({ swarm: "local" });
      expect(
        (apps.apps as Array<{ cid?: string }>).some((a) => a.cid === appCid),
      ).toBe(true);

      await expect(backend.appResolve({})).rejects.toMatchObject({
        code: "VALIDATION_ERROR",
      });

      const resolvedBySchema = await backend.appResolve({
        schemaCid: doc.schema,
        swarm: "local",
      });
      expect(resolvedBySchema.appCid).toBe(appCid);

      const resolvedByTarget = await backend.appResolve({
        target: "ipab://local/notes/one",
        swarm: "local",
      });
      expect(resolvedByTarget.appCid).toBe(appCid);

      await backend.appAssociate({
        action: "remove",
        schemaCid: doc.schema,
        swarm: "local",
      });
      await expect(
        backend.appResolve({ schemaCid: doc.schema, swarm: "local" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      // templateSet validation + set + list + inspect (by CID & by name) + remove + not found
      const tplCid = await seedTemplate(env.store, "starter");
      await expect(
        backend.templateSet({ action: "set", name: "starter" }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

      const tplSet = await backend.templateSet({
        action: "set",
        name: "starter",
        cid: tplCid,
        swarm: "local",
      });
      expect(tplSet.updated).toBe(true);

      const tplList = await backend.templateList({ swarm: "local" });
      expect((tplList.templates as unknown[]).length).toBeGreaterThanOrEqual(1);

      const tplByCid = await backend.templateInspect({
        template: tplCid,
        swarm: "local",
      });
      expect(tplByCid.cid).toBe(tplCid);

      const tplByName = await backend.templateInspect({
        template: "starter",
        swarm: "local",
      });
      expect(tplByName.cid).toBe(tplCid);

      const tplRm = await backend.templateSet({
        action: "remove",
        name: "starter",
        swarm: "local",
      });
      expect(tplRm.updated).toBe(true);

      await expect(
        backend.templateSet({
          action: "remove",
          name: "nonexistent-tpl",
          swarm: "local",
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("covers skillSet, skillList, and skillGet branches", async () => {
      const backend = env.service.createMcpBackend();
      const doc = await content(env.store, { title: "SkillTarget" });
      const skillCid = await seedSkill(env.store, "helper-skill");

      await expect(
        backend.skillSet({ action: "set", name: "helper-skill" }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

      await backend.skillSet({
        action: "set",
        name: "helper-skill",
        cid: skillCid,
        swarm: "local",
      });
      await backend.skillSet({
        action: "set",
        name: "helper-skill",
        cid: skillCid,
        schemaCid: doc.schema,
        swarm: "local",
      });

      const allSkills = await backend.skillList({ swarm: "local" });
      expect((allSkills.skills as unknown[]).length).toBeGreaterThanOrEqual(2);

      const typedSkills = await backend.skillList({
        swarm: "local",
        schemaCid: doc.schema,
      });
      expect(typedSkills.skills).toHaveLength(1);

      const skillByCid = await backend.skillGet({
        skill: skillCid,
        swarm: "local",
      });
      expect(skillByCid.cid).toBe(skillCid);
      expect(skillByCid.content).toContain("# helper-skill");

      const skillItems = allSkills.skills as Array<{
        name?: string;
        schemaCid?: string;
      }>;
      const registeredName = String(
        skillItems.find((s) => !s.schemaCid)?.name ?? "helper-skill",
      );
      const skillByName = await backend.skillGet({
        skill: registeredName,
        swarm: "local",
      });
      expect(skillByName.cid).toBe(skillCid);

      await expect(
        backend.skillGet({
          skill: "missing-skill-name",
          swarm: "local",
        }),
      ).rejects.toThrow(/not found/i);

      await backend.skillSet({
        action: "remove",
        name: "helper-skill",
        schemaCid: doc.schema,
        swarm: "local",
      });
      await backend.skillSet({
        action: "remove",
        name: "helper-skill",
        swarm: "local",
      });
    });

    it("covers skillSync success (installed, recovered, failed, skipped) and failure branches", async () => {
      const backend = env.service.createMcpBackend();
      const spy = vi.spyOn(skillsModule, "manageSkills");
      try {
        spy.mockResolvedValueOnce({
          ok: true,
          swarm: LOCAL_SWARM_URL,
          installer: "builtin",
          agents: ["copilot"],
          dryRun: false,
          items: [
            { name: "s-inst", cid: "cid1", status: "installed", problems: [] },
            { name: "s-rec", cid: "cid2", status: "recovered", problems: [] },
            {
              name: "s-skip",
              cid: "cid3",
              status: "unchanged",
              problems: ["minor warning"],
            },
            {
              name: "s-skip-clean",
              cid: "cid4",
              status: "unchanged",
              problems: [],
            },
          ],
          results: [
            { name: "s-inst", status: "installed" },
            { name: "s-rec", status: "recovered" },
            { name: "s-fail", status: "failed" },
          ],
          orphaned: [],
        } as unknown as Awaited<ReturnType<typeof skillsModule.manageSkills>>);

        const okRes = await backend.skillSync({ swarm: "local" });
        expect(okRes.synced).toHaveLength(2);
        expect(okRes.skipped).toHaveLength(2);

        spy.mockResolvedValueOnce({
          ok: false,
          swarm: LOCAL_SWARM_URL,
          installer: "builtin",
          agents: [],
          dryRun: false,
          items: [],
          results: [],
          orphaned: [],
        });

        await expect(backend.skillSync({ swarm: "local" })).rejects.toThrow(
          /Skills synchronization failed/,
        );
      } finally {
        spy.mockRestore();
      }
    });
  },
);

describe(
  "daemon-api fs/stat kinds, run lifecycle/errors, history, and lazy store init",
  { tags: ["unit"] },
  () => {
    let env: TestEnv;

    beforeAll(async () => {
      env = await createTestEnv();
    });

    afterAll(async () => {
      await env.close();
    });

    it("covers /v1/swarms/fs/stat for template (with/without tree) and skill (uri, local, schema, content, not found)", async () => {
      const doc = await content(env.store, { label: "stat-doc" });
      const tplCid = await seedTemplate(env.store, "stat-tpl");
      const skillCid = await seedSkill(env.store, "stat-skill");

      // Register template and typed skill + content URI
      expect(
        (
          await reqJson(env.baseUrl, "POST", "/v1/swarms/fs/set", {
            kind: "template",
            swarm: "local",
            name: "stat-tpl",
            source: tplCid,
          })
        ).status,
      ).toBe(200);

      expect(
        (
          await reqJson(env.baseUrl, "POST", "/v1/swarms/fs/set", {
            kind: "fs",
            swarm: "local",
            path: "/stat/doc",
            cid: doc.root,
          })
        ).status,
      ).toBe(200);

      expect(
        (
          await reqJson(env.baseUrl, "POST", "/v1/swarms/fs/set", {
            kind: "skill",
            swarm: "local",
            skill: skillCid,
            types: [doc.schema],
            replace: true,
          })
        ).status,
      ).toBe(200);

      // stat template with includeTree=true and includeTree=false
      const tplWithTree = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/swarms/fs/stat",
        {
          kind: "template",
          swarm: "local",
          name: "stat-tpl",
          includeTree: true,
        },
      );
      expect(tplWithTree.status).toBe(200);
      expect(tplWithTree.json.tree).toBeDefined();

      const tplNoTree = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/swarms/fs/stat",
        {
          kind: "template",
          swarm: "local",
          name: "stat-tpl",
          includeTree: false,
        },
      );
      expect(tplNoTree.status).toBe(200);
      expect(tplNoTree.json.tree).toBeUndefined();

      // stat skill by URI, by schema CID, by content CID, and by local bundle dir
      const byUri = await reqJson(env.baseUrl, "POST", "/v1/swarms/fs/stat", {
        kind: "skill",
        swarm: "local",
        ref: "ipab://local/stat/doc",
      });
      expect(byUri.status).toBe(200);
      expect(byUri.json.resolvedFrom).toBe("uri");

      const bySchema = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/swarms/fs/stat",
        { kind: "skill", swarm: "local", ref: doc.schema },
      );
      expect(bySchema.status).toBe(200);
      expect(bySchema.json.resolvedFrom).toBe("schema");

      const byContent = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/swarms/fs/stat",
        { kind: "skill", swarm: "local", ref: doc.root },
      );
      expect(byContent.status).toBe(200);
      expect(byContent.json.resolvedFrom).toBe("content");

      const localDir = join(env.root, "local-stat-bundle");
      await mkdir(localDir, { recursive: true });
      await writeFile(
        join(localDir, ".bundle.yaml"),
        canonicalJson({
          title: "Local",
          entry: "data.json",
          type: ".bundle-type.yaml",
        }),
      );
      await writeFile(
        join(localDir, ".bundle-type.yaml"),
        canonicalJson(doc.definition),
      );
      await writeFile(
        join(localDir, "data.json"),
        JSON.stringify({ label: "local" }),
      );
      const byLocal = await reqJson(env.baseUrl, "POST", "/v1/swarms/fs/stat", {
        kind: "skill",
        swarm: "local",
        ref: localDir,
      });
      expect(byLocal.status).toBe(200);
      expect(byLocal.json.resolvedFrom).toBe("local");

      // stat skill for unassociated schema -> SKILL_NOT_FOUND
      const otherDoc = await content(
        env.store,
        { other: 1 },
        { type: "object", required: ["other"] },
      );
      const missingSkill = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/swarms/fs/stat",
        { kind: "skill", swarm: "local", ref: otherDoc.schema },
      );
      expect(missingSkill.status).toBe(400);
      expect(missingSkill.json.code).toBe("SKILL_NOT_FOUND");
    });

    it("covers run prepare/finish/cancel/list/get/remove, open validation errors, and backend.fsHistory", async () => {
      const doc = await content(env.store, { run: 1 });
      const otherDoc = await content(
        env.store,
        { different: true },
        { type: "object", required: ["different"] },
      );
      const encodedOther = await encodeSchema(otherDoc.definition);
      const appCid = await app(
        env.store,
        "module.exports = () => {};",
        schemaCar([encodedOther.cid], [encodedOther]),
      );

      // open without association -> NO_ASSOCIATION
      const noAssoc = await reqJson(env.baseUrl, "POST", "/v1/runs/prepare", {
        origin: "open",
        swarm: "local",
        target: doc.root,
      });
      expect(noAssoc.status).toBe(400);
      expect(noAssoc.json.code).toBe("NO_ASSOCIATION");

      // open with explicit appCid that does not support doc.schema -> APP_SCHEMA_UNSUPPORTED
      const unsupported = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/runs/prepare",
        {
          origin: "open",
          swarm: "local",
          target: doc.root,
          appCid,
        },
      );
      expect(unsupported.status).toBe(400);
      expect(unsupported.json.code).toBe("APP_SCHEMA_UNSUPPORTED");

      // register custom argv association is rejected
      expect(
        (
          await reqJson(env.baseUrl, "POST", "/v1/swarms/fs/set", {
            kind: "register",
            swarm: "local",
            schema: doc.schema,
            app: appCid,
            argv: ["--custom", "%"],
            replace: true,
          })
        ).status,
      ).toBe(400);

      // exec prepare + finish (code 0), then GET /v1/runs/:runId, backend.fsHistory, and remove by ids
      const prepOk = await reqJson(env.baseUrl, "POST", "/v1/runs/prepare", {
        origin: "exec",
        appCid,
        argv: [doc.root],
        history: true,
        retain: false,
      });
      expect(prepOk.status).toBe(200);
      const runIdOk = prepOk.json.runId as string;
      expect(env.service.hasActiveRuns()).toBe(true);

      const finOk = await reqJson(
        env.baseUrl,
        "POST",
        `/v1/runs/${encodeURIComponent(runIdOk)}/finish`,
        { code: 0, signal: null },
      );
      expect(finOk.status).toBe(200);

      const getRun = await reqJson(
        env.baseUrl,
        "GET",
        `/v1/runs/${encodeURIComponent(runIdOk)}`,
      );
      expect(getRun.status).toBe(200);
      expect(getRun.json.id).toBe(runIdOk);

      const backend = env.service.createMcpBackend();
      const histAll = await backend.fsHistory({ limit: 10 });
      expect(
        (histAll.runs as Array<{ runId?: string }>).some(
          (r) => r.runId === runIdOk,
        ),
      ).toBe(true);
      const histFiltered = await backend.fsHistory({ target: doc.root });
      expect(
        (histFiltered.runs as Array<{ runId?: string }>).some(
          (r) => r.runId === runIdOk,
        ),
      ).toBe(true);

      // exec prepare + finish with non-zero exit code -> APP_EXIT
      const prepFail = await reqJson(env.baseUrl, "POST", "/v1/runs/prepare", {
        origin: "exec",
        appCid,
        history: false,
        retain: true,
      });
      expect(prepFail.status).toBe(200);
      const runIdFail = prepFail.json.runId as string;
      const finFail = await reqJson(
        env.baseUrl,
        "POST",
        `/v1/runs/${encodeURIComponent(runIdFail)}/finish`,
        { code: 2, signal: null },
      );
      expect(finFail.status).toBe(200);
      expect(finFail.json.exitCode).toBe(2);

      // exec prepare + cancel active run
      const prepCancel = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/runs/prepare",
        { origin: "exec", appCid, history: true, retain: false },
      );
      expect(prepCancel.status).toBe(200);
      const runIdCancel = prepCancel.json.runId as string;
      const cancelRes = await reqJson(
        env.baseUrl,
        "POST",
        `/v1/runs/${encodeURIComponent(runIdCancel)}/cancel`,
        { exitCode: 130, reason: "user cancelled" },
      );
      expect(cancelRes.status).toBe(200);
      expect(cancelRes.json.exitCode).toBe(130);

      // remove run by explicit ids
      const rmIds = await reqJson(env.baseUrl, "POST", "/v1/runs/remove", {
        ids: [runIdOk, runIdCancel],
      });
      expect(rmIds.status).toBe(200);
    });

    it("covers DaemonService lazy getStore() initialization and owned store close()", async () => {
      const root = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-daemon-lazy-"),
      );
      const stateDir = join(root, "state");
      const lazyService = await DaemonService.create({
        stateDir,
        env: {
          ...process.env,
          IPAB_STATE_DIR: stateDir,
          IPAB_LOCAL_STORE_DIR: join(root, "blocks"),
        },
      });
      try {
        const storeA = await lazyService.getStore();
        const storeB = await lazyService.getStore();
        expect(storeA).toBe(storeB);
      } finally {
        await lazyService.close();
        await rm(root, { recursive: true, force: true });
      }
    });

    it("covers MCP backend fsSet, fsRm, fsSearch, fsPin, and target parsing branches", async () => {
      const mcp = env.service.createMcpBackend();
      const fileCid = await importFiles(env.store, {
        "hello.txt": "hello mcp",
      });

      // fsSet with plain path, ipab:// URI, and fsRm with expectCid
      const setRes = await mcp.fsSet({
        target: "mcp-test/item",
        cid: fileCid,
      });
      expect(setRes.cid).toBe(fileCid);

      const setUri = await mcp.fsSet({
        target: "ipab://local/mcp-test/item2",
        cid: fileCid,
      });
      expect(setUri.cid).toBe(fileCid);

      // fsLs with explicit path / without target
      const lsRoot = await mcp.fsLs({ path: "mcp-test" });
      expect((lsRoot.entries as unknown[]).length).toBeGreaterThanOrEqual(2);

      // fsStat with path param
      const statPath = await mcp.fsStat({ path: "mcp-test/item/hello.txt" });
      expect(statPath.exists).toBe(true);

      // fsSearch across mounted items
      const searchRes = await mcp.fsSearch({
        query: "mcp-test",
        limit: 10,
      });
      expect(searchRes.swarm).toBe(LOCAL_SWARM_URL);
      expect(Array.isArray(searchRes.items)).toBe(true);

      // fsPin list / pin / unpin / validation error
      const pinList = await mcp.fsPin({ action: "list" });
      expect(Array.isArray(pinList.pins)).toBe(true);
      await expect(mcp.fsPin({ action: "pin" })).rejects.toThrow(/ref/i);
      await expect(mcp.fsPin({ action: "unpin" })).rejects.toThrow(/ref/i);
      const pinnedBundle = await content(env.store);
      const pinned = await mcp.fsPin({ action: "pin", ref: pinnedBundle.root });
      expect(pinned).toBeDefined();
      const unpinned = await mcp.fsPin({
        action: "unpin",
        ref: pinnedBundle.root,
      });
      expect(unpinned).toBeDefined();

      // fsRm with expectCid
      const rmRes = await mcp.fsRm({
        target: "ipab://local/mcp-test/item",
        expectCid: fileCid,
      });
      expect(rmRes.removedCid).toBe(fileCid);

      // Mount a real Bundle and search it so fsSearch exercises bundle metadata/snippet branches
      await mcp.fsSet({
        target: "mcp-test/doc-bundle",
        cid: pinnedBundle.root,
      });
      const bundleSearch = await mcp.fsSearch({
        query: "doc-bundle",
        limit: 5,
      });
      expect((bundleSearch.items as unknown[]).length).toBeGreaterThanOrEqual(
        1,
      );

      // fsHistory with target, status, and limit filters
      const histAll = await mcp.fsHistory({ limit: 5 });
      expect(Array.isArray(histAll.runs)).toBe(true);
      const histFiltered = await mcp.fsHistory({
        limit: 5,
        status: "succeeded",
        target: "nonexistent-cid",
      });
      expect(histFiltered.runs).toEqual([]);

      // configGet with and without key (including state-dir)
      const cfgAll = await mcp.configGet({});
      expect(cfgAll).toBeDefined();
      const cfgState = await mcp.configGet({ key: "state-dir" });
      expect(cfgState).toBeDefined();
      const cfgHist = await mcp.configGet({ key: "history.enabled" });
      expect(cfgHist).toBeDefined();

      // Direct ipfs:// Bundle fsStat returns kind: "bundle" + schemaCid
      const statBundle = await mcp.fsStat({
        target: `ipfs://${pinnedBundle.root}`,
      });
      expect(statBundle.kind).toBe("bundle");
      expect(typeof statBundle.schemaCid).toBe("string");

      // fsCat maxBytes validation, truncation, and binary base64 encoding
      await expect(
        mcp.fsCat({ path: "mcp-test/item2/hello.txt", maxBytes: 0 }),
      ).rejects.toThrow(/maxBytes/i);

      const catTrunc = await mcp.fsCat({
        path: "mcp-test/item2/hello.txt",
        offset: 1,
        maxBytes: 4,
      });
      expect(catTrunc.truncated).toBe(true);
      expect(catTrunc.content).toBe("ello");

      const binDir = await importFiles(env.store, {
        "bin.dat": new Uint8Array([0x00, 0xff, 0x01, 0x02]),
      });
      const catBin = await mcp.fsCat({
        target: `ipfs://${binDir}/bin.dat`,
        maxBytes: 64,
      });
      expect(catBin.encoding).toBe("base64");
      expect(catBin.truncated).toBe(false);

      // Exercise all fsSearch item normalization fallbacks (matches vs items, bundle/snippet/target/cid/schemaCid)
      const searchSpy = vi
        .spyOn(
          env.service as unknown as {
            handleSwarmSearch: (...args: unknown[]) => Promise<unknown>;
          },
          "handleSwarmSearch",
        )
        .mockResolvedValueOnce({
          items: [
            null,
            {
              alias: "work",
              name: "/docs/a",
              targetCid: "bafy-target",
              bundle: {
                title: "Doc A",
                description: "Desc A",
                schemaCid: "bafy-schema-a",
              },
            },
            {
              swarm: LOCAL_SWARM_URL,
              target: "ipab://local/docs/b",
              cid: "bafy-cid-b",
              schemaCid: "bafy-schema-b",
              snippet: "Explicit snippet",
            },
            {
              reference: "ipab://local/docs/c",
            },
          ],
        });
      try {
        const normalizedSearch = await mcp.fsSearch({ query: "docs" });
        const normItems = normalizedSearch.items as Record<string, unknown>[];
        expect(normItems).toHaveLength(4);
        expect(normItems[1]).toMatchObject({
          target: "ipab://work/docs/a",
          cid: "bafy-target",
          schemaCid: "bafy-schema-a",
          snippet: "Doc A — Desc A",
        });
        expect(normItems[2]).toMatchObject({
          target: "ipab://local/docs/b",
          cid: "bafy-cid-b",
          schemaCid: "bafy-schema-b",
          snippet: "Explicit snippet",
        });
        expect(normItems[3]).toMatchObject({
          target: "ipab://local/docs/c",
          cid: null,
          schemaCid: null,
        });
      } finally {
        searchSpy.mockRestore();
      }

      // handleRunFinish error & logging branches
      const missingFinish = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/runs/no-such-run-id/finish",
        { code: 0 },
      );
      expect(missingFinish.status).toBe(404);

      const appCid = await app(env.store, "console.log('ok');");
      const prepBadCode = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/runs/prepare",
        {
          origin: "exec",
          appCid,
          history: true,
          retain: false,
        },
      );
      const runBadCode = prepBadCode.json.runId as string;
      const badCodeRes = await reqJson(
        env.baseUrl,
        "POST",
        `/v1/runs/${encodeURIComponent(runBadCode)}/finish`,
        { code: "not-a-number" },
      );
      expect(badCodeRes.status).toBe(400);
      await reqJson(
        env.baseUrl,
        "POST",
        `/v1/runs/${encodeURIComponent(runBadCode)}/cancel`,
        { exitCode: 130 },
      );

      const prepLogFail = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/runs/prepare",
        {
          origin: "exec",
          appCid,
          history: true,
          retain: false,
          log: true,
        },
      );
      const runLogFail = prepLogFail.json.runId as string;
      const logFailRes = await reqJson(
        env.baseUrl,
        "POST",
        `/v1/runs/${encodeURIComponent(runLogFail)}/finish`,
        { code: 0, logFailure: "disk full" },
      );
      expect(logFailRes.status).toBe(200);

      const prepFatal = await reqJson(env.baseUrl, "POST", "/v1/runs/prepare", {
        origin: "exec",
        appCid,
        history: true,
        retain: false,
        log: true,
      });
      const runFatal = prepFatal.json.runId as string;
      const fatalRes = await reqJson(
        env.baseUrl,
        "POST",
        `/v1/runs/${encodeURIComponent(runFatal)}/finish`,
        { code: 1, logComplete: false, fatalError: "ipc crash" },
      );
      expect(fatalRes.status).toBe(200);

      // MCP Apps / Templates / Skills backend branches
      const bundleSchema = (
        await mcp.fsStat({ target: `ipfs://${pinnedBundle.root}` })
      ).schemaCid as string;
      await expect(
        mcp.appAssociate({ action: "set", schemaCid: bundleSchema }),
      ).rejects.toThrow(/appRef/i);
      await expect(mcp.appResolve({})).rejects.toThrow(/target.*schemaCid/i);
      await expect(mcp.appResolve({ schemaCid: bundleSchema })).rejects.toThrow(
        /No App registered/i,
      );

      await mcp.appAssociate({
        action: "set",
        schemaCid: bundleSchema,
        appRef: appCid,
      });
      const appListRes = await mcp.appList({});
      expect((appListRes.apps as unknown[]).length).toBeGreaterThanOrEqual(1);
      const resolvedBySchema = await mcp.appResolve({
        schemaCid: bundleSchema,
      });
      expect(resolvedBySchema.appCid).toBe(appCid);
      const resolvedByTarget = await mcp.appResolve({
        target: pinnedBundle.root,
      });
      expect(resolvedByTarget.appCid).toBe(appCid);
      await mcp.appAssociate({ action: "remove", schemaCid: bundleSchema });

      const tplList = await mcp.templateList({});
      const tplItems = tplList.templates as Array<{
        name: string;
        cid: string;
      }>;
      expect(tplItems.length).toBeGreaterThanOrEqual(1);
      const firstTpl = tplItems[0]!;
      const shortTplName = firstTpl.name.split("/").pop()!;
      const tplByName = await mcp.templateInspect({ template: shortTplName });
      expect(tplByName.cid).toBe(firstTpl.cid);
      const tplByCid = await mcp.templateInspect({ template: firstTpl.cid });
      expect(tplByCid.cid).toBe(firstTpl.cid);
      await expect(
        mcp.templateSet({ action: "set", name: "missing-cid" }),
      ).rejects.toThrow(/cid/i);
      await expect(
        mcp.templateSet({ action: "remove", name: "no-such-template-xyz" }),
      ).rejects.toThrow(/was not found/i);

      const skillListAll = await mcp.skillList({});
      const skillItems = skillListAll.skills as Array<{
        name: string;
        cid: string;
      }>;
      expect(skillItems.length).toBeGreaterThanOrEqual(1);
      const firstSkill = skillItems[0]!;
      const skillByName = await mcp.skillGet({ skill: firstSkill.name });
      expect(skillByName.cid).toBe(firstSkill.cid);
      const skillByCid = await mcp.skillGet({ skill: firstSkill.cid });
      expect(skillByCid.cid).toBe(firstSkill.cid);
      const skillBySchema = await mcp.skillList({ schemaCid: bundleSchema });
      expect(Array.isArray(skillBySchema.skills)).toBe(true);

      // attachContextServer missing runId & duplicate attach guards
      const runHost = (
        env.service as unknown as {
          createSessionRunHost: () => {
            attachContextServer: (
              runId: string,
              child: unknown,
              opts: { fatal: (err: Error) => void },
            ) => { close: () => Promise<void> };
          };
        }
      ).createSessionRunHost();
      expect(() =>
        runHost.attachContextServer("missing-run-id", {}, { fatal: () => {} }),
      ).toThrow(/not found/i);
      const prepAttach = await reqJson(
        env.baseUrl,
        "POST",
        "/v1/runs/prepare",
        {
          origin: "exec",
          appCid,
          history: false,
          retain: false,
        },
      );
      const attachRunId = prepAttach.json.runId as string;
      const fakeChild = {
        pid: 99999,
        connected: true,
        on: () => fakeChild,
        once: () => fakeChild,
        off: () => fakeChild,
        send: () => true,
      };
      const attached = runHost.attachContextServer(attachRunId, fakeChild, {
        fatal: () => {},
      });
      expect(() =>
        runHost.attachContextServer(attachRunId, fakeChild, {
          fatal: () => {},
        }),
      ).toThrow(/already attached/i);
      await attached.close();
      await reqJson(
        env.baseUrl,
        "POST",
        `/v1/runs/${encodeURIComponent(attachRunId)}/cancel`,
        { exitCode: 130 },
      );
    });
  },
);
