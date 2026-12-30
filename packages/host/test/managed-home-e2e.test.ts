import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureSecureDirectory, L1IpcClient } from "@ipab/host-client";
import { describe, expect, it } from "vitest";
import { L1Host } from "../src/l1-host.js";
type ConnectHomeEndpoint =
  typeof import("../src/managed-home-client.js").connectHomeEndpoint;

function probeUpgrade(endpoint: string): Promise<number | string> {
  return new Promise((resolve) => {
    const request = http.request({
      socketPath: endpoint,
      path: "/v1/managed-home",
      headers: { Connection: "Upgrade", Upgrade: "ipab-home-v1" },
      signal: AbortSignal.timeout(3_000),
    });
    request.on("upgrade", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode ?? "missing status");
    });
    request.on("response", (response) => {
      response.resume();
      resolve(response.statusCode ?? "missing status");
    });
    request.on("error", (error) => resolve(error.message));
    request.end();
  });
}

describe(
  "managed Home on the real local IPC and shared kernel",
  {
    tags: ["release-e2e"],
  },
  () => {
    it(
      "isolates roots, revokes old writers and resumes the same roots after Host restart",
      {
        timeout: 60_000,
      },
      async () => {
        const fixture = await mkdtemp(
          path.join(tmpdir(), "ipab-managed-home-"),
        );
        const stateDir = path.join(fixture, "state");
        const host = new L1Host({ stateDir });
        const clients: Awaited<ReturnType<ConnectHomeEndpoint>>[] = [];
        async function connect() {
          const { connectHomeEndpoint } =
            await import("../src/managed-home-client.js");
          const { stateHash, workbenchRunId } = host.getStatus();
          const client = await connectHomeEndpoint(host.getEndpoint(), {
            stateHash,
            workbenchRunId,
          });
          clients.push(client);
          return client;
        }

        try {
          await ensureSecureDirectory(stateDir);
          await host.start();
          await expect(probeUpgrade(host.getEndpoint())).resolves.toBe(101);
          const main = new L1IpcClient({ stateDir });
          const mainHead = await main.content.snapshot();
          const firstBlock = await main.uploadFile(Buffer.from("first Home"));
          const secondBlock = await main.uploadFile(Buffer.from("second Home"));
          const [a, b, contender] = await Promise.all([
            connect(),
            connect(),
            connect(),
          ]);
          const [first, second] = await Promise.all([
            a.initialize("first", randomUUID()),
            b.initialize("second", randomUUID()),
          ]);
          expect(first.identity.deviceId).toBe(second.identity.deviceId);
          expect(first.identity.rootId).not.toBe(second.identity.rootId);
          expect(first.identity.rootId).not.toBe("main");
          await expect(contender.resume(first.identity)).rejects.toMatchObject({
            code: "HOME_BUSY",
          });

          const firstHead = await first.snapshot();
          const result = await first.commit({
            expectedHead: firstHead.headCid,
            changes: [{ op: "bind", path: "/value", cid: firstBlock.cid }],
          });
          const secondHead = await second.snapshot();
          await second.commit({
            expectedHead: secondHead.headCid,
            changes: [{ op: "bind", path: "/value", cid: secondBlock.cid }],
          });

          await first.release();
          const replacement = await contender.resume(first.identity);
          await expect(
            first.commit({
              expectedHead: result.headCid,
              changes: [{ op: "remove", path: "/value" }],
            }),
          ).rejects.toMatchObject({ code: "LEASE_REVOKED" });
          await expect(replacement.inspect("/value")).resolves.toMatchObject({
            cid: firstBlock.cid,
          });
          await expect(second.inspect("/value")).resolves.toMatchObject({
            cid: secondBlock.cid,
          });

          const rejected = await connect();
          await expect(
            rejected.resume({
              ...first.identity,
              rootId: second.identity.rootId,
            }),
          ).rejects.toMatchObject({ code: "HOME_IDENTITY_MISMATCH" });
          await expect(main.content.snapshot()).resolves.toMatchObject({
            headCid: mainHead.headCid,
          });

          await host.stop();
          await host.start();
          const restored = await (await connect()).resume(first.identity);
          expect(restored.identity).toEqual(first.identity);
          await expect(restored.inspect("/value")).resolves.toMatchObject({
            cid: firstBlock.cid,
          });
        } finally {
          for (const client of clients) client.close();
          await host.stop();
          await rm(fixture, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        }
      },
    );
  },
);
