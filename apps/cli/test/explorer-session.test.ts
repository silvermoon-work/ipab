import { describe, expect, it } from "vitest";
import {
  legacyV7SwarmRootType,
  swarmStateType,
} from "@ipab/bundle/swarm-state/contract";
import { encodeSchema } from "@ipab/bundle/data";
import { app, fixture, importFiles } from "./helpers.js";
import { builtinContent } from "../src/builtins.js";
import { ExplorerHost } from "../src/explorer-host.js";
import { accountIdentity } from "../src/identity.js";
import { State } from "../src/state.js";

describe(
  "ExplorerHost validation and local read paths",
  { tags: ["unit"] },
  () => {
    it(
      "enforces request validation, local-only guards, availability reporting, file reads, and v6/v7 association",
      { timeout: 15_000 },
      async () => {
        const f = await fixture();
        try {
          const state = new State(f.stateDir);
          try {
            const isolatedEnv: NodeJS.ProcessEnv = {
              ...process.env,
              HOME: f.root,
              USERPROFILE: f.root,
            };
            const baseBuiltins = await builtinContent();
            const fallbackAppCid = await app(f.store, "process.exit(0);");
            const builtins = {
              ...baseBuiltins,
              defaults: new Map([
                [
                  (await encodeSchema(legacyV7SwarmRootType)).cid.toString(),
                  fallbackAppCid,
                ],
                [
                  (await encodeSchema(swarmStateType)).cid.toString(),
                  fallbackAppCid,
                ],
              ]),
            };
            const host = new ExplorerHost(
              state,
              f.store,
              builtins,
              isolatedEnv,
            );
            const signal = new AbortController().signal;

            // Unsupported operation & unknown fields
            await expect(
              host.handle({ operation: "unknown" }, signal),
            ).rejects.toThrow("Unsupported Explorer read operation");
            await expect(
              host.handle({ operation: "sources", extra: 1 }, signal),
            ).rejects.toThrow("Unknown Explorer read field");
            await expect(
              host.handle({ operation: "sources", allowNetwork: true }, signal),
            ).rejects.toThrow("Source discovery is local-only");
            await expect(
              host.handle(
                { operation: "association", allowNetwork: true },
                signal,
              ),
            ).rejects.toThrow("Default App selection is local-only");

            // Check requires explicit allowNetwork: true and valid source
            await expect(
              host.handle({ operation: "check" }, signal),
            ).rejects.toThrow("HEAD checks require explicit");
            await expect(
              host.handle(
                {
                  operation: "check",
                  allowNetwork: true,
                  source: {
                    url: "https://hub.example.invalid",
                    owner: "bad-owner",
                  },
                },
                signal,
              ),
            ).rejects.toThrow("Hub source requires a valid URL");

            // Exact CID & network authorization checks
            await expect(
              host.handle({ operation: "block", cid: "not-a-cid" }, signal),
            ).rejects.toThrow();
            const plainCid = await importFiles(f.store, {
              ".bundle.yaml": JSON.stringify({
                title: "Plain Note",
                entry: "entry.json",
                type: ".bundle-type.yaml",
              }),
              ".bundle-type.yaml": JSON.stringify({
                contentType: "application/json",
                schema: {
                  type: "object",
                  properties: { body: { type: "string" } },
                  required: ["body"],
                },
              }),
              "entry.json": JSON.stringify({ body: "hello" }),
              "note.txt": "hello world",
            });
            await expect(
              host.handle(
                { operation: "block", cid: plainCid, allowNetwork: false },
                signal,
              ),
            ).rejects.toThrow("Invalid Explorer network authorization");
            await expect(
              host.handle(
                { operation: "status", cid: plainCid, allowNetwork: true },
                signal,
              ),
            ).rejects.toThrow("Availability queries are local-only");
            await expect(
              host.handle(
                {
                  operation: "block",
                  cid: plainCid,
                  source: { url: "https://hub.example.invalid", owner: "bad" },
                },
                signal,
              ),
            ).rejects.toThrow(
              "Local-only reads do not accept a network source",
            );

            // File read & missing path error
            await expect(
              host.handle({ operation: "file", cid: plainCid }, signal),
            ).rejects.toThrow("Explorer file path is required");
            const fileBytes = (await host.handle(
              { operation: "file", cid: plainCid, path: "note.txt" },
              signal,
            )) as Uint8Array;
            expect(new TextDecoder().decode(fileBytes)).toBe("hello world");

            // Status on complete & missing CIDs
            const completeStatus = (await host.handle(
              { operation: "status", cid: plainCid },
              signal,
            )) as { availability: string };
            expect(completeStatus.availability).toBe("complete");
            const missingCid =
              "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
            const missingStatus = (await host.handle(
              { operation: "status", cid: missingCid },
              signal,
            )) as { availability: string };
            expect(missingStatus.availability).toBe("missing");

            // Association: non-swarm returns null; v7 default fallback; v6 custom override
            expect(
              await host.handle(
                { operation: "association", cid: plainCid },
                signal,
              ),
            ).toBeNull();

            const v7State = await importFiles(f.store, {
              ".bundle.yaml": JSON.stringify({
                title: "V7 Swarm",
                entry: "entry.json",
                type: ".bundle-type.yaml",
              }),
              ".bundle-type.yaml": JSON.stringify(legacyV7SwarmRootType),
              "entry.json": JSON.stringify({
                v: 7,
                configUrl:
                  "https://example.invalid/v1/0123456789abcdef/0123456789abcdef",
                templatePath: "ipab/template",
                registryPath: "ipab/registry",
                skillPath: "ipab/skills",
              }),
            });
            const v7Assoc = (await host.handle(
              { operation: "association", cid: v7State },
              signal,
            )) as { custom: boolean; appCid: string };
            expect(v7Assoc.custom).toBe(false);
            expect(v7Assoc.appCid).toBeTruthy();

            const v6State = await importFiles(f.store, {
              ".bundle.yaml": JSON.stringify({
                title: "V6 Swarm",
                entry: "entry.json",
                type: ".bundle-type.yaml",
              }),
              ".bundle-type.yaml": JSON.stringify(swarmStateType),
              "entry.json": JSON.stringify({
                v: 6,
                configUrl:
                  "https://example.invalid/v1/0123456789abcdef/0123456789abcdef",
                templatePath: "ipab/template",
                registryPath: "ipab/registry",
                skillPath: "ipab/skills",
                names: {},
              }),
            });
            const v6Assoc = (await host.handle(
              { operation: "association", cid: v6State },
              signal,
            )) as { custom: boolean };
            expect(v6Assoc.custom).toBe(false);

            // Inspect operation on plain bundle
            const inspected = (await host.handle(
              { operation: "inspect", cid: plainCid },
              signal,
            )) as { cid: string; title: string };
            expect(inspected.cid).toBe(plainCid);
            expect(inspected.title).toBe("Plain Note");

            // Invalid allowNetwork value, status with allowNetwork, and local-only source guard
            await expect(
              host.handle(
                { operation: "inspect", cid: plainCid, allowNetwork: false },
                signal,
              ),
            ).rejects.toThrow("Invalid Explorer network authorization");
            await expect(
              host.handle(
                { operation: "status", cid: plainCid, allowNetwork: true },
                signal,
              ),
            ).rejects.toThrow("Availability queries are local-only");
            await expect(
              host.handle(
                {
                  operation: "inspect",
                  cid: plainCid,
                  source: {
                    url: "https://hub.example",
                    owner: "A".repeat(43),
                  },
                },
                signal,
              ),
            ).rejects.toThrow(
              "Local-only reads do not accept a network source",
            );

            // Unobserved valid Hub source rejected before check
            const validOwner = (await accountIdentity(isolatedEnv, true))
              .publicKey;
            await expect(
              host.handle(
                {
                  operation: "block",
                  cid: plainCid,
                  allowNetwork: true,
                  source: {
                    url: "https://hub.example.invalid",
                    owner: validOwner,
                    swarmId: "0123456789abcdef",
                  },
                },
                signal,
              ),
            ).rejects.toThrow("Verify the selected Hub source before fetching");

            // Concurrent check rejection while first check is in flight
            let releaseFetch!: () => void;
            let markFetchStarted!: () => void;
            const fetchStarted = new Promise<void>((resolve) => {
              markFetchStarted = resolve;
            });
            const slowHost = new ExplorerHost(
              state,
              f.store,
              builtins,
              isolatedEnv,
              () =>
                new Promise<Response>((_resolve, reject) => {
                  releaseFetch = () => {
                    reject(new Error("aborted"));
                  };
                  markFetchStarted();
                }),
            );
            const firstCheck = slowHost.handle(
              {
                operation: "check",
                allowNetwork: true,
                source: {
                  url: "https://hub.example.invalid",
                  owner: validOwner,
                },
              },
              signal,
            );
            await fetchStarted;
            await expect(
              slowHost.handle(
                {
                  operation: "check",
                  allowNetwork: true,
                  source: {
                    url: "https://hub.example.invalid",
                    owner: validOwner,
                  },
                },
                signal,
              ),
            ).rejects.toThrow("already in progress");
            releaseFetch();
            await expect(firstCheck).rejects.toThrow();

            // v6 state with custom registry entry
            const v6CustomState = await importFiles(f.store, {
              ".bundle.yaml": JSON.stringify({
                title: "V6 Custom Swarm",
                entry: "entry.json",
                type: ".bundle-type.yaml",
              }),
              ".bundle-type.yaml": JSON.stringify(swarmStateType),
              "entry.json": JSON.stringify({
                v: 6,
                configUrl:
                  "https://example.invalid/v1/0123456789abcdef/0123456789abcdef",
                templatePath: "ipab/template",
                registryPath: "ipab/registry",
                skillPath: "ipab/skills",
                names: {
                  [`ipab/registry/${((await host.handle({ operation: "association", cid: v6State }, signal)) as { inputSchema: string }).inputSchema}`]:
                    plainCid,
                },
              }),
            });
            const v6CustomAssoc = (await host.handle(
              { operation: "association", cid: v6CustomState },
              signal,
            )) as { custom: boolean; appCid: string };
            expect(v6CustomAssoc.custom).toBe(true);
            expect(v6CustomAssoc.appCid).toBe(plainCid);

            // sources operation returns empty list cleanly
            expect(await host.handle({ operation: "sources" }, signal)).toEqual(
              [],
            );

            // status includes recorded holds, and reads builtin block
            state.saveHold({
              owner: "hold:exec",
              backend: f.store.configuration,
              roots: [plainCid],
              pid: process.pid,
              session: null,
              recordId: null,
            });
            state.saveHold({
              owner: "hold:hist",
              backend: f.store.configuration,
              roots: [plainCid],
              pid: null,
              session: null,
              recordId: "run-1",
            });
            const pinnedStatus = (await host.handle(
              { operation: "status", cid: plainCid },
              signal,
            )) as {
              pins: { owner: string }[];
              holds: { lifecycle: string }[];
            };
            expect(pinnedStatus.pins).toEqual([]);
            expect(pinnedStatus.holds.map((h) => h.lifecycle).sort()).toEqual([
              "execution",
              "history-record",
            ]);
            const builtinCid = [...builtins.blocks.keys()][0]!;
            const builtinBlock = (await host.handle(
              { operation: "block", cid: builtinCid },
              signal,
            )) as Uint8Array;
            expect(builtinBlock.byteLength).toBeGreaterThan(0);
          } finally {
            state.close();
          }
        } finally {
          await f.cleanup();
        }
      },
    );
  },
);
