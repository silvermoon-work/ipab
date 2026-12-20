import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as CliDaemonModule from "../src/cli-daemon.js";
import { HostError } from "../src/host-error.js";
import { DaemonSwarmFsHandlers } from "../src/daemon-service/swarm-fs-handlers.js";
import {
  createConsoleGrant,
  SystemConsoleHost,
  type SystemConsolePorts,
} from "../src/system-console.js";

const cliDaemonMocks = vi.hoisted(() => ({
  openCliClient: vi.fn<typeof CliDaemonModule.openCliClient>(),
}));

vi.mock("../src/cli-daemon.js", async (importOriginal) => {
  const actual = await importOriginal<typeof CliDaemonModule>();
  return {
    ...actual,
    openCliClient: (...args: Parameters<typeof actual.openCliClient>) =>
      cliDaemonMocks.openCliClient(...args),
  };
});

import { runCli } from "../src/cli.js";

describe(
  "search query early validation and dispatch isolation (BUG-023)",
  { tags: ["mock"] },
  () => {
    beforeEach(() => {
      cliDaemonMocks.openCliClient.mockReset();
    });

    it("rejects invalid fs search CLI queries before calling openCliClient", async () => {
      for (const bad of ["", "x".repeat(257), "a\nb", "a\u007f"]) {
        const out: string[] = [];
        const err: string[] = [];
        const io = {
          tty: false,
          out: (text: string) => out.push(text),
          err: (text: string) => err.push(text),
          confirm: () => Promise.resolve(false),
        };
        const code = await runCli(["fs", "search", bad, "--json"], io, {});
        expect(code, JSON.stringify(bad)).toBe(2);
        expect(JSON.parse(out.join("")), JSON.stringify(bad)).toEqual({
          error: "Search query must be 1..256 characters without controls.",
          code: "INVALID_ARGUMENT",
          exitCode: 2,
          phase: "arguments",
        });
        expect(err.join("")).toContain(
          "Search query must be 1..256 characters without controls.",
        );
      }
      expect(cliDaemonMocks.openCliClient).not.toHaveBeenCalled();
    });

    it("rejects malformed handleSwarmSearch API queries before resolving Hubs or refreshing", async () => {
      const hubResolve = vi.fn();
      const createSwarmContext = vi.fn();
      const handlers = new DaemonSwarmFsHandlers({
        hubManager: { resolve: hubResolve },
        createSwarmContext,
      } as unknown as ConstructorParameters<typeof DaemonSwarmFsHandlers>[0]);

      for (const body of [
        { swarm: "work" },
        { swarm: "work", q: null },
        { swarm: "work", q: 123 },
        { swarm: "work", q: "" },
        { swarm: "work", q: "x".repeat(257) },
        { swarm: "work", q: "a\u007f" },
      ]) {
        let caught: unknown;
        try {
          await handlers.handleSwarmSearch(body, () => {});
        } catch (error) {
          caught = error;
        }
        expect(caught, JSON.stringify(body)).toBeInstanceOf(HostError);
        expect(caught, JSON.stringify(body)).toMatchObject({
          message: "Search query must be 1..256 characters without controls.",
          exitCode: 2,
          code: "INVALID_ARGUMENT",
          phase: "arguments",
        });
      }
      expect(hubResolve).not.toHaveBeenCalled();
      expect(createSwarmContext).not.toHaveBeenCalled();
    });

    it("preserves CONSOLE_INVALID_ARGUMENT in SystemConsoleHost fsSearch", async () => {
      const fsSearch = vi.fn();
      const consoleCid =
        "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
      const ports = {
        stateDir: "D:\\fake-state",
        generation: "gen-1",
        persistOperations: false,
        isRunActive: () => true,
        currentConfiguredConsoleCid: () => consoleCid,
        fsSearch,
      } as unknown as SystemConsolePorts;
      const host = new SystemConsoleHost(ports);
      const grant = createConsoleGrant({
        runId: "run-console",
        appCid: consoleCid,
        currentConfiguredConsoleCid: consoleCid,
        generation: "gen-1",
        permissions: ["daemon.observe"],
      });
      expect(grant).not.toBeNull();

      const signal = new AbortController().signal;
      for (const bad of ["", "x".repeat(257), "a\n"]) {
        await expect(
          host.query(
            grant,
            {
              kind: "fsSearch",
              identityKey: "local:builtin",
              q: bad,
            },
            signal,
          ),
        ).rejects.toMatchObject({
          code: "CONSOLE_INVALID_ARGUMENT",
        });
      }
      expect(fsSearch).not.toHaveBeenCalled();
    });
  },
);
