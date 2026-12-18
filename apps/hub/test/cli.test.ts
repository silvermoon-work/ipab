import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateKeyPair } from "@ipab/hub-protocol/crypto";
import { signHubHttpRequest, type Identity } from "@ipab/hub-protocol";
import { runHubCli } from "../src/cli.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "ipab-hub-cli-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function captureIO() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      out: (text: string) => stdout.push(text),
      err: (text: string) => stderr.push(text),
    },
  };
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
});

describe(
  "ipab-hub CLI (TC-03, TC-04, TC-07)",
  { tags: ["unit"], timeout: 30_000 },
  () => {
    it("supports --help, init --help, serve --help, and --version without removed options", async () => {
      const pkg = JSON.parse(
        await readFile(new URL("../package.json", import.meta.url), "utf8"),
      ) as { version: string; dependencies: Record<string, string> };

      // TC-07 dependency isolation assertion
      const forbiddenDeps = [
        "@modelcontextprotocol/sdk",
        "esbuild",
        "liquidjs",
        "skills",
        "@ipab/app-sdk",
        "@ipab/web-app-sdk",
        "@ipab/bundle-builder",
        "react",
        "vite",
      ];
      for (const dep of forbiddenDeps) {
        expect(pkg.dependencies).not.toHaveProperty(dep);
      }

      const rRoot = captureIO();
      expect(await runHubCli(["--help"], { io: rRoot.io })).toBe(0);
      expect(rRoot.stdout.join("\n")).toContain("init");
      expect(rRoot.stdout.join("\n")).toContain("serve");

      const rEmpty = captureIO();
      expect(await runHubCli([], { io: rEmpty.io })).toBe(0);
      expect(rEmpty.stdout.join("\n")).toContain("Usage: ipab-hub");

      const rInitHelp = captureIO();
      expect(await runHubCli(["init", "--help"], { io: rInitHelp.io })).toBe(0);
      const initHelpText = rInitHelp.stdout.join("\n");
      expect(initHelpText).not.toContain("--max-history");
      expect(initHelpText).not.toContain("--swarm-id");
      expect(initHelpText).not.toContain("--owner-key-file");

      const rServeHelp = captureIO();
      expect(await runHubCli(["serve", "--help"], { io: rServeHelp.io })).toBe(
        0,
      );
      expect(rServeHelp.stdout.join("\n")).toContain("--listen");

      const rVer = captureIO();
      expect(await runHubCli(["--version"], { io: rVer.io })).toBe(0);
      expect(rVer.stdout.join("\n").trim()).toBe(pkg.version);
    });

    it("initializes with defaults, CLI flags, and env vars (IPAB_HUB_DIR, IPAB_HUB_OWNER_KEY_FILE, IPAB_HUB_MAX_HISTORY)", async () => {
      const homeDir = await makeTempDir();
      const hubDir = join(homeDir, "my-hub");

      // 1. Explicit CLI flags + --json
      const c1 = captureIO();
      const code1 = await runHubCli(
        ["init", "--dir", hubDir, "--name", "Test Hub", "--json"],
        { io: c1.io, env: { HOME: homeDir } },
      );
      expect(code1).toBe(0);
      const json1 = JSON.parse(c1.stdout.join("\n")) as Record<string, unknown>;
      expect(json1.name).toBe("Test Hub");
      expect(json1.dir).toBe(hubDir);
      expect(json1.swarmId).toMatch(/^[a-f0-9]{16}$/);
      expect(typeof json1.headCid).toBe("string");
      expect(typeof json1.hubPublicKey).toBe("string");
      expect(typeof json1.ownerPublicKey).toBe("string");

      // 2. Env var fallback + human output
      const envHubDir = join(homeDir, "env-hub");
      const customOwnerKey = join(homeDir, "custom-owner.json");
      const pair = await generateKeyPair();
      const ownerId: Identity = {
        publicKey: pair.publicRaw,
        privateKey: pair.privatePkcs8,
      };
      await writeFile(customOwnerKey, JSON.stringify(ownerId), "utf8");

      const c2 = captureIO();
      const code2 = await runHubCli(["init"], {
        io: c2.io,
        env: {
          HOME: homeDir,
          IPAB_HUB_DIR: envHubDir,
          IPAB_HUB_OWNER_KEY_FILE: customOwnerKey,
          IPAB_HUB_MAX_HISTORY: "12",
        },
      });
      expect(code2).toBe(0);
      expect(c2.stdout.join("\n")).toContain(
        'Initialized Hub Swarm "ipab-hub"',
      );

      const state = JSON.parse(
        await readFile(join(envHubDir, "hub-state.json"), "utf8"),
      ) as { maxHistory: number; owner: string };
      expect(state.maxHistory).toBe(12);
      expect(state.owner).toBe(ownerId.publicKey);
    });

    it("rejects removed options, unknown commands, missing values, bad listen, and mutually exclusive join flags with exit code 2", async () => {
      const homeDir = await makeTempDir();
      const cases: Array<{ argv: string[]; env?: NodeJS.ProcessEnv }> = [
        { argv: ["init", "--max-history", "10"] },
        { argv: ["init", "--swarm-id", "0123456789abcdef"] },
        { argv: ["init", "--owner-key-file", "./k.json"] },
        { argv: ["init", "--dir"] },
        { argv: ["serve", "--listen"] },
        { argv: ["serve", "--unknown-flag"] },
        { argv: ["serve", "--listen", "invalid-addr"] },
        { argv: ["serve", "--listen", "127.0.0.1:99999"] },
        { argv: ["serve", "--listen", "[::1]"] },
        { argv: ["serve", "--join-code", "abc", "--no-join-requests"] },
        {
          argv: ["serve", "--join-code", "abc"],
          env: { HOME: homeDir, IPAB_HUB_NO_JOIN_REQUESTS: "1" },
        },
        {
          argv: ["serve", "--no-join-requests"],
          env: { HOME: homeDir, IPAB_HUB_JOIN_CODE: "env-code" },
        },
        {
          argv: ["init"],
          env: { HOME: homeDir, IPAB_HUB_MAX_HISTORY: "0" },
        },
        { argv: ["unknown-cmd"] },
        { argv: ["--json"] },
        // Empty or whitespace-only option values (both --flag value and --flag=value)
        { argv: ["init", "--dir", ""] },
        { argv: ["init", "--dir", "   "] },
        { argv: ["init", "--dir="] },
        { argv: ["init", "--dir=   "] },
        { argv: ["init", "--name", ""] },
        { argv: ["init", "--name", "  "] },
        { argv: ["init", "--name="] },
        { argv: ["init", "--name=  "] },
        { argv: ["serve", "--dir", ""] },
        { argv: ["serve", "--dir", "  "] },
        { argv: ["serve", "--dir="] },
        { argv: ["serve", "--dir=  "] },
        { argv: ["serve", "--listen", ""] },
        { argv: ["serve", "--listen", "  "] },
        { argv: ["serve", "--listen="] },
        { argv: ["serve", "--listen=  "] },
        { argv: ["serve", "--join-code", ""] },
        { argv: ["serve", "--join-code", "  "] },
        { argv: ["serve", "--join-code="] },
        { argv: ["serve", "--join-code=  "] },
      ];

      for (const tc of cases) {
        const c = captureIO();
        const code = await runHubCli(tc.argv, {
          io: c.io,
          env: tc.env ?? { HOME: homeDir },
        });
        expect(code, `argv=${tc.argv.join(" ")}`).toBe(2);
        expect(c.stderr.join("\n")).toContain("Error:");
      }
    });

    it("serves without owner private key, respects CLI > env precedence, and shuts down cleanly on AbortSignal", async () => {
      const homeDir = await makeTempDir();
      const hubDir = join(homeDir, "hub-data");
      const ownerKeyFile = join(homeDir, "owner-key.json");

      const initOut = captureIO();
      expect(
        await runHubCli(
          ["init", "--dir", hubDir, "--name", "Serve Test", "--json"],
          {
            io: initOut.io,
            env: { HOME: homeDir, IPAB_HUB_OWNER_KEY_FILE: ownerKeyFile },
          },
        ),
      ).toBe(0);
      const ownerIdentity = JSON.parse(
        await readFile(ownerKeyFile, "utf8"),
      ) as Identity;
      const initResult = JSON.parse(initOut.stdout.join("\n")) as {
        swarmId: string;
        headCid: string;
      };

      // Delete owner private key file before serving to prove serve never reads it
      await rm(ownerKeyFile, { force: true });

      const ac = new AbortController();
      const serveOut = captureIO();
      let resolveReady!: (payload: {
        url: string;
        swarmId: string;
        headCid: string;
      }) => void;
      const readyPromise = new Promise<{
        url: string;
        swarmId: string;
        headCid: string;
      }>((res) => {
        resolveReady = res;
      });

      const servePromise = runHubCli(
        [
          "serve",
          "--dir=" + hubDir,
          "--listen=127.0.0.1:0",
          "--join-code=cli-code",
          "--trust-proxy",
          "--json",
        ],
        {
          io: {
            out: (text) => {
              serveOut.stdout.push(text);
              resolveReady(
                JSON.parse(text) as {
                  url: string;
                  swarmId: string;
                  headCid: string;
                },
              );
            },
            err: (text) => serveOut.stderr.push(text),
          },
          env: {
            HOME: homeDir,
            IPAB_HUB_DIR: join(homeDir, "wrong-dir"),
            IPAB_HUB_LISTEN: "127.0.0.1:1",
            IPAB_HUB_JOIN_CODE: "env-code",
          },
          signal: ac.signal,
        },
      );

      const ready = await readyPromise;
      expect(ready.swarmId).toBe(initResult.swarmId);
      expect(ready.headCid).toBe(initResult.headCid);

      // Call GET /v1/info authenticated as owner
      const authHeader = await signHubHttpRequest({
        method: "GET",
        pathAndQuery: "/v1/info",
        swarmId: ready.swarmId,
        bodyBytes: new Uint8Array(),
        identity: ownerIdentity,
      });
      const resp = await fetch(`${ready.url}/v1/info`, {
        headers: { authorization: authHeader },
      });
      expect(resp.status).toBe(200);
      const info = (await resp.json()) as { swarmId: string; headCid: string };
      expect(info.swarmId).toBe(initResult.swarmId);
      expect(info.headCid).toBe(initResult.headCid);

      // Trigger graceful shutdown
      ac.abort();
      expect(await servePromise).toBe(0);

      // Port should be closed and restarting on the same dir succeeds cleanly
      const ac2 = new AbortController();
      let ready2!: () => void;
      const p2 = new Promise<void>((r) => {
        ready2 = r;
      });
      const serve2 = runHubCli(
        ["serve", "--dir", hubDir, "--listen", "127.0.0.1:0"],
        {
          io: {
            out: () => {
              ready2();
            },
            err: () => {},
          },
          env: { HOME: homeDir },
          signal: ac2.signal,
        },
      );
      await p2;
      ac2.abort();
      expect(await serve2).toBe(0);
    });

    it("returns exit code 1 when serving a non-existent hub directory", async () => {
      const homeDir = await makeTempDir();
      const c = captureIO();
      const code = await runHubCli(
        ["serve", "--dir", join(homeDir, "missing"), "--listen", "127.0.0.1:0"],
        { io: c.io, env: { HOME: homeDir } },
      );
      expect(code).toBe(1);
      expect(c.stderr.join("\n")).toContain("Error:");
    });

    it("falls back to default listen address when IPAB_HUB_LISTEN is empty or whitespace", async () => {
      const homeDir = await makeTempDir();
      for (const rawListen of ["", "   "]) {
        const c = captureIO();
        const code = await runHubCli(
          ["serve", "--dir", join(homeDir, "missing")],
          {
            io: c.io,
            env: { HOME: homeDir, IPAB_HUB_LISTEN: rawListen },
          },
        );
        // Must pass listen parsing (exit code 1 from missing hub dir, not 2 from invalid --listen)
        expect(code).toBe(1);
        expect(c.stderr.join("\n")).not.toContain("Invalid --listen");
      }
    });

    it("supports global --json before subcommands, --version, and --help", async () => {
      const pkg = JSON.parse(
        await readFile(new URL("../package.json", import.meta.url), "utf8"),
      ) as { version: string };
      const homeDir = await makeTempDir();
      const hubDir = join(homeDir, "global-json-hub");

      const rHelp = captureIO();
      expect(await runHubCli(["--json", "--help"], { io: rHelp.io })).toBe(0);
      expect(rHelp.stdout.join("\n")).toContain("Usage: ipab-hub");

      const rVer = captureIO();
      expect(await runHubCli(["--json", "--version"], { io: rVer.io })).toBe(0);
      expect(JSON.parse(rVer.stdout.join("\n"))).toEqual({
        version: pkg.version,
      });

      const rInit = captureIO();
      expect(
        await runHubCli(
          ["--json", "init", "--dir", hubDir, "--name", "GJson"],
          {
            io: rInit.io,
            env: { HOME: homeDir },
          },
        ),
      ).toBe(0);
      const initJson = JSON.parse(rInit.stdout.join("\n")) as {
        name: string;
        dir: string;
        swarmId: string;
      };
      expect(initJson.name).toBe("GJson");
      expect(initJson.dir).toBe(hubDir);

      const ac = new AbortController();
      let resolveReady!: (payload: { swarmId: string; url: string }) => void;
      const readyPromise = new Promise<{ swarmId: string; url: string }>(
        (res) => {
          resolveReady = res;
        },
      );
      const servePromise = runHubCli(
        ["--json", "serve", "--dir", hubDir, "--listen", "127.0.0.1:0"],
        {
          io: {
            out: (text) => {
              resolveReady(
                JSON.parse(text) as { swarmId: string; url: string },
              );
            },
            err: () => {},
          },
          env: { HOME: homeDir },
          signal: ac.signal,
        },
      );
      const ready = await readyPromise;
      expect(ready.swarmId).toBe(initJson.swarmId);
      expect(ready.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      ac.abort();
      expect(await servePromise).toBe(0);
    });

    it("supports --public-host, --join-code-file, --trust-cloudflare, and rejects invalid/conflicting flags (ARCH-039, ARCH-043)", async () => {
      const homeDir = await makeTempDir();
      const hubDir = join(homeDir, "arch043-hub");
      const joinCodeFile = join(homeDir, "join-code.txt");
      const emptyCodeFile = join(homeDir, "empty-code.txt");
      await writeFile(joinCodeFile, "file-secret-123\n", "utf8");
      await writeFile(emptyCodeFile, "   \n", "utf8");

      const initOut = captureIO();
      expect(
        await runHubCli(["init", "--dir", hubDir, "--json"], {
          io: initOut.io,
          env: { HOME: homeDir },
        }),
      ).toBe(0);
      const initJson = JSON.parse(initOut.stdout.join("\n")) as {
        owner: string;
        swarmId: string;
      };

      // Invalid --public-host and conflicting join-code flags -> exit code 2
      for (const badArgv of [
        ["serve", "--dir", hubDir, "--public-host", "https://bad.example.com"],
        ["serve", "--dir", hubDir, "--public-host", "bad/path"],
        [
          "serve",
          "--dir",
          hubDir,
          "--join-code",
          "a",
          "--join-code-file",
          joinCodeFile,
        ],
        ["serve", "--dir", hubDir, "--join-code-file", emptyCodeFile],
        [
          "serve",
          "--dir",
          hubDir,
          "--join-code-file",
          joinCodeFile,
          "--no-join-requests",
        ],
      ]) {
        const c = captureIO();
        expect(
          await runHubCli(badArgv, { io: c.io, env: { HOME: homeDir } }),
          badArgv.join(" "),
        ).toBe(2);
      }

      // Serve with --public-host + --join-code-file + --trust-cloudflare
      const ac = new AbortController();
      let resolveReady!: (payload: { url: string }) => void;
      const readyPromise = new Promise<{ url: string }>((res) => {
        resolveReady = res;
      });
      const servePromise = runHubCli(
        [
          "serve",
          "--dir",
          hubDir,
          "--listen",
          "127.0.0.1:0",
          "--public-host",
          "hub.example.com",
          "--join-code-file",
          joinCodeFile,
          "--trust-cloudflare",
          "--json",
        ],
        {
          io: {
            out: (text) => {
              resolveReady(JSON.parse(text) as { url: string });
            },
            err: () => {},
          },
          env: { HOME: homeDir },
          signal: ac.signal,
        },
      );
      const ready = await readyPromise;
      try {
        const pair = await generateKeyPair();
        const applicant: Identity = {
          publicKey: pair.publicRaw,
          privateKey: pair.privatePkcs8,
        };
        const okBody = new TextEncoder().encode(
          JSON.stringify({ name: "Alice", joinCode: "file-secret-123" }),
        );
        const okAuth = await signHubHttpRequest({
          method: "POST",
          pathAndQuery: "/v1/membership/requests/create",
          owner: initJson.owner,
          host: "hub.example.com",
          bodyBytes: okBody,
          identity: applicant,
        });
        const resp = await fetch(`${ready.url}/v1/membership/requests/create`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: okAuth,
          },
          body: okBody,
        });
        expect(resp.status).toBe(202);
      } finally {
        ac.abort();
      }
      expect(await servePromise).toBe(0);
    });

    it("supports ipab-hub gc subcommand and serve ops flags (--gc-interval-ms, --max-storage-bytes, --api-rate-limit-max, --max-concurrent-requests, --log-requests) (ARCH-044)", async () => {
      const homeDir = await makeTempDir();
      const hubDir = join(homeDir, "arch044-cli-hub");

      // gc --help
      const rGcHelp = captureIO();
      expect(await runHubCli(["gc", "--help"], { io: rGcHelp.io })).toBe(0);
      expect(rGcHelp.stdout.join("\n")).toContain("ipab-hub gc");

      // Invalid gc & serve ops flags -> exit code 2
      for (const badArgv of [
        ["gc", "--dir"],
        ["gc", "--unknown"],
        ["serve", "--gc-interval-ms", "-1"],
        ["serve", "--gc-interval-ms", "abc"],
        ["serve", "--max-storage-bytes", "0"],
        ["serve", "--api-rate-limit-max", "not-a-num"],
        ["serve", "--max-concurrent-requests", ""],
      ]) {
        const c = captureIO();
        expect(
          await runHubCli(badArgv, { io: c.io, env: { HOME: homeDir } }),
          badArgv.join(" "),
        ).toBe(2);
      }

      // init then run gc in both --json and human modes
      const rInit = captureIO();
      expect(
        await runHubCli(["init", "--dir", hubDir, "--json"], {
          io: rInit.io,
          env: { HOME: homeDir },
        }),
      ).toBe(0);

      const rGcJson = captureIO();
      expect(
        await runHubCli(["gc", "--dir", hubDir, "--json"], {
          io: rGcJson.io,
          env: { HOME: homeDir },
        }),
      ).toBe(0);
      const gcPayload = JSON.parse(rGcJson.stdout.join("\n")) as {
        dir: string;
        removedBlocks: number;
        reclaimedBytes: number;
      };
      expect(gcPayload.dir).toBe(hubDir);
      expect(gcPayload.removedBlocks).toBe(0);
      expect(gcPayload.reclaimedBytes).toBe(0);

      const rGcHuman = captureIO();
      expect(
        await runHubCli(["gc"], {
          io: rGcHuman.io,
          env: { HOME: homeDir, IPAB_HUB_DIR: hubDir },
        }),
      ).toBe(0);
      expect(rGcHuman.stdout.join("\n")).toContain("GC completed for");

      const rGcEq = captureIO();
      expect(
        await runHubCli(["gc", `--dir=${hubDir}`], {
          io: rGcEq.io,
          env: { HOME: homeDir },
        }),
      ).toBe(0);

      // gc on missing directory -> exit code 1
      const rGcMissing = captureIO();
      expect(
        await runHubCli(["gc", "--dir", join(homeDir, "missing-hub")], {
          io: rGcMissing.io,
          env: { HOME: homeDir },
        }),
      ).toBe(1);

      // serve with ops flags + --log-requests emits structured JSON access logs on stderr
      const ac = new AbortController();
      const errLogs: string[] = [];
      let resolveReady!: (payload: { url: string }) => void;
      const readyPromise = new Promise<{ url: string }>((res) => {
        resolveReady = res;
      });
      const servePromise = runHubCli(
        [
          "serve",
          "--dir",
          hubDir,
          "--listen",
          "127.0.0.1:0",
          "--gc-interval-ms",
          "0",
          "--max-storage-bytes=10485760",
          "--api-rate-limit-max",
          "100",
          "--max-concurrent-requests",
          "16",
          "--log-requests",
          "--json",
        ],
        {
          io: {
            out: (text) => {
              resolveReady(JSON.parse(text) as { url: string });
            },
            err: (text) => {
              errLogs.push(text);
            },
          },
          env: { HOME: homeDir },
          signal: ac.signal,
        },
      );
      const ready = await readyPromise;
      try {
        const healthResp = await fetch(`${ready.url}/healthz`);
        expect(healthResp.status).toBe(200);
        expect(errLogs.length).toBeGreaterThanOrEqual(1);
        const logEntry = JSON.parse(errLogs[0]!) as {
          method: string;
          path: string;
          status: number;
        };
        expect(logEntry).toMatchObject({
          method: "GET",
          path: "/healthz",
          status: 200,
        });
      } finally {
        ac.abort();
      }
      expect(await servePromise).toBe(0);
    });

    it("supports default stdio, already-aborted serve signal, and rejects non-regular or oversized owner identity files", async () => {
      const homeDir = await makeTempDir();
      const hubDir = join(homeDir, "default-io-hub");

      // defaultIO.out and defaultIO.err when options.io is omitted
      const outSpy = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
      const errSpy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);
      try {
        expect(await runHubCli(["--version"])).toBe(0);
        expect(outSpy).toHaveBeenCalled();
        expect(await runHubCli(["unknown-subcommand"])).toBe(2);
        expect(errSpy).toHaveBeenCalled();
      } finally {
        outSpy.mockRestore();
        errSpy.mockRestore();
      }

      // Directory as owner key file -> INVALID_IDENTITY (exit 1)
      const dirKeyPath = join(homeDir, "key-is-dir");
      await mkdir(dirKeyPath, { recursive: true });
      const dirKeyOut = captureIO();
      expect(
        await runHubCli(["init", "--dir", hubDir], {
          io: dirKeyOut.io,
          env: { HOME: homeDir, IPAB_HUB_OWNER_KEY_FILE: dirKeyPath },
        }),
      ).toBe(1);
      expect(dirKeyOut.stderr.join("\n")).toContain("regular file");

      // Oversized (>16 KiB) owner key file -> INVALID_IDENTITY (exit 1)
      const hugeKeyPath = join(homeDir, "huge-key.json");
      await writeFile(hugeKeyPath, "x".repeat(20 * 1024), "utf8");
      const hugeKeyOut = captureIO();
      expect(
        await runHubCli(["init", "--dir", hubDir], {
          io: hugeKeyOut.io,
          env: { HOME: homeDir, IPAB_HUB_OWNER_KEY_FILE: hugeKeyPath },
        }),
      ).toBe(1);
      expect(hugeKeyOut.stderr.join("\n")).toContain("maximum size");

      // Valid init, then serve with already-aborted signal returns 0 immediately
      const initOut = captureIO();
      expect(
        await runHubCli(["init", "--dir", hubDir, "--json"], {
          io: initOut.io,
          env: { HOME: homeDir },
        }),
      ).toBe(0);
      const serveOut = captureIO();
      expect(
        await runHubCli(
          ["serve", "--dir", hubDir, "--listen", "127.0.0.1:0", "--json"],
          {
            io: serveOut.io,
            env: { HOME: homeDir },
            signal: AbortSignal.abort(),
          },
        ),
      ).toBe(0);
    });
  },
);
