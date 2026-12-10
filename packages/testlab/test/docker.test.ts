import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
      "overlap/isolation, independent clients, file handoff and offline IPAB CLI execution",
      { timeout: 120_000 },
      async () => {
        // Missing Docker/image is a failure, never an implicit download or skip.
        const dir = await mkdtemp(
          join(await realpath(tmpdir()), "ipab-testlab-docker-"),
        );
        const lab = await Testlab.up(
          {
            clients: ["a", "b", "c", "isolated"],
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
          expect(
            (await lab.exec("a", ["node", "-e", probe, "1.1.1.1"])).exitCode,
          ).toBe(2);
          expect(
            (await lab.exec("isolated", ["node", "-e", probe, bLan])).exitCode,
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

          const marker = `fresh-${randomUUID()}`;
          success(
            await lab.exec("a", [
              "node",
              "-e",
              "require('node:fs').writeFileSync('/home/lab/fresh.txt',process.argv[1])",
              marker,
            ]),
          );
          await lab.copy("a", "/home/lab/fresh.txt", "b", "/home/lab/copy.txt");
          expect(
            success(await lab.exec("b", ["cat", "/home/lab/copy.txt"])),
          ).toBe(marker);
          expect(
            (await lab.exec("isolated", ["test", "-e", "/home/lab/fresh.txt"]))
              .exitCode,
          ).toBe(1);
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
