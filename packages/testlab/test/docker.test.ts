import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { Testlab, waitFor, type CommandResult } from "../src/index.js";

const probe = `
const net = require("node:net");
const socket = net.connect({host: process.argv[1], port: 41234});
socket.setTimeout(500);
socket.on("connect", () => { console.log("connected"); socket.end(); });
socket.on("timeout", () => { console.error("timeout"); socket.destroy(); process.exitCode = 2; });
socket.on("error", (e) => { console.error(e.code); process.exitCode = 2; });
`;
const success = (result: CommandResult) => {
  expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
  return result.stdout;
};
const json = <T>(result: CommandResult): T => JSON.parse(success(result)) as T;

describe(
  "prepared offline Docker laboratory",
  { tags: ["release-e2e"] },
  () => {
    test(
      "overlap/isolation, independent clients and real Worker/IPAB onboarding with fresh receipt replication and get",
      { timeout: 240_000 },
      async () => {
        // Missing Docker/image is a failure, never an implicit download or skip.
        const dir = await mkdtemp(
          join(await realpath(tmpdir()), "ipab-testlab-docker-"),
        );
        const lab = await Testlab.up(
          {
            clients: ["a", "b", "c", "service-only"],
            networks: {
              "lan-a": { clients: ["a", "b"] },
              overlay: { clients: ["b", "c"] },
            },
          },
          { timeout: 30_000 },
        );
        try {
          expect(success(await lab.exec("a", ["ipab", "--version"]))).toBe(
            success(await lab.ipab("a", ["--version"])),
          );
          const statePath = join(dir, "state.json");
          await writeFile(statePath, JSON.stringify(lab.state));
          const piped = await new Promise<string>((resolve, reject) => {
            const child = execFile(
              process.execPath,
              [
                "dist/bin.js",
                "exec",
                "a",
                "--state",
                statePath,
                "--json",
                "--",
                "cat",
              ],
              { timeout: 10_000 },
              (error, stdout) => {
                if (error) reject(new Error(error.message, { cause: error }));
                else resolve(stdout);
              },
            );
            child.stdin!.end("UTF-8 输入\n");
          });
          expect(JSON.parse(piped)).toEqual({
            version: 1,
            exitCode: 0,
            stdout: "UTF-8 输入\n",
            stderr: "",
          });
          for (const client of lab.state.topology.clients) {
            expect(
              success(
                await lab.exec(client, [
                  "cat",
                  "/proc/sys/net/ipv4/ip_forward",
                ]),
              ).trim(),
            ).toBe("0");
            expect(
              success(await lab.exec(client, ["ip", "-j", "address"])),
            ).toContain("eth0");
            const routes = json<{ dst: string }[]>(
              await lab.exec(client, ["ip", "-j", "route"]),
            );
            expect(routes.some((route) => route.dst === "default")).toBe(false);
            success(
              await lab.exec(client, [
                "node",
                "-e",
                `
          const {spawn} = require("node:child_process");
          const child = spawn(process.execPath, ["-e", "require('node:net').createServer(s=>s.end('ok')).listen(41234,'0.0.0.0')"], {detached:true,stdio:"ignore"});
          child.unref();
        `,
              ]),
            );
            await waitFor(
              async () =>
                (await lab.exec(client, ["node", "-e", probe, "127.0.0.1"]))
                  .exitCode === 0,
              { timeout: 10_000 },
            );
          }
          const bLan = await lab.address("b", "lan-a");
          const cOverlay = await lab.address("c", "overlay");
          success(await lab.exec("a", ["node", "-e", probe, bLan]));
          success(await lab.exec("b", ["node", "-e", probe, cOverlay]));
          expect(
            (await lab.exec("a", ["node", "-e", probe, cOverlay])).exitCode,
          ).toBe(2);
          const serviceOnlyAddress = success(
            await lab.exec("service-only", [
              "node",
              "-e",
              `
        console.log(Object.values(require('node:os').networkInterfaces()).flat().find(i=>!i.internal&&i.family==='IPv4').address)
      `,
            ]),
          ).trim();
          expect(
            (await lab.exec("a", ["node", "-e", probe, serviceOnlyAddress]))
              .exitCode,
          ).toBe(2);
          expect(
            (await lab.exec("a", ["node", "-e", probe, "1.1.1.1"])).exitCode,
          ).toBe(2);
          expect(
            await lab.exec(
              "a",
              [
                "node",
                "-e",
                "process.stdout.write(process.env.VALUE);process.stderr.write('expected');process.exit(17)",
              ],
              { env: { VALUE: "opaque ; $(no-shell)" }, cwd: "/home/lab" },
            ),
          ).toEqual({
            exitCode: 17,
            stdout: "opaque ; $(no-shell)",
            stderr: "expected",
          });
          await expect(
            lab.exec("a", ["node", "-e", "setInterval(()=>{},1000)"], {
              timeout: 50,
            }),
          ).rejects.toThrow("timed out");

          const ipab = (client: string, args: string[]) =>
            lab.ipab(client, ["--json", ...args], { timeout: 90_000 });
          success(await ipab("a", ["config", "set", "swarm.pivot", "true"]));
          // Keep periodic content refresh separate from the receipt/payload assertion.
          success(
            await ipab("a", ["config", "set", "swarm.syncInterval", "86400"]),
          );
          success(await ipab("b", ["config", "set", "swarm.pivot", "true"]));
          success(
            await ipab("b", ["config", "set", "swarm.syncInterval", "86400"]),
          );
          const creation = json<{ configUrl: string }>(
            await ipab("a", [
              "swarm",
              "create",
              "--name",
              "Testlab",
              "--alias",
              "work",
            ]),
          );
          expect(creation.configUrl).toMatch(
            /^https:\/\/variables\.test:8787\/v1\//,
          );
          success(
            await ipab("b", ["swarm", "set", "work", creation.configUrl]),
          );
          success(
            await ipab("b", [
              "swarm",
              "request",
              "work",
              "--output",
              "/home/lab/request.json",
            ]),
          );
          await lab.copy(
            "b",
            "/home/lab/request.json",
            "a",
            "/home/lab/request.json",
          );
          success(
            await ipab("a", [
              "swarm",
              "approve",
              "/home/lab/request.json",
              "--pivot",
              "--yes",
            ]),
          );
          success(
            await ipab("b", [
              "get",
              "--refresh",
              "ipab://work/",
              "--output",
              "/home/lab/initial-root",
            ]),
          );
          const owner = json<{ owner: string }>(
            await ipab("a", ["swarm", "status", "--refresh"]),
          ).owner;
          const request = json<{ member: string }>(
            await lab.exec("b", ["cat", "/home/lab/request.json"]),
          );
          expect(request.member).not.toBe(owner);
          await waitFor(
            async () => {
              const ready = await lab.exec(
                "b",
                [
                  "node",
                  "-e",
                  `
              (async () => {
                const {port} = JSON.parse(require("node:fs").readFileSync("/home/lab/state/swarm-daemon/endpoint.json","utf8"));
                const response = await fetch("http://127.0.0.1:"+port+"/api/status");
                const status = await response.json();
                const swarm = status.swarms[0];
                process.exitCode = swarm?.receiptRpc.active && swarm.sync.lastSuccessAt &&
                  Date.parse(swarm.connections.observedAt) > Date.parse(swarm.sync.lastSuccessAt) ? 0 : 1;
              })().catch(() => { process.exitCode = 1; });
            `,
                ],
                { timeout: 5000 },
              );
              return ready.exitCode === 0;
            },
            { timeout: 60_000, interval: 500 },
          );
          const marker = `fresh-${randomUUID()}`;
          success(
            await lab.exec("a", [
              "node",
              "-e",
              "require('node:fs').writeFileSync('/home/lab/fresh.txt',process.argv[1])",
              marker,
            ]),
          );
          expect(
            (
              await lab.exec("b", [
                "test",
                "-e",
                "/home/lab/received/fresh.txt",
              ])
            ).exitCode,
          ).toBe(1);
          // Publishing replicates this fresh payload into Pivot b's Kubo via the receipt;
          // the following get verifies export, not a Kubo cache miss after that replication.
          success(
            await ipab("a", ["publish", "notes/fresh", "/home/lab/fresh.txt"]),
          );
          success(
            await ipab("b", [
              "get",
              "--refresh",
              "ipab://work/notes/fresh",
              "--output",
              "/home/lab/received",
            ]),
          );
          expect(
            success(
              await lab.exec("b", ["cat", "/home/lab/received/fresh.txt"]),
            ),
          ).toBe(marker);
          const stateA = success(
            await lab.exec("a", [
              "node",
              "-e",
              "console.log(require('node:fs').readdirSync('/home/lab/state').sort().join(','))",
            ]),
          );
          const stateC = success(
            await lab.exec("service-only", [
              "node",
              "-e",
              "console.log(require('node:fs').readdirSync('/home/lab/state').sort().join(','))",
            ]),
          );
          expect(stateA).not.toBe(stateC);
        } catch (error) {
          const diagnostics: Record<string, unknown> = {};
          for (const client of ["a", "b", "c"]) {
            try {
              diagnostics[client] = {
                daemon: await lab.exec(
                  client,
                  [
                    "tail",
                    "-n",
                    "100",
                    "/home/lab/state/swarm-daemon/daemon.log",
                  ],
                  { timeout: 5000 },
                ),
                status: await lab.ipab(
                  client,
                  ["--json", "swarm", "status", "--refresh"],
                  { timeout: 5000 },
                ),
              };
            } catch (failure) {
              diagnostics[client] = String(failure);
            }
          }
          await mkdir(resolve(".test-work"), { recursive: true });
          await writeFile(
            resolve(".test-work", `failure-${lab.state.runId}.json`),
            JSON.stringify(diagnostics, null, 2),
          );
          throw error;
        } finally {
          try {
            await lab.down();
          } finally {
            await rm(dir, {
              recursive: true,
              force: true,
              maxRetries: 5,
              retryDelay: 200,
            });
          }
        }
      },
    );
  },
);
