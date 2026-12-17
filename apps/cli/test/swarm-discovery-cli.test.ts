import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { encodeSchema, type BundleType } from "@ipab/bundle";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { CarBlockIterator } from "@ipld/car/iterator";
import { initHub, startHubServer } from "@ipab/hub";
import { CID } from "multiformats/cid";
import type { IpfsStore } from "@ipab/ipfs-store";
import { appSchema } from "../src/app-definition.js";
import {
  buildDiscoveryDeclaration,
  discoveryResourcePath,
} from "../src/app-discovery.js";
import { help } from "../src/cli.js";
import { DaemonService, createDaemonApiHandler } from "../src/daemon-api.js";
import { serveDaemon } from "../src/daemon.js";
import { accountIdentity } from "../src/identity.js";
import { skillType } from "../src/skill-definition.js";
import {
  buildSupportedSchemas,
  supportedSchemasPath,
} from "../src/supported-schemas.js";
import { cli } from "./helpers.js";

const DOC_SCHEMA: BundleType = {
  contentType: "text/markdown",
  schema: {
    type: "object",
    title: "Markdown Note",
    description: "Structured markdown note document.",
    properties: { body: { type: "string" } },
  },
};

const BOARD_SCHEMA: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    title: "Kanban Board",
    description: "Team task tracking board.",
    properties: { columns: { type: "array" } },
  },
};

async function createCarBytes(
  files: Record<string, string | Uint8Array>,
): Promise<{ cid: string; carBytes: Uint8Array }> {
  const treeMap = new Map<string, Uint8Array>();
  for (const [path, value] of Object.entries(files)) {
    treeMap.set(
      path,
      typeof value === "string" ? new TextEncoder().encode(value) : value,
    );
  }
  const encoded = await encodeBundleCar(memoryTree(treeMap));
  const chunks: Uint8Array[] = [];
  try {
    for await (const chunk of streamChunks(encoded.stream)) {
      chunks.push(chunk);
    }
    const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return { cid: encoded.cid.toV1().toString(), carBytes: out };
  } finally {
    await encoded.close();
  }
}

async function importCarIntoStore(
  store: IpfsStore,
  carBytes: Uint8Array,
  rootCid: string,
): Promise<void> {
  const blocks: Array<{ cid: CID; bytes: Uint8Array }> = [];
  const iter = await CarBlockIterator.fromBytes(carBytes);
  for await (const block of iter) {
    blocks.push({ cid: block.cid.toV1(), bytes: block.bytes });
  }
  const root = CID.parse(rootCid).toV1();
  await store.importBlocks(randomUUID(), blocks, root, "fixtures");
  await store.confirmRetained("fixtures", [root.toString()]);
}

async function buildAppCar(options: {
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  readonly supportedTypes?: readonly BundleType[];
  readonly discovery?: Parameters<typeof buildDiscoveryDeclaration>[0];
  readonly rawDiscoveryJson?: string;
}): Promise<{ cid: string; carBytes: Uint8Array }> {
  const files: Record<string, string | Uint8Array> = {
    ".bundle.yaml": JSON.stringify({
      title: options.name,
      description: options.description ?? "",
      entry: "app.json",
      type: ".bundle-type.yaml",
    }),
    ".bundle-type.yaml": JSON.stringify(appSchema),
    "resources/app.cjs": "module.exports = {};",
  };
  let hasSchemas = false;
  if (options.supportedTypes && options.supportedTypes.length > 0) {
    const entries = new Map<string, Uint8Array>();
    const paths = new Set<string>();
    options.supportedTypes.forEach((type, idx) => {
      const p = `schemas/${String(idx)}.json`;
      entries.set(p, new TextEncoder().encode(JSON.stringify(type)));
      paths.add(p);
    });
    const car = await buildSupportedSchemas(memoryTree(entries), paths);
    if (car) {
      files[supportedSchemasPath] = car;
      hasSchemas = true;
    }
  }
  if (options.rawDiscoveryJson !== undefined) {
    files[discoveryResourcePath] = options.rawDiscoveryJson;
  } else if (options.discovery !== undefined) {
    const json = buildDiscoveryDeclaration(options.discovery);
    if (json !== undefined) {
      files[discoveryResourcePath] = json;
    }
  }
  files["app.json"] = JSON.stringify({
    name: options.name,
    version: options.version ?? "1.0.0",
    description: options.description ?? `${options.name} description`,
    entry: "resources/app.cjs",
    ...(hasSchemas ? { supportedSchemas: supportedSchemasPath } : {}),
  });
  return createCarBytes(files);
}

