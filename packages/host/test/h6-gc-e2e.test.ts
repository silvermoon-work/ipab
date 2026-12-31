import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";
import { connectHomeEndpoint } from "../src/managed-home-client.js";
import {
  assertPhysical,
  bind,
  carBlocks,
  commit,
  minute,
  physicalBlocks,
  remove,
  sha256,
  target,
  withNativeHost,
} from "./helpers/h6-native.js";

const chunkSize = 256 * 1024;
const streamChunks = 384;
const streamBytesPerMs = (32 * 1024) / 1_000;

function fixtureChunk(label: number, index: number) {
  const bytes = Buffer.alloc(chunkSize, label);
  bytes.writeUInt32BE(index);
  return bytes;
}

function* fixtureBytes(label: number, count: number) {
  for (let i = 0; i < count; i++) yield fixtureChunk(label, i);
}

async function exercise(mode: "auto" | "manual") {
  const manual = mode === "manual";
  await withNativeHost(mode, manual, async (f) => {
    const { host, ipc, wb, kernel, blocksDir, boot, rounds, live } = f;
    const wall = Date.now();
    const mono = performance.now();
    const signal = AbortSignal.timeout(105 * minute);
    const step = (phase: string, data: object = {}) => {
      live();
      signal.throwIfAborted();
      expect(
        Math.abs(Date.now() - wall - (performance.now() - mono)),
      ).toBeLessThan(2_000);
      console.log(
        "H6 timeline",
        JSON.stringify({
          mode,
          phase,
          utc: new Date().toISOString(),
          ms: Math.round(performance.now() - boot),
          ...data,
        }),
      );
    };
    const at = async (ms: number) => {
      await sleep(Math.max(0, boot + ms - performance.now()), undefined, {
        signal,
      });
      live();
    };
    const timer = async (
      index: number,
      tick: number,
      pump?: () => Promise<void>,
    ) => {
      const deadline = boot + tick * minute + 45_000;
      for (;;) {
        live();
        const found = rounds
          .slice(index)
          .find(({ line }) => /\bsources=timer\b/.test(line));
        if (found) {
          expect(found.line).toMatch(/\bresult="complete"/);
          expect(found.at).toBeGreaterThan(boot + tick * minute - 10_000);
          return found;
        }
        if (performance.now() >= deadline) {
          throw new Error(
            `Missing timer GC at minute ${tick}: ${JSON.stringify(rounds.slice(index))}`,
          );
        }
        if (pump) await pump();
        else await sleep(250, undefined, { signal });
      }
    };
    let manualCalls = 0;
    const sweep = async () => {
      const mark = rounds.length;
      manualCalls++;
      const report = await kernel.gc.run(
        {},
        { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) },
      );
      const until = performance.now() + 5_000;
      while (rounds.length === mark && performance.now() < until)
        await sleep(20, undefined, { signal });
      expect(rounds.slice(mark).map(({ line }) => line)).toEqual([
        expect.stringMatching(
          new RegExp(
            `sources=manual\\b.*generation=Some\\(${report.generation}\\).*result="complete"`,
          ),
        ),
      ]);
      step("manual-result", { report });
      return report;
    };

    const homeClient = await connectHomeEndpoint(
      host.getEndpoint(),
      host.getStatus(),
    );
    const leases: Awaited<ReturnType<typeof wb.createTemporaryRoot>>[] = [];
    const lease = async () => {
      const root = await wb.createTemporaryRoot({ cid: null, ttlMs: 900_000 });
      leases.push(root);
      return root;
    };
    const release = async (root: (typeof leases)[number]) => {
      await root.release();
      leases.splice(leases.indexOf(root), 1);
    };
    let reader: Readable | undefined;
    try {
      const home = await homeClient.initialize("h6-shared", randomUUID());
      const side = await lease();
      const mainBytes = Buffer.from("independent main H6 control");
      const privateBytes = Buffer.from(
        "independent default private H6 control",
      );
      const sharedBytes = Buffer.from("shared Home and lease H6 control");
      const mainFile = (await wb.uploadFile(mainBytes)).cid;
      await commit(wb, bind("/control/leaf", mainFile));
      const mainDir = (await wb.content.inspect({ target: target("/control") }))
        .cid;
      const priv = ipc.localContent.private;
      const privFile = (await priv.uploadFile(privateBytes)).cid;
      const privateHead = (await commit(priv, bind("/private-leaf", privFile)))
        .headCid;
      const sharedFile = (await side.client.uploadFile(sharedBytes)).cid;
      const sideFile = (
        await side.client.uploadFile(Buffer.from("only on lease T"))
      ).cid;
      await commit(
        side.client,
        bind("/same/shared", sharedFile),
        bind("/side", sideFile),
      );
      const sharedCid = (
        await side.client.content.inspect({ target: target("/same") })
      ).cid;
      const homeFile = (await wb.uploadFile(Buffer.from("only on Home P"))).cid;
      const homeHead = (
        await home.commit({
          expectedHead: (await home.snapshot()).headCid,
          changes: [bind("/same", sharedCid), bind("/home", homeFile)],
        })
      ).headCid;
      const sharedBlocks = await carBlocks(side.client, "/same", sharedCid);
      expect((await home.inspect("/same")).cid).toBe(sharedCid);
      expect(
        await buffer(
          (await side.client.downloadFile({ target: target("/same/shared") }))
            .stream,
        ),
      ).toEqual(sharedBytes);
      await release(side);
      const sideRemoved = performance.now();
      await expect(side.client.content.snapshot()).rejects.toMatchObject({
        httpStatus: 410,
        code: "temporaryRoot.gone",
      });
      step("T-released", { sharedCid, homeHead, privateHead });

      const flight = await lease();
      const flightFile = (
        await flight.client.uploadFile(
          Readable.from(fixtureBytes(70, streamChunks), { objectMode: false }),
        )
      ).cid;
      const flightUpload = performance.now();
      await commit(flight.client, bind("/stream", flightFile));
      const flightBlocks = await carBlocks(
        flight.client,
        "/stream",
        flightFile,
      );
      const tailDigest = sha256(fixtureChunk(70, streamChunks - 1));
      const tail = [...flightBlocks].filter(
        ([, block]) => block.codec === 0x55 && block.digest === tailDigest,
      );
      expect(tail).toHaveLength(1);
      const l1Digest = createHash("sha256");
      for await (const chunk of (
        await flight.client.downloadFile({ target: target("/stream") })
      ).stream) {
        if (!Buffer.isBuffer(chunk))
          throw new Error("Non-buffer L1 stream chunk");
        l1Digest.update(chunk);
      }
      const expected = createHash("sha256");
      for (const chunk of fixtureBytes(70, streamChunks))
        expected.update(chunk);
      const fileDigest = expected.digest("hex");
      expect(l1Digest.digest("hex")).toBe(fileDigest);
      await assertPhysical(blocksDir, flightBlocks, "F-initial", true);

      // Upload after startup so the minute-60 timer cannot race the manual proof.
      await at(45_000);
      const orphan = await lease();
      const orphanFile = (
        await orphan.client.uploadFile(
          Readable.from(fixtureBytes(79, 5), { objectMode: false }),
        )
      ).cid;
      const orphanHead = (
        await commit(orphan.client, bind("/orphan/deep/file", orphanFile))
      ).headCid;
      // Upload the directory closure too; the file upload protects only its own DAG.
      const car = await orphan.client.downloadCar({ target: target("/") });
      const uploadStarted = Date.now();
      const upload = await orphan.client.uploadCar(car.stream);
      const orphanUpload = performance.now();
      expect(upload.cid).toBe(orphanHead);
      expect(Date.parse(upload.protectedUntil)).toBeGreaterThanOrEqual(
        uploadStarted + 60 * minute,
      );
      const orphanBlocks = await carBlocks(orphan.client, "/", orphanHead);
      const positives = [
        await carBlocks(wb, "/", (await wb.content.snapshot()).headCid),
        await carBlocks(priv, "/", privateHead),
        sharedBlocks,
        flightBlocks,
      ];
      for (const cid of orphanBlocks.keys())
        expect(positives.some((car) => car.has(cid))).toBe(false);
      expect(
        [...orphanBlocks.values()].filter((block) => block.codec === 0x55)
          .length,
      ).toBeGreaterThan(1);
      await assertPhysical(blocksDir, orphanBlocks, "O-before-release", true);
      await release(orphan);
      const orphanRemoved = performance.now();
      step("O-released", {
        orphanHead,
        uploadMs: orphanUpload - boot,
        uploadUntilMs: orphanUpload - boot + 60 * minute,
        protectedUntil: upload.protectedUntil,
        oldHeadUntilMs: orphanRemoved - boot + 15 * minute,
      });

      const timersFrom = rounds.length;
      await at(10 * minute);
      await flight.renew(900_000);
      await at(13 * minute);
      await commit(wb, bind("/window-unique/leaf", mainFile));
      const windowCid = (await wb.content.snapshot()).headCid;
      const window = (
        await wb.content.inspect({ target: target("/window-unique") })
      ).cid;
      const mainHead = (await commit(wb, remove("/window-unique", window)))
        .headCid;
      const windowRemoved = performance.now();
      const windowBefore = await physicalBlocks(blocksDir, windowCid);
      expect(windowBefore).not.toHaveLength(0);
      if (manual) await sweep();
      else await timer(timersFrom, 15);
      expect(performance.now() - windowRemoved).toBeLessThan(15 * minute);
      expect(await physicalBlocks(blocksDir, windowCid)).toEqual(windowBefore);
      await assertPhysical(blocksDir, orphanBlocks, "O-window-protected", true);
      expect(
        (await flight.client.content.inspect({ target: target("/stream") }))
          .cid,
      ).toBe(flightFile);
      step("W-protected", {
        windowCid,
        windowBefore,
        windowRemovedMs: windowRemoved - boot,
      });
      for (const tick of [20, 30, 40, 50]) {
        await at(tick * minute);
        const renewed = await flight.renew(900_000);
        step("F-renewed", renewed);
      }

      await at((manual ? 51 : 56) * minute);
      const output = await kernel.downloadFile({
        target: { cid: flightFile, path: "/" },
        signal,
      });
      reader = output.stream;
      expect(output.contentLength).toBe(streamChunks * chunkSize);
      const iter = reader.iterator({ destroyOnReturn: true });
      const actual = createHash("sha256");
      let received = 0;
      const consume = async () => {
        const result = await iter.next();
        if (result.done) return false;
        const bytes: unknown = result.value;
        expect(Buffer.isBuffer(bytes)).toBe(true);
        if (!Buffer.isBuffer(bytes))
          throw new Error("Non-buffer L0 stream chunk");
        actual.update(bytes);
        received += bytes.length;
        return true;
      };
      expect(await consume()).toBe(true);
      await release(flight);
      const flightRemoved = performance.now();
      const firstBytes = received;
      const eligible = Math.max(
        flightUpload + 60 * minute,
        flightRemoved + 15 * minute,
        orphanUpload + 60 * minute,
        orphanRemoved + 15 * minute,
        sideRemoved + 15 * minute,
      );
      step("F-in-flight", {
        received,
        fileSize: output.contentLength,
        removedMs: flightRemoved - boot,
        eligibleMs: eligible - boot,
      });
      const pump = async () => {
        const nextRead =
          flightRemoved + (received - firstBytes) / streamBytesPerMs;
        // Pace bytes rather than reads to keep actual socket progress below the idle deadline.
        await sleep(Math.max(0, nextRead - performance.now()), undefined, {
          signal,
        });
        expect(await consume()).toBe(true);
        // The producer has a single 256 KiB queued chunk; keep tens of MiB beyond IPC buffers.
        expect(received + reader!.readableLength).toBeLessThan(
          output.contentLength / 2,
        );
      };
      const from = rounds.length;
      const minute60 = await timer(from, 60, pump);
      expect(minute60.at).toBeLessThan(orphanUpload + 60 * minute);
      await assertPhysical(
        blocksDir,
        orphanBlocks,
        "O-minute-60-protected",
        true,
      );
      expect(await physicalBlocks(blocksDir, windowCid)).toEqual([]);
      step("W-reclaimed", { windowCid, versions: [] });
      if (manual) {
        while (performance.now() <= eligible + 5_000) await pump();
        expect(performance.now()).toBeLessThan(boot + 74 * minute);
        await assertPhysical(
          blocksDir,
          orphanBlocks,
          "O-expired-before-manual",
          true,
        );
        const report = await sweep();
        expect(BigInt(report.sweptBlocks)).toBeGreaterThan(0n);
        expect(BigInt(report.reclaimedBytes)).toBeGreaterThan(0n);
      } else {
        while (performance.now() <= eligible + 5_000) await pump();
        await assertPhysical(
          blocksDir,
          orphanBlocks,
          "O-expired-before-auto",
          true,
        );
        const round = await timer(from + 1, 75, pump);
        expect(round.at).toBeGreaterThan(eligible);
      }
      step("target-round-stream-progress", {
        received,
        buffered: reader.readableLength,
        tailCid: tail[0]?.[0],
      });
      await assertPhysical(
        blocksDir,
        new Map(tail),
        "F-tail-during-target-round",
        true,
      );
      await assertPhysical(
        blocksDir,
        orphanBlocks,
        "O-after-target-round",
        false,
      );
      await expect(
        kernel.downloadCar({ target: { cid: orphanHead, path: "/" }, signal }),
      ).rejects.toMatchObject({ httpStatus: 404, code: "content.notFound" });
      step("O-missing-read", {
        orphanHead,
        status: 404,
        code: "content.notFound",
      });

      while (await consume()) {
        /* drain under the real stream's backpressure */
      }
      expect(received).toBe(output.contentLength);
      expect(actual.digest("hex")).toBe(fileDigest);
      step("F-complete", { received, fileDigest });
      if (manual) await sweep();
      else await timer(rounds.length, 90);
      await assertPhysical(
        blocksDir,
        flightBlocks,
        "F-after-drain-and-next-round",
        false,
      );

      expect((await home.snapshot()).headCid).toBe(homeHead);
      expect((await home.inspect("/same")).cid).toBe(sharedCid);
      expect((await home.inspect("/home")).cid).toBe(homeFile);
      const sharedRead = await wb.downloadFile({
        target: { root: sharedCid, path: "/shared" },
      });
      expect(sharedRead.nodeCid).toBe(sharedFile);
      expect(await buffer(sharedRead.stream)).toEqual(sharedBytes);
      expect((await wb.content.snapshot()).headCid).toBe(mainHead);
      expect(
        (await wb.content.inspect({ target: target("/control") })).cid,
      ).toBe(mainDir);
      const mainRead = await wb.downloadFile({
        target: target("/control/leaf"),
      });
      expect(mainRead.nodeCid).toBe(mainFile);
      expect(await buffer(mainRead.stream)).toEqual(mainBytes);
      expect((await priv.content.snapshot()).headCid).toBe(privateHead);
      const privateRead = await priv.downloadFile({
        target: target("/private-leaf"),
      });
      expect(privateRead.nodeCid).toBe(privFile);
      expect(await buffer(privateRead.stream)).toEqual(privateBytes);
      await assertPhysical(blocksDir, sharedBlocks, "S-survives", true);
      if (!manual)
        expect(
          rounds.every(({ line }) => !line.includes("sources=manual")),
        ).toBe(true);
      expect(manualCalls).toBe(manual ? 3 : 0);
      step("controls-intact", {
        sharedCid,
        homeHead,
        mainHead,
        privateHead,
        manualCalls,
      });
    } finally {
      reader?.destroy();
      homeClient.close();
      await Promise.all(leases.map((root) => root.release()));
    }
  });
}

for (const mode of ["auto", "manual"] as const) {
  it(
    `H6 real GC ${mode}`,
    { tags: ["release-e2e"], timeout: 110 * minute },
    async () => exercise(mode),
  );
}
