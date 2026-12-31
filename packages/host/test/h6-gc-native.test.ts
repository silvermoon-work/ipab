import { buffer } from "node:stream/consumers";
import { describe, expect, it } from "vitest";
import {
  bind,
  commit,
  physicalBlocks,
  remove,
  target,
  withNativeHost,
} from "./helpers/h6-native.js";

describe("H6 native GC authorization", { tags: ["release-e2e"] }, () => {
  it("denies manual GC by default at L0", { timeout: 45_000 }, async () => {
    await withNativeHost("default", false, async ({ kernel }) => {
      await expect(
        kernel.gc.run({}, { signal: AbortSignal.timeout(5_000) }),
      ).rejects.toMatchObject({ httpStatus: 403, code: "gc.disabled" });
      console.log("H6 permission: 403 gc.disabled");
    });
  });

  it(
    "admits a single manual round and protects a recently replaced head",
    { timeout: 90_000 },
    async () => {
      await withNativeHost(
        "permission",
        true,
        async ({ kernel, wb, ipc, blocksDir }) => {
          expect(wb).not.toHaveProperty("gc");
          expect(wb).not.toHaveProperty("root");
          expect(wb.content).not.toHaveProperty("gc");
          expect(wb.content).not.toHaveProperty("listRoots");
          for (const route of [
            "/v2/gc/run",
            "/v2/root/list",
            "/v2/root/create",
          ]) {
            await expect(
              ipc.requestJson("POST", route, {}),
            ).rejects.toMatchObject({ statusCode: 404 });
          }
          const draft = await wb.createTemporaryRoot({ cid: null });
          try {
            const bytes = Buffer.from("H6 permission positive control");
            const { cid } = await draft.client.uploadFile(bytes);
            await commit(draft.client, bind("/window/leaf", cid));
            const old = await draft.client.content.snapshot();
            const oldDir = await draft.client.content.inspect({
              target: target("/window"),
            });
            const before = await physicalBlocks(blocksDir, old.headCid);
            expect(before).not.toHaveLength(0);
            const replacedAt = performance.now();
            await commit(
              draft.client,
              remove("/window", oldDir.cid),
              bind("/kept", cid),
            );

            // Unique directory names keep the native marker busy without concurrent uploads.
            for (let base = 0; base < 1024; base += 128) {
              await commit(
                draft.client,
                ...Array.from({ length: 128 }, (_, i) =>
                  bind(`/mark/${base + i}/leaf-${base + i}`, cid),
                ),
              );
            }
            const signal = AbortSignal.timeout(20_000);
            await Promise.all([
              kernel.kernel.ping({ signal }),
              kernel.kernel.ping({ signal }),
            ]);
            let settled = 0;
            let busyWhilePending = false;
            const calls = Array.from({ length: 2 }, async () => {
              try {
                return await kernel.gc.run({}, { signal });
              } catch (error) {
                busyWhilePending ||= settled === 0;
                throw error;
              } finally {
                settled++;
              }
            });
            const results = await Promise.allSettled(calls);
            expect(
              results.filter((entry) => entry.status === "fulfilled"),
            ).toHaveLength(1);
            const rejected = results.find(
              (entry) => entry.status === "rejected",
            );
            expect(rejected).toMatchObject({
              status: "rejected",
              reason: { httpStatus: 409, code: "gc.busy" },
            });
            expect(busyWhilePending).toBe(true);
            expect(performance.now() - replacedAt).toBeLessThan(900_000);
            expect(await physicalBlocks(blocksDir, old.headCid)).toEqual(
              before,
            );
            expect(
              await buffer(
                (await draft.client.downloadFile({ target: target("/kept") }))
                  .stream,
              ),
            ).toEqual(bytes);
            console.log("H6 permission: 409 gc.busy; protected old head", {
              cid: old.headCid,
              before,
            });
          } finally {
            await draft.release();
          }
        },
      );
    },
  );
});
