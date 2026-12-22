import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { test, vi, type TestContext } from "vitest";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import {
  createIpfsGatewayClient,
  GatewayReadError,
  withGatewayHints,
} from "../src/index.js";
import { resolveGatewayAttemptTimeoutMs } from "../src/gateway.js";

const bytes = Buffer.from("verified content, independent of source");
const cid = CID.createV1(0x55, await sha256.digest(bytes)).toString();
// Lazy loading is covered separately; HTTP deadlines must not include module transforms.
await Promise.all([
  import("@helia/http"),
  import("@helia/block-brokers"),
  import("@helia/routers"),
]);
async function source(
  t: TestContext,
  name: string,
  order: string[],
  blocks?: ReadonlyMap<string, Uint8Array>,
) {
  let mode = "ok";
  const server = createServer((request, response) => {
    order.push(name);
    const target = new URL(request.url!, "http://localhost");
    const key = target.pathname.split("/").at(-1)!;
    assert.equal(request.url, `/ipfs/${blocks ? key : cid}?format=raw`);
    assert.equal(request.headers.accept, "application/vnd.ipld.raw");
    if (mode === "stall") {
      response.writeHead(200, { "content-type": "application/vnd.ipld.raw" });
      response.flushHeaders();
    } else if (mode === "redirect") {
      response
        .writeHead(302, { location: "http://127.0.0.1:1/untrusted" })
        .end();
    } else {
      response
        .writeHead(mode === "missing" ? 404 : 200, {
          "content-type": "application/vnd.ipld.raw",
        })
        .end(
          mode === "bad"
            ? Buffer.from("corrupt")
            : blocks
              ? blocks.get(key)
              : bytes,
        );
    }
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
  return {
    url: `http://127.0.0.1:${address.port}`,
    mode(value: string) {
      mode = value;
    },
  };
}
test(
  "ordered sources retry HTTP, redirect and CID failures without changing content identity",
  { tags: ["release-e2e"] },
  async (t) => {
    const order: string[] = [];
    const first = await source(t, "first", order);
    const second = await source(t, "second", order);
    const third = await source(t, "third", order);
    const client = createIpfsGatewayClient([first.url, second.url, third.url]);
    for (const mode of ["missing", "bad", "redirect", "ok"]) {
      first.mode(mode);
      order.length = 0;
      assert.deepEqual(await client.block.get(cid), bytes);
      assert.deepEqual(order, mode === "ok" ? ["first"] : ["first", "second"]);
    }
    first.mode("bad");
    second.mode("missing");
    third.mode("bad");
    await assert.rejects(client.block.get(cid), (error: unknown) => {
      assert.ok(error instanceof GatewayReadError);
      assert.equal(error.budgetExhausted, false);
      assert.deepEqual(
        error.attempts.map(({ source }) => source),
        [`${first.url}/`, `${second.url}/`, `${third.url}/`],
      );
      assert.ok(
        error.attempts.every(
          ({ outcome }) => outcome === "read_or_verification_failed",
        ),
      );
      assert.match(error.message, /read_or_verification_failed/);
      assert.doesNotMatch(error.message, /corrupt/);
      return true;
    });
  },
);
test(
  "owned Gateway close seals reads and awaits aborted per-read resources",
  { tags: ["release-e2e"] },
  async (t) => {
    const order: string[] = [];
    const gateway = await source(t, "owned", order);
    gateway.mode("stall");
    const client = createIpfsGatewayClient(gateway.url, { timeoutMs: 2000 });
    const read = client.block.get(cid);
    const rejected = assert.rejects(read, /Gateway client is closing/);
    const end = Date.now() + 2000;
    while (!order.length) {
      assert.ok(Date.now() < end);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(client.close(), client.close());
    await client.close();
    await rejected;
    await assert.rejects(client.block.get(cid), /Gateway client is closing/);
  },
);
test(
  "per-attempt timeout leaves a backup opportunity; total budget and cancellation stop failover",
  { tags: ["release-e2e"] },
  async (t) => {
    const order: string[] = [];
    const first = await source(t, "first", order);
    const second = await source(t, "second", order);
    const third = await source(t, "third", order);
    first.mode("stall");
    assert.deepEqual(
      await createIpfsGatewayClient([first.url, second.url], {
        timeoutMs: 2000,
        attemptTimeoutMs: 200,
      }).block.get(cid),
      bytes,
    );
    assert.deepEqual(order, ["first", "second"]);
    second.mode("stall");
    order.length = 0;
    const started = performance.now();
    await assert.rejects(
      createIpfsGatewayClient([first.url, second.url, third.url], {
        timeoutMs: 400,
        attemptTimeoutMs: 250,
      }).block.get(cid),
      (error: unknown) => {
        assert.ok(error instanceof GatewayReadError);
        assert.equal(error.budgetExhausted, true);
        assert.ok(error.attempts.every(({ outcome }) => outcome === "timeout"));
        return true;
      },
    );
    assert.ok(performance.now() - started < 2000);
    assert.equal(order.includes("third"), false);
    order.length = 0;
    const controller = new AbortController();
    const canceled = createIpfsGatewayClient([first.url, third.url]).block.get(
      cid,
      {
        signal: controller.signal,
      },
    );
    const deadline = Date.now() + 2000;
    while (!order.length && Date.now() < deadline)
      await new Promise((done) => setTimeout(done, 5));
    assert.deepEqual(order, ["first"]);
    controller.abort(new Error("host canceled"));
    await assert.rejects(canceled, /host canceled/);
    assert.deepEqual(order, ["first"]);
    await assert.rejects(
      createIpfsGatewayClient(third.url).block.get(cid, {
        signal: controller.signal,
      }),
      /host canceled/,
    );
    assert.deepEqual(order, ["first"]);
  },
);
test(
  "garbage collection cannot discard the per-attempt failover deadline",
  { tags: ["release-e2e"] },
  () => {
    const result = spawnSync(
      process.execPath,
      [
        "--expose-gc",
        "--input-type=module",
        "--eval",
        `
        import assert from "node:assert/strict";
        import { createServer } from "node:http";
        import { createIpfsGatewayClient } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
        const bytes = Buffer.from(${JSON.stringify(bytes.toString())});
        const order = [];
        const server = createServer((request, response) => {
          order.push(request.url.split("/")[1]);
          response.writeHead(200, { "content-type": "application/vnd.ipld.raw" });
          if (request.url.startsWith("/backup/")) response.end(bytes);
        });
        await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
        const base = "http://127.0.0.1:" + server.address().port;
        const client = createIpfsGatewayClient([base + "/first", base + "/backup"], {
          allowPath: true, timeoutMs: 2000, attemptTimeoutMs: 200,
        });
        const gcTimer = setInterval(() => global.gc(), 10);
        try {
          assert.deepEqual(await client.block.get(${JSON.stringify(cid)}), bytes);
          assert.deepEqual(order, ["first", "backup"]);
        } finally {
          clearInterval(gcTimer);
          server.closeAllConnections();
          await new Promise(resolve => server.close(resolve));
          await client.close();
        }
      `,
      ],
      { encoding: "utf8", timeout: 10_000, windowsHide: true },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  },
);
test(
  "only explicit hint policy permits network access, after trusted sources and within their budget",
  { tags: ["release-e2e"] },
  async (t) => {
    const order: string[] = [];
    const first = await source(t, "first", order);
    const hint = await source(t, "hint", order);
    first.mode("missing");
    const primary = createIpfsGatewayClient(first.url);
    await assert.rejects(withGatewayHints(primary, [hint.url]).block.get(cid));
    assert.deepEqual(order, ["first"]);
    order.length = 0;
    const policy: string[] = [];
    assert.deepEqual(
      await withGatewayHints(primary, [hint.url], (target) => {
        policy.push(target.href);
        return target.origin === hint.url;
      }).block.get(cid),
      bytes,
    );
    assert.deepEqual(order, ["first", "hint"]);
    assert.deepEqual(policy, [`${hint.url}/ipfs/${cid}?format=raw`]);
    order.length = 0;
    first.mode("stall");
    const bounded = createIpfsGatewayClient(first.url, {
      timeoutMs: 150,
      attemptTimeoutMs: 1000,
    });
    await assert.rejects(
      withGatewayHints(bounded, [hint.url], () => true).block.get(cid),
    );
    assert.equal(
      order.includes("hint"),
      false,
      "Hints do not start a second timeout budget.",
    );
  },
);
test(
  "single-source calls remain valid and invalid/duplicate lists fail before network access",
  { tags: ["unit"] },
  () => {
    assert.ok(createIpfsGatewayClient("https://example.test"));
    for (const urls of [
      [],
      Array(17).fill("https://example.test"),
      ["https://example.test", "https://example.test/"],
      ["https://example.test/path"],
      ["https://example.test/?"],
      ["https://example.test/#"],
    ])
      assert.throws(() => createIpfsGatewayClient(urls));
    for (const options of [
      { timeoutMs: 0 },
      { attemptTimeoutMs: -1 },
      { timeoutMs: 2_147_483_648 },
    ])
      assert.throws(() =>
        createIpfsGatewayClient("https://example.test", options),
      );
  },
);

test(
  "attempt timeout allocates remaining total to a sole source and reserves 5s failover slice for multi-source or hinted plans",
  { tags: ["unit"] },
  () => {
    // Sole source with no explicit attemptTimeoutMs receives the full total budget.
    const singleDefault = createIpfsGatewayClient("https://a.example");
    assert.equal(resolveGatewayAttemptTimeoutMs(singleDefault), 30_000);

    const singleCustomTotal = createIpfsGatewayClient("https://a.example", {
      timeoutMs: 12_000,
    });
    assert.equal(resolveGatewayAttemptTimeoutMs(singleCustomTotal), 12_000);

    // Explicit attemptTimeoutMs is always honored and clipped to total.
    const singleExplicit = createIpfsGatewayClient("https://a.example", {
      timeoutMs: 30_000,
      attemptTimeoutMs: 5_000,
    });
    assert.equal(resolveGatewayAttemptTimeoutMs(singleExplicit), 5_000);

    const singleClipped = createIpfsGatewayClient("https://a.example", {
      timeoutMs: 2_000,
      attemptTimeoutMs: 8_000,
    });
    assert.equal(resolveGatewayAttemptTimeoutMs(singleClipped), 2_000);

    // Multi-source plans reserve the 5s default failover slice, clipped to total.
    const multiDefault = createIpfsGatewayClient([
      "https://a.example",
      "https://b.example",
    ]);
    assert.equal(resolveGatewayAttemptTimeoutMs(multiDefault), 5_000);

    const multiShortTotal = createIpfsGatewayClient(
      ["https://a.example", "https://b.example"],
      { timeoutMs: 3_000 },
    );
    assert.equal(resolveGatewayAttemptTimeoutMs(multiShortTotal), 3_000);

    // Adding a distinct hint transitions a default singleton plan to multi-source failover.
    const hinted = withGatewayHints(
      singleDefault,
      ["https://hint.example"],
      () => true,
    );
    assert.equal(resolveGatewayAttemptTimeoutMs(hinted), 5_000);

    // Duplicate hint keeps the plan as a single source.
    const duplicateHinted = withGatewayHints(
      singleDefault,
      ["https://a.example/"],
      () => true,
    );
    assert.equal(resolveGatewayAttemptTimeoutMs(duplicateHinted), 30_000);

    // Explicit attemptTimeoutMs on primary is preserved through withGatewayHints and clipped.
    const explicitHinted = withGatewayHints(
      createIpfsGatewayClient("https://a.example", {
        timeoutMs: 10_000,
        attemptTimeoutMs: 2_500,
      }),
      ["https://hint.example"],
      () => true,
    );
    assert.equal(resolveGatewayAttemptTimeoutMs(explicitHinted), 2_500);
  },
);

test(
  "GatewayReadError formats without cid and withGatewayHints wraps non-gateway primary clients without duplicate hints",
  { tags: ["mock"] },
  async (t) => {
    const genericError = new GatewayReadError(
      [{ source: "https://a.test/", outcome: "timeout" }],
      false,
    );
    assert.equal(genericError.cid, undefined);
    assert.match(genericError.message, /IPFS Gateway acquisition failed: /);

    const hintServer = await source(t, "hint", []);
    let primaryCalls = 0;
    const primary = {
      block: {
        get: () => {
          primaryCalls++;
          return Promise.reject(new Error("primary unavailable"));
        },
      },
    };
    const wrapped = withGatewayHints(
      primary,
      [hintServer.url, `${hintServer.url}/`],
      (url) => url.origin === hintServer.url,
    );
    assert.deepEqual(await wrapped.block.get(cid), bytes);
    assert.equal(primaryCalls, 1);

    // Policy rejection skips hint source without network access.
    const blocked = withGatewayHints(primary, [hintServer.url], () => false);
    await assert.rejects(blocked.block.get(cid), GatewayReadError);
  },
);

test(
  "allowPath gateway rejects bad HTTP status, non-byte chunks, oversized blocks, and surfaces reader cleanup failures on close",
  { tags: ["mock"] },
  async (t) => {
    t.onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const client = createIpfsGatewayClient("https://example.test/prefix", {
      allowPath: true,
      timeoutMs: 2000,
      attemptTimeoutMs: 1000,
    });

    // 1. Non-OK HTTP status and null body.
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce({
        ok: true,
        body: null,
      } as unknown as Response);
    await assert.rejects(client.block.get(cid), GatewayReadError);
    await assert.rejects(client.block.get(cid), GatewayReadError);

    // 2. Non-Uint8Array chunk from stream.
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      body: {
        getReader: () => {
          let readOnce = false;
          return {
            read: () => {
              if (readOnce)
                return Promise.resolve({ done: true, value: undefined });
              readOnce = true;
              return Promise.resolve({ done: false, value: "not-bytes" });
            },
            cancel: () => Promise.resolve(),
            releaseLock: () => {},
          };
        },
      },
    } as unknown as Response);
    await assert.rejects(client.block.get(cid), GatewayReadError);

    // 3. Oversized block (> 2 MiB).
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      body: {
        getReader: () => {
          let readOnce = false;
          return {
            read: () => {
              if (readOnce)
                return Promise.resolve({ done: true, value: undefined });
              readOnce = true;
              return Promise.resolve({
                done: false,
                value: new Uint8Array(2 * 1024 * 1024 + 1),
              });
            },
            cancel: () => Promise.resolve(),
            releaseLock: () => {},
          };
        },
      },
    } as unknown as Response);
    await assert.rejects(client.block.get(cid), GatewayReadError);

    // 4. Reader cancel failure records GatewayCleanupError and rejects close().
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      body: {
        getReader: () => ({
          read: () => Promise.resolve({ done: true, value: undefined }),
          cancel: () => Promise.reject(new Error("cancel failed")),
          releaseLock: () => {},
        }),
      },
    } as unknown as Response);
    await assert.rejects(client.block.get(cid), GatewayReadError);
    await assert.rejects(client.close(), (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors.length, 1);
      return true;
    });
  },
);
