import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { CarWriter } from "@ipld/car";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { test } from "vitest";

interface ColdProbeOutput {
  hex: string;
  elapsedMs: number;
  phases: Array<{
    transport: string;
    attemptTimeoutMs: number;
    totalTimeoutMs: number;
    loadMs: number | null;
    nodeReadyMs: number | null;
    firstRequestPrepMs: number | null;
    firstBytesMs: number | null;
    stopMs: number | null;
    totalMs: number;
    requestPrepCount: number;
    outcome: string;
  }>;
}

async function encodeCar(cid: CID, bytes: Uint8Array): Promise<Buffer> {
  const { writer, out } = CarWriter.create([cid]);
  const chunks: Buffer[] = [];
  const collect = (async () => {
    for await (const chunk of out) chunks.push(Buffer.from(chunk));
  })();
  await writer.put({ cid, bytes });
  await writer.close();
  await collect;
  return Buffer.concat(chunks);
}

async function runFreshChild(script: string, timeoutMs = 45_000) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--input-type=module", "--eval", script],
        {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      const timer = setTimeout(() => {
        child.kill();
        reject(
          new Error(
            `Cold gateway child process timed out after ${timeoutMs}ms.`,
          ),
        );
      }, timeoutMs);
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (status) => {
        clearTimeout(timer);
        resolve({ status, stdout, stderr });
      });
    },
  );
}

test(
  "fresh child process without transport preload fetches verified raw and trustless CAR blocks from loopback Gateway",
  { tags: ["release-e2e"] },
  async (t) => {
    const rawPayload = Buffer.from("cold-child-raw-verified-payload");
    const rawCid = CID.createV1(0x55, await sha256.digest(rawPayload));
    const carPayload = Buffer.from("cold-child-car-verified-payload");
    const carCid = CID.createV1(0x55, await sha256.digest(carPayload));
    const carArchive = await encodeCar(carCid, carPayload);

    const requests: Array<{ method: string; url: string; accept: string }> = [];
    let mode: "ok" | "stall" | "redirect" | "corrupt" = "ok";

    const server = createServer((req, res) => {
      const method = req.method ?? "GET";
      const url = req.url ?? "";
      const accept = String(req.headers.accept ?? "");
      requests.push({ method, url, accept });
      if (mode === "stall") {
        res.writeHead(200, { "content-type": "application/vnd.ipld.raw" });
        res.flushHeaders();
        return;
      }
      if (mode === "redirect") {
        res.writeHead(302, { location: "http://127.0.0.1:1/untrusted" }).end();
        return;
      }
      if (mode === "corrupt") {
        res
          .writeHead(200, { "content-type": "application/vnd.ipld.raw" })
          .end(Buffer.from("corrupted-bytes"));
        return;
      }
      const parsed = new URL(url, "http://127.0.0.1");
      const key = parsed.pathname.split("/").at(-1) ?? "";
      const wantsCar =
        parsed.searchParams.get("format") === "car" ||
        accept.includes("application/vnd.ipld.car");
      if (key === rawCid.toString()) {
        res
          .writeHead(200, {
            "content-type": wantsCar
              ? "application/vnd.ipld.car"
              : "application/vnd.ipld.raw",
          })
          .end(rawPayload);
        return;
      }
      if (key === carCid.toString()) {
        if (wantsCar) {
          res
            .writeHead(200, {
              "content-type": "application/vnd.ipld.car; version=1",
            })
            .end(carArchive);
        } else {
          res
            .writeHead(200, { "content-type": "application/vnd.ipld.raw" })
            .end(carPayload);
        }
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    t.onTestFinished(
      () =>
        new Promise<void>((done) => {
          server.closeAllConnections();
          server.close(() => {
            done();
          });
        }),
    );
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const gatewayUrl = `http://127.0.0.1:${address.port}`;
    const distGatewayUrl = new URL("../dist/gateway.js", import.meta.url).href;

    // 1. Fresh child process cold acquisition without any preloaded Helia modules.
    const coldScript = `
      import {
        createIpfsGatewayClient,
        setGatewayPhaseObserverForTesting,
      } from ${JSON.stringify(distGatewayUrl)};
      const phases = [];
      setGatewayPhaseObserverForTesting((entry) => phases.push(entry));
      const client = createIpfsGatewayClient(${JSON.stringify(gatewayUrl)});
      const started = performance.now();
      try {
        const bytes = await client.block.get(${JSON.stringify(rawCid.toString())});
        process.stdout.write(JSON.stringify({
          hex: Buffer.from(bytes).toString("hex"),
          elapsedMs: Math.round(performance.now() - started),
          phases,
        }));
      } finally {
        await client.close();
      }
    `;
    const coldRun = await runFreshChild(coldScript);
    assert.equal(coldRun.status, 0, coldRun.stderr);
    const parsed = JSON.parse(coldRun.stdout) as ColdProbeOutput;
    assert.equal(parsed.hex, rawPayload.toString("hex"));
    assert.ok(requests.length >= 1, "Expected real HTTP acquisition request.");
    assert.equal(parsed.phases.length, 1);
    assert.equal(parsed.phases[0]!.outcome, "ok");
    assert.equal(parsed.phases[0]!.attemptTimeoutMs, 30_000);
    assert.ok(parsed.phases[0]!.requestPrepCount >= 1);

    // 2. Fresh child process verifies trustless CAR response (application/vnd.ipld.car).
    const reqCountBeforeCar = requests.length;
    const carScript = `
      import { createIpfsGatewayClient } from ${JSON.stringify(distGatewayUrl)};
      const client = createIpfsGatewayClient(${JSON.stringify(gatewayUrl)});
      try {
        const bytes = await client.block.get(${JSON.stringify(carCid.toString())});
        process.stdout.write(Buffer.from(bytes).toString("hex"));
      } finally {
        await client.close();
      }
    `;
    const carRun = await runFreshChild(carScript);
    assert.equal(carRun.status, 0, carRun.stderr);
    assert.equal(carRun.stdout, carPayload.toString("hex"));
    assert.ok(requests.length > reqCountBeforeCar);

    // 3. Stalled, redirect, and corrupt responses fail safely in a fresh child process.
    for (const badMode of ["redirect", "corrupt", "stall"] as const) {
      mode = badMode;
      const timeoutMs = badMode === "stall" ? 800 : 15_000;
      const failScript = `
        import assert from "node:assert/strict";
        import { createIpfsGatewayClient, GatewayReadError } from ${JSON.stringify(distGatewayUrl)};
        const client = createIpfsGatewayClient(${JSON.stringify(gatewayUrl)}, { timeoutMs: ${timeoutMs} });
        try {
          await assert.rejects(
            client.block.get(${JSON.stringify(rawCid.toString())}),
            (err) => err instanceof GatewayReadError,
          );
        } finally {
          await client.close();
        }
      `;
      const failRun = await runFreshChild(failScript);
      assert.equal(failRun.status, 0, `${badMode} failed: ${failRun.stderr}`);
    }
  },
);
