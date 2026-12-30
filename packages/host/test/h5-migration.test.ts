import { spawnSync } from "node:child_process";
import {
  link,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { CarWriter } from "@ipld/car";
import * as pb from "@ipld/dag-pb";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { describe, expect, it } from "vitest";
import { inspectCar } from "../src/internal/h5/car.js";
import { inventory, readSmall } from "../src/internal/h5/io.js";
import { withNative } from "../src/internal/h5/native.js";
import { equal, strictJson } from "../src/internal/h5/protocol.js";

const script = fileURLToPath(
  new URL("../dist/internal/h5/cli.js", import.meta.url),
);

function h5(...args: string[]) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
}

describe("H5 offline maintenance entry point", { tags: ["unit"] }, () => {
  it("reports an early native exit without exposing native stderr", async () => {
    const privatePath = path.join(tmpdir(), "h5-private-diagnostic-marker");
    await expect(
      withNative(
        privatePath,
        process.execPath,
        () =>
          Promise.reject(
            Object.assign(new Error("not listening"), { code: "ENOENT" }),
          ),
        AbortSignal.timeout(5000),
        () => Promise.reject(new Error("must not enter the callback")),
      ),
    ).rejects.toMatchObject({
      code: "KERNEL_EXIT",
      message: expect.stringMatching(
        /^KERNEL_EXIT: startup \(exit=\d+; stderr=invalid-argument\)$/u,
      ) as unknown,
    });
  });

  it("does not execute an operation without arguments", () => {
    const result = h5();
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("h5 export");
  });

  describe("H5 independent CAR and JSON checks", { tags: ["unit"] }, () => {
    async function block(code: number, bytes: Uint8Array) {
      return { cid: CID.createV1(code, await sha256.digest(bytes)), bytes };
    }

    it("only accepts complete byte-verified single-root CARs", async () => {
      const leaf = await block(0x55, Buffer.from("shared"));
      const unrelated = await block(0x55, Buffer.from("unrelated"));
      const root = await block(
        pb.code,
        pb.encode({
          Data: Uint8Array.of(8, 1),
          Links: [{ Hash: leaf.cid, Name: "file", Tsize: 6 }],
        }),
      );
      const cases = [
        { blocks: [root, leaf], expected: root.cid, code: null },
        { blocks: [root], expected: root.cid, code: "CAR_INCOMPLETE" },
        {
          blocks: [root, leaf, unrelated],
          expected: root.cid,
          code: "CAR_UNRELATED_BLOCK",
        },
        {
          blocks: [root, { ...leaf, bytes: unrelated.bytes }],
          expected: root.cid,
          code: "CAR_BLOCK_DIGEST",
        },
        {
          blocks: [root, leaf, leaf],
          expected: root.cid,
          code: "CAR_DUPLICATE_BLOCK",
        },
        { blocks: [root, leaf], expected: leaf.cid, code: "CAR_ROOT" },
      ];
      const scratch = await mkdtemp(path.join(tmpdir(), "h5-car-unit-"));
      try {
        for (const [i, fixture] of cases.entries()) {
          const { writer, out } = CarWriter.create([root.cid]);
          const write = async () => {
            for (const value of fixture.blocks) await writer.put(value);
            await writer.close();
          };
          const [bytes] = await Promise.all([
            buffer(Readable.from(out)),
            write(),
          ]);
          const file = path.join(scratch, `${i}.car`);
          await writeFile(file, bytes);
          const result = inspectCar(
            file,
            path.join(scratch, `${i}.sqlite`),
            fixture.expected.toString(),
            AbortSignal.timeout(5000),
          );
          if (fixture.code)
            await expect(result).rejects.toMatchObject({ code: fixture.code });
          else
            await expect(result).resolves.toMatchObject({
              bytes: String(bytes.length),
              changes: [
                {
                  kind: "bind",
                  path: "/file",
                  cid: leaf.cid.toString(),
                  expect: { kind: "absent" },
                },
              ],
            });
        }
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    });

    it("rejects duplicate keys and obsolete root identities", () => {
      expect(() =>
        strictJson(
          Buffer.from('{"rootId":"a","root\\u0049d":"b"}'),
          "manifest",
        ),
      ).toThrow("INVALID_JSON");
      expect(() => {
        equal(
          { rootId: "a", instanceId: "obsolete" },
          { rootId: "a" },
          "manifest",
        );
      }).toThrow("manifest.instanceId");
    });
  });

  it("requires explicit confirmation before attempting a restore", () => {
    const result = h5(
      "restore",
      "--plan",
      "missing-plan.json",
      "--evidence",
      "missing-evidence",
      "--out",
      "unused-output",
    );
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("--confirm-before-writes");
    expect(result.stderr).not.toContain("ENOENT");
  });

  it("only accepts hard links when explicitly reading installed metadata", async () => {
    const scratch = await mkdtemp(
      path.join(await realpath(tmpdir()), "h5-links-"),
    );
    try {
      const storeFile = path.join(scratch, "stored.json");
      const installed = path.join(scratch, "package.json");
      await writeFile(storeFile, "{}");
      await link(storeFile, installed);
      await expect(readSmall(installed, "plan")).rejects.toMatchObject({
        code: "PATH_ALIAS",
      });
      await expect(
        readSmall(installed, "kernel", { allowHardLinks: true }),
      ).resolves.toEqual(Buffer.from("{}"));
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "win32")(
    "preserves Windows ACLs when the backup path exceeds MAX_PATH",
    async () => {
      const scratch = await mkdtemp(path.join(tmpdir(), "h5-long-path-"));
      try {
        const source = path.join(scratch, "source");
        const target = path.join(scratch, "a".repeat(180), "b".repeat(90));
        await mkdir(source);
        await mkdir(target, { recursive: true });
        await writeFile(path.join(source, "fixture.txt"), "H5\n");
        const signal = AbortSignal.timeout(10_000);
        const copied = await inventory(source, signal, target);
        expect((await inventory(target, signal)).digest).toBe(copied.digest);
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    },
  );
});