describe(
  "Swarm Bundle Discovery CLI (UT-CLI-01..08)",
  { tags: ["unit"] },
  () => {
    const dirs: string[] = [];
    const cleanups: Array<() => Promise<void>> = [];

    afterEach(async () => {
      for (const fn of cleanups.splice(0).reverse()) {
        await fn().catch(() => {});
      }
      for (const dir of dirs.splice(0)) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    });

    it("UT-CLI-08: renders accurate help trees for root, app, and binding commands", () => {
      const rootHelp = help();
      expect(rootHelp).toContain("app");
      expect(rootHelp).toContain("Manage and discover Apps in Swarms");

      const appHelp = help("app");
      expect(appHelp).toContain("list");
      expect(appHelp).toContain("inspect");
      expect(appHelp).toContain("set");
      expect(appHelp).toContain("rm");

      expect(help("app list")).toContain("-q, --query");
      expect(help("app list")).toContain("--refresh");
      expect(help("app set")).toContain("--replace");
      expect(help("app set")).toContain("--expect");
      expect(help("app rm")).toContain("--expect");

      const bindingHelp = help("binding");
      expect(bindingHelp).toContain("inspect");
      expect(help("binding list")).toContain("-q, --query");
      expect(help("binding list")).toContain("--all");
      expect(help("binding list")).toContain("--refresh");
      expect(help("binding set")).toContain("ipab/apps/<NAME>");
      expect(help("binding inspect")).toContain("TARGET_OR_SCHEMA");
    });

    it("UT-CLI-01..07: exercises ipab app & ipab binding workflows end-to-end", async () => {
      const baseDir = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-cli-disc-"),
      );
      dirs.push(baseDir);
      const stateDir = join(baseDir, "state");
      const workDir = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-cli-work-"),
      );
      dirs.push(workDir);
      const env = { ...process.env, IPAB_STATE_DIR: stateDir };

      const service = await DaemonService.create({ stateDir, env });
      cleanups.push(() => service.close());
      const closeDaemon = await serveDaemon(stateDir, {
        port: 0,
        env,
        publishEndpoint: true,
        onEndpoint: (info) => {
          service.setDaemonPort(info.port);
        },
        apiHandler: createDaemonApiHandler(service),
      });
      cleanups.push(() => closeDaemon());

      // Also start a Hub Swarm to test multi-swarm binding set (UT-CLI-07)
      const hubDir = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-cli-hub-"),
      );
      dirs.push(hubDir);
      const id = await accountIdentity(env, true);
      await initHub({
        hubDir,
        name: "CLI Discovery Hub",
        ownerIdentity: id,
      });
      const hub = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
      });
      cleanups.push(() => hub.close());
      await service.hubManager.connect({
        url: hub.url,
        owner: id.publicKey,
        alias: "team",
      });

      const store = await service.getStore();
      const docSchemaCid = (await encodeSchema(DOC_SCHEMA)).cid.toString();
      const boardSchemaCid = (await encodeSchema(BOARD_SCHEMA)).cid.toString();

      const editorCar = await buildAppCar({
        name: "Note Editor",
        version: "1.2.0",
        description: "Markdown note editor.",
        supportedTypes: [DOC_SCHEMA, BOARD_SCHEMA],
        discovery: {
          mode: "editor",
          capabilities: ["read", "edit"],
          tags: ["markdown", "notes"],
          summary: "Edit notes cleanly",
        },
      });
      await importCarIntoStore(store, editorCar.carBytes, editorCar.cid);

      const viewerCar = await buildAppCar({
        name: "Note Viewer",
        version: "1.0.0",
        description: "Read-only viewer.",
        supportedTypes: [DOC_SCHEMA],
        discovery: {
          mode: "viewer",
          capabilities: ["read"],
          tags: ["markdown", "preview"],
        },
      });
      await importCarIntoStore(store, viewerCar.carBytes, viewerCar.cid);

      const localCarPath = join(workDir, "local-app.car");
      await writeFile(localCarPath, viewerCar.carBytes);

      const dataCar = await createCarBytes({
        ".bundle.yaml": JSON.stringify({
          title: "Doc 1",
          entry: "doc.md",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify(DOC_SCHEMA),
        "doc.md": "# Doc 1\n",
      });
      await importCarIntoStore(store, dataCar.carBytes, dataCar.cid);

      const skillCar = await createCarBytes({
        ".bundle.yaml": JSON.stringify({
          title: "note-guide",
          description: "Note authoring guide",
          entry: "SKILL.md",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify(skillType),
        "SKILL.md":
          "---\nname: note-guide\ndescription: Note authoring guide\n---\n# Guide\n",
      });
      await importCarIntoStore(store, skillCar.carBytes, skillCar.cid);
      await service.createMcpBackend().skillSet({
        action: "set",
        name: "note-guide",
        cid: skillCar.cid,
        schemaCid: docSchemaCid,
      });

      // UT-CLI-03: validation errors (exit 2) & CAS conflicts (exit 3) on app set / app rm
      const badAppSet = await cli(
        stateDir,
        ["app", "set", "bad", dataCar.cid],
        { env },
      );
      expect(badAppSet.code).toBe(2);

      const mutexFlags = await cli(
        stateDir,
        [
          "app",
          "set",
          "editor",
          editorCar.cid,
          "--replace",
          "--expect",
          editorCar.cid,
        ],
        { env },
      );
      expect(mutexFlags.code).toBe(2);

      const set1 = await cli(
        stateDir,
        ["app", "set", "md-editor", viewerCar.cid],
        { env },
      );
      expect(set1.code, set1.err).toBe(0);

      // Overwrite different CID without --replace -> exit 3
      const setConflict = await cli(
        stateDir,
        ["app", "set", "md-editor", editorCar.cid],
        { env },
      );
      expect(setConflict.code).toBe(3);

      // Overwrite with --replace -> exit 0
      const setReplace = await cli(
        stateDir,
        ["app", "set", "md-editor", editorCar.cid, "--replace"],
        { env },
      );
      expect(setReplace.code, setReplace.err).toBe(0);

      // Also register md-editor on Hub Swarm "team" and md-viewer on local
      expect(
        (
          await cli(
            stateDir,
            ["app", "set", "md-editor", editorCar.cid, "--swarm", "team"],
            { env },
          )
        ).code,
      ).toBe(0);
      expect(
        (
          await cli(stateDir, ["app", "set", "md-viewer", viewerCar.cid], {
            env,
          })
        ).code,
      ).toBe(0);

      // UT-CLI-07: binding set by appName across multiple Swarms (--swarm local --swarm team)
      const bindMulti = await cli(
        stateDir,
        [
          "binding",
          "set",
          docSchemaCid,
          "md-editor",
          "--swarm",
          "local",
          "--swarm",
          "team",
          "--replace",
          "--json",
        ],
        { env },
      );
      expect(bindMulti.code, bindMulti.err).toBe(0);
      const bindMultiJson = JSON.parse(bindMulti.out) as {
        swarms: Array<{ association: { appCid: string; schemaCid: string } }>;
      };
      expect(bindMultiJson.swarms).toHaveLength(2);
      expect(bindMultiJson.swarms[0]!.association.appCid).toBe(editorCar.cid);
      expect(bindMultiJson.swarms[1]!.association.appCid).toBe(editorCar.cid);

      // Missing app name in binding set -> non-zero NOT_FOUND
      const bindMissing = await cli(
        stateDir,
        ["binding", "set", docSchemaCid, "missing-app"],
        { env },
      );
      expect(bindMissing.code).not.toBe(0);

      // UT-CLI-01: ipab app list (human table, -q/--query, --refresh/--no-refresh, --json)
      const appLsHuman = await cli(stateDir, ["app", "list"], { env });
      expect(appLsHuman.code, appLsHuman.err).toBe(0);
      expect(appLsHuman.out).toContain("NAME");
      expect(appLsHuman.out).toContain("TITLE");
      expect(appLsHuman.out).toContain("MODE");
      expect(appLsHuman.out).toContain("TYPES (DEFAULT)");
      expect(appLsHuman.out).toContain("SOURCE");
      expect(appLsHuman.out).toContain("CID");
      expect(appLsHuman.out).toContain("md-editor");

      const appLsQuery = await cli(
        stateDir,
        ["app", "list", "-q", "preview", "--no-refresh", "--json"],
        { env },
      );
      expect(appLsQuery.code, appLsQuery.err).toBe(0);
      const appLsQueryJson = JSON.parse(appLsQuery.out) as {
        apps: Array<{ cid: string }>;
      };
      expect(appLsQueryJson.apps.map((a) => a.cid)).toEqual([viewerCar.cid]);

      // UT-CLI-02: ipab app inspect by name, CID, ipab:// URI, and local .car file
      for (const ref of [
        "md-editor",
        editorCar.cid,
        "ipab://local/ipab/apps/md-editor",
        localCarPath,
      ]) {
        const insp = await cli(
          stateDir,
          ["app", "inspect", ref, "--refresh", "--json"],
          { env },
        );
        expect(insp.code, `${ref}: ${insp.err}`).toBe(0);
        const parsed = JSON.parse(insp.out) as { app: { cid: string } };
        expect(parsed.app.cid).toBeTruthy();
      }

      const inspHuman = await cli(stateDir, ["app", "inspect", "md-editor"], {
        env,
      });
      expect(inspHuman.code, inspHuman.err).toBe(0);
      expect(inspHuman.out).toContain("Note Editor");
      expect(inspHuman.out).toContain("Discovery Mode: editor");
      expect(inspHuman.out).toContain("TYPE / SCHEMA");

      // UT-CLI-04: ipab binding list (default onlyBound: true, --all, -q, --json backward compat)
      const blDefault = await cli(stateDir, ["binding", "list", "--json"], {
        env,
      });
      expect(blDefault.code, blDefault.err).toBe(0);
      const blDefaultJson = JSON.parse(blDefault.out) as {
        swarms: Array<{
          configUrl: string;
          items: Array<{ schemaCid: string; appCid: string | null }>;
        }>;
      };
      expect(blDefaultJson.swarms[0]!.items.map((i) => i.schemaCid)).toEqual([
        docSchemaCid,
      ]);
      expect(blDefaultJson.swarms[0]!.items[0]!.appCid).toBe(editorCar.cid);

      const blAll = await cli(
        stateDir,
        ["binding", "list", "--all", "--json"],
        { env },
      );
      expect(blAll.code, blAll.err).toBe(0);
      const blAllJson = JSON.parse(blAll.out) as {
        swarms: Array<{
          items: Array<{ schemaCid: string; appCid: string | null }>;
        }>;
      };
      expect(blAllJson.swarms[0]!.items).toHaveLength(2);
      expect(
        blAllJson.swarms[0]!.items.find((i) => i.schemaCid === boardSchemaCid)!
          .appCid,
      ).toBeNull();

      const blHuman = await cli(stateDir, ["binding", "list", "--all"], {
        env,
      });
      expect(blHuman.code, blHuman.err).toBe(0);
      expect(blHuman.out).toContain("TYPE / SCHEMA");
      expect(blHuman.out).toContain("DEFAULT APP");
      expect(blHuman.out).toContain("CANDIDATES");
      expect(blHuman.out).toContain("SKILL");

      const blQuery = await cli(
        stateDir,
        ["binding", "list", "--all", "-q", "kanban", "--json"],
        { env },
      );
      expect(blQuery.code, blQuery.err).toBe(0);
      expect(
        (
          JSON.parse(blQuery.out) as {
            swarms: Array<{ items: Array<{ schemaCid: string }> }>;
          }
        ).swarms[0]!.items.map((i) => i.schemaCid),
      ).toEqual([boardSchemaCid]);

      // UT-CLI-05: ipab binding resolve (schemaCid, target, unbound exit non-zero, enriched JSON)
      const brOk = await cli(
        stateDir,
        ["binding", "resolve", dataCar.cid, "--json"],
        { env },
      );
      expect(brOk.code, brOk.err).toBe(0);
      const brJson = JSON.parse(brOk.out) as Record<string, unknown>;
      expect(brJson.target).toBe(dataCar.cid);
      expect(brJson.schemaCid).toBe(docSchemaCid);
      expect(brJson.appCid).toBe(editorCar.cid);
      expect(brJson.appName).toBe("Note Editor");
      expect((brJson.candidateApps as unknown[]).length).toBe(2);
      expect((brJson.skill as { name: string }).name).toBe("note-guide");

      const brUnbound = await cli(
        stateDir,
        ["binding", "resolve", boardSchemaCid],
        { env },
      );
      expect(brUnbound.code).not.toBe(0);

      // UT-CLI-06: ipab binding inspect (schemaCid, bundle CID, builtin://schema/node-app.v1)
      const biHuman = await cli(
        stateDir,
        ["binding", "inspect", docSchemaCid],
        { env },
      );
      expect(biHuman.code, biHuman.err).toBe(0);
      expect(biHuman.out).toContain("Markdown Note");
      expect(biHuman.out).toContain("JSON Schema:");
      expect(biHuman.out).toContain("note-guide");

      const biBuiltin = await cli(
        stateDir,
        ["binding", "inspect", "builtin://schema/node-app.v1", "--json"],
        { env },
      );
      expect(biBuiltin.code, biBuiltin.err).toBe(0);
      expect(
        (JSON.parse(biBuiltin.out) as { bundleType: BundleType | null })
          .bundleType?.contentType,
      ).toBe("application/json");

      // UT-CLI-03: app rm wrong --expect -> exit 3; valid --expect -> exit 0 + Warning about default binding
      const rmBadExpect = await cli(
        stateDir,
        ["app", "rm", "md-editor", "--expect", viewerCar.cid],
        { env },
      );
      expect(rmBadExpect.code).toBe(3);

      const rmOk = await cli(
        stateDir,
        ["app", "rm", "md-editor", "--expect", editorCar.cid],
        { env },
      );
      expect(rmOk.code, rmOk.err).toBe(0);
      expect(rmOk.out).toContain("Warning:");
      expect(rmOk.out).toContain(docSchemaCid);
    }, 30_000);

    it("validates --expect and --replace options in parse() for app set and app rm", async () => {
      const stateDir = await mkdtemp(join(tmpdir(), "ipab-cli-parse-"));
      dirs.push(stateDir);
      const mutex = await cli(stateDir, [
        "app",
        "set",
        "md-editor",
        "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm",
        "--replace",
        "--expect",
        "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm",
      ]);
      expect(mutex.code).toBe(2);
      expect(mutex.err).toContain("mutually exclusive");

      const badSetExpect = await cli(stateDir, [
        "app",
        "set",
        "md-editor",
        "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm",
        "--expect",
        "not-a-cid",
      ]);
      expect(badSetExpect.code).toBe(2);

      const badRmExpect = await cli(stateDir, [
        "app",
        "rm",
        "md-editor",
        "--expect",
        "not-a-cid",
      ]);
      expect(badRmExpect.code).toBe(2);
    });

    it("surfaces invalid discovery diagnostics, caller-cwd binding inspect errors, empty-state hints, swarm status counts, and local display", async () => {
      const baseDir = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-disc-ux-"),
      );
      const callerDir = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-disc-caller-"),
      );
      dirs.push(baseDir, callerDir);
      const stateDir = join(baseDir, "state");
      const homeDir = join(baseDir, "home");
      const env = {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        IPAB_STATE_DIR: stateDir,
      };

      const service = await DaemonService.create({ stateDir, env });
      cleanups.push(() => service.close());
      const closeDaemon = await serveDaemon(stateDir, {
        port: 0,
        env,
        publishEndpoint: true,
        onEndpoint: (info) => {
          service.setDaemonPort(info.port);
        },
        apiHandler: createDaemonApiHandler(service),
      });
      cleanups.push(() => closeDaemon());

      const docSchemaCid = (await encodeSchema(DOC_SCHEMA)).cid.toString();
      const boardSchemaCid = (await encodeSchema(BOARD_SCHEMA)).cid.toString();

      // Build an App with an invalid ipab-discovery.v1.json (unsupported field)
      const invalidDiscApp = await buildAppCar({
        name: "Bad Discovery App",
        supportedTypes: [DOC_SCHEMA],
        rawDiscoveryJson: JSON.stringify({
          version: 1,
          mode: "editor",
          unknownField: true,
        }),
      });
      const invalidCarPath = join(baseDir, "bad-disc.car");
      await writeFile(invalidCarPath, invalidDiscApp.carBytes);

      // Build a sample content CAR inside callerDir to test relative-path binding inspect
      const sampleDoc = await createCarBytes({
        ".bundle.yaml": [
          'title: "Caller Note"',
          "entry: note.md",
          "type: .bundle-type.yaml",
        ].join("\n"),
        ".bundle-type.yaml": JSON.stringify(DOC_SCHEMA),
        "note.md": "# Caller Note\n",
      });
      await writeFile(join(callerDir, "caller-note.car"), sampleDoc.carBytes);

      // Empty state before registering any Apps
      const emptyApps = await cli(stateDir, ["app", "list"], { env });
      expect(emptyApps.code, emptyApps.err).toBe(0);
      expect(emptyApps.out).toContain("No Apps registered in this Swarm");

      // Register the invalid-discovery App -> app set text output warns with exact reason
      const setBad = await cli(
        stateDir,
        ["app", "set", "bad-disc", invalidCarPath],
        { env },
      );
      expect(setBad.code, setBad.err).toBe(0);
      expect(setBad.out).toContain("Warning:");
      expect(setBad.out).toContain("unsupported field(s): unknownField");

      // app inspect text output and JSON both expose discovery validation failure
      const inspBadText = await cli(stateDir, ["app", "inspect", "bad-disc"], {
        env,
      });
      expect(inspBadText.code, inspBadText.err).toBe(0);
      expect(inspBadText.out).toContain("Discovery: invalid");
      expect(inspBadText.out).toContain("unsupported field(s): unknownField");

      const inspBadJson = await cli(
        stateDir,
        ["app", "inspect", "bad-disc", "--json"],
        { env },
      );
      expect(inspBadJson.code, inspBadJson.err).toBe(0);
      const parsedBad = JSON.parse(inspBadJson.out) as {
        app: {
          discoveryStatus: string;
          degradedReason: string | null;
          discoveryError?: string | null;
        };
      };
      expect(parsedBad.app.discoveryStatus).toBe("invalid");
      expect(parsedBad.app.degradedReason).toContain("unknownField");
      expect(parsedBad.app.discoveryError).toContain("unknownField");

      // app list -q unmatched distinguishes query miss from empty Swarm
      const appQueryMiss = await cli(
        stateDir,
        ["app", "list", "-q", "zzz-no-match"],
        { env },
      );
      expect(appQueryMiss.code, appQueryMiss.err).toBe(0);
      expect(appQueryMiss.out).toContain(
        'No Apps matching query "zzz-no-match"',
      );
      expect(appQueryMiss.out).not.toContain("No Apps registered");

      // bare binding list with 0 bindings also hints --all
      const bindEmptyBare = await cli(stateDir, ["binding", "list"], { env });
      expect(bindEmptyBare.code, bindEmptyBare.err).toBe(0);
      expect(bindEmptyBare.out).toContain("--all");

      // binding list -q without --all hints --all; --all uses Types: header and hints --json for full CIDs
      const bindQueryMiss = await cli(
        stateDir,
        ["binding", "list", "-q", "Markdown"],
        { env },
      );
      expect(bindQueryMiss.code, bindQueryMiss.err).toBe(0);
      expect(bindQueryMiss.out).toContain("--all");

      const bindAll = await cli(stateDir, ["binding", "list", "--all"], {
        env,
      });
      expect(bindAll.code, bindAll.err).toBe(0);
      expect(bindAll.out).toContain("Types: 1");
      expect(bindAll.out).not.toContain("Bindings: 1");
      expect(bindAll.out).toContain("--json");

      // swarm status shows Apps count and omits pre-0.1.0 Root Version
      const statusRes = await cli(stateDir, ["swarm", "status"], { env });
      expect(statusRes.code, statusRes.err).toBe(0);
      expect(statusRes.out).not.toContain("Root Version:");
      expect(statusRes.out).toContain("Apps: 1");

      // binding set and binding resolve display "local" instead of example.invalid
      const bindSetRes = await cli(
        stateDir,
        ["binding", "set", docSchemaCid, "bad-disc", "--swarm", "local"],
        { env },
      );
      expect(bindSetRes.code, bindSetRes.err).toBe(0);
      expect(bindSetRes.out).toContain(`local: ${docSchemaCid}`);
      expect(bindSetRes.out).not.toContain("example.invalid");

      const bindResolveOk = await cli(
        stateDir,
        ["binding", "resolve", docSchemaCid, "--swarm", "local"],
        { env },
      );
      expect(bindResolveOk.code, bindResolveOk.err).toBe(0);
      expect(bindResolveOk.out).toContain("Source: local");
      expect(bindResolveOk.out).not.toContain("example.invalid");

      const bindResolveMiss = await cli(
        stateDir,
        ["binding", "resolve", boardSchemaCid, "--swarm", "local"],
        { env },
      );
      expect(bindResolveMiss.code).not.toBe(0);
      expect(bindResolveMiss.err).toContain("in Swarm local.");
      expect(bindResolveMiss.err).not.toContain("example.invalid");

      // binding inspect resolves relative paths against caller cwd and gives clear guidance on invalid names
      const prevCwd = process.cwd();
      const realCallerDir = await realpath(callerDir);
      process.chdir(realCallerDir);
      try {
        const inspectRelOk = await cli(
          stateDir,
          ["binding", "inspect", "caller-note.car", "--json"],
          { env },
        );
        expect(inspectRelOk.code, inspectRelOk.err).toBe(0);
        expect(
          (JSON.parse(inspectRelOk.out) as { schemaCid: string }).schemaCid,
        ).toBe(docSchemaCid);

        const inspectInvalid = await cli(
          stateDir,
          ["binding", "inspect", "Team Note"],
          { env },
        );
        expect(inspectInvalid.code).toBe(2);
        expect(inspectInvalid.err).toContain(join(realCallerDir, "Team Note"));
        expect(inspectInvalid.err).toContain("Schema CID");
        expect(inspectInvalid.err).toContain("builtin://schema/<name>");
      } finally {
        process.chdir(prevCwd);
      }
    }, 30_000);
  },
);
