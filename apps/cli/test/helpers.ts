import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { IpfsStore } from "@ipab/ipfs-store";
import {
  encodeSchema,
  canonicalJson,
  type JsonSchema,
  type BundleManifest,
  type BundleType,
} from "@ipab/bundle";
import {
  blockLength,
  createWriter,
  headerLength,
} from "@ipld/car/buffer-writer";
import { importer } from "ipfs-unixfs-importer";
import type { CID } from "multiformats/cid";
import { appSchema, appSchemaCid } from "../src/space.js";
import type { RunRecord, State } from "../src/state.js";
import { runCli, type IO } from "../src/cli.js";
import {
  execute,
  type ExecutionOptions,
  type Invocation,
} from "../src/runtime.js";

export async function fixture(signal?: AbortSignal): Promise<{
  root: string;
  stateDir: string;
  store: IpfsStore;
  subprocess: (
    args: string[],
    config: string,
    input?: Uint8Array,
  ) => ReturnType<typeof subprocess>;
  execute: (
    state: State,
    invocation: Invocation,
    options: ExecutionOptions,
  ) => ReturnType<typeof execute>;
  stop: () => Promise<void>;
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(join(await realpath(tmpdir()), "ipab-test-"));
  const store = new IpfsStore({
    backend: "local",
    dataDir: join(root, "blocks"),
  });
  const controller = new AbortController();
  const lifetime = signal
    ? AbortSignal.any([signal, controller.signal])
    : controller.signal;
  const pending = new Set<Promise<unknown>>();
  function track<T>(operation: Promise<T>): Promise<T> {
    pending.add(operation);
    void operation.then(
      () => pending.delete(operation),
      () => pending.delete(operation),
    );
    return operation;
  }
  const stop = async () => {
    controller.abort();
    await Promise.allSettled(pending);
  };
  return {
    root,
    store,
    stateDir: join(root, "state"),
    subprocess(args, config, input) {
      return track(subprocess(args, config, input, lifetime));
    },
    async execute(state, invocation, options) {
      lifetime.throwIfAborted();
      return track(
        execute(state, store, invocation, {
          ...options,
          signal: options.signal
            ? AbortSignal.any([lifetime, options.signal])
            : lifetime,
        }),
      );
    },
    stop,
    async cleanup() {
      await stop();
      await store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

export async function importFiles(
  store: IpfsStore,
  files: Record<string, string | Uint8Array>,
): Promise<string> {
  const session = `fixture:${randomUUID()}`;
  const blocks: { cid: CID; bytes: Uint8Array }[] = [];
  let root: CID | undefined;
  for await (const item of importer(
    Object.entries(files).map(([path, content]) => ({
      path,
      content:
        typeof content === "string"
          ? new TextEncoder().encode(content)
          : content,
    })),
    {
      put(cid, block) {
        if (!(block instanceof Uint8Array))
          throw new Error("Unexpected fixture block input.");
        blocks.push({ cid, bytes: block });
        return Promise.resolve(cid);
      },
    },
    { cidVersion: 1, rawLeaves: true, wrapWithDirectory: true },
  ))
    root = item.cid;
  if (!root) throw new Error("No fixture root.");
  await store.importBlocks(session, blocks, root, "fixtures");
  await store.confirmRetained("fixtures", [root.toString()]);
  return root.toString();
}

export async function content(
  store: IpfsStore,
  value: unknown = { hello: "world" },
  schema: JsonSchema = { type: "object" },
): Promise<{ root: string; schema: string; definition: BundleType }> {
  const manifest: BundleManifest = {
    title: "Fixture",
    description: "",
    entry: "data.json",
    type: ".bundle-type.yaml",
  };
  const definition: BundleType = { schema, contentType: "application/json" };
  const encoded = await encodeSchema(definition);
  const schemaCid = encoded.cid.toString();
  const root = await importFiles(store, {
    ".bundle.yaml": canonicalJson(manifest),
    ".bundle-type.yaml": canonicalJson(definition),
    "data.json": JSON.stringify(value),
  });
  return { root, schema: schemaCid, definition };
}

export function schemaCar(
  roots: CID[],
  blocks: { cid: CID; bytes: Uint8Array }[],
): Uint8Array {
  const size =
    headerLength({ roots }) +
    blocks.reduce((size, block) => size + blockLength(block), 0);
  const writer = createWriter(new ArrayBuffer(size), { roots });
  for (const block of blocks) writer.write(block);
  return writer.close();
}

export async function app(
  store: IpfsStore,
  source: string,
  supportedSchemas?: Uint8Array,
  entry = "app.json",
  sessionSingleton?: boolean,
): Promise<string> {
  return importFiles(store, {
    ".bundle.yaml": canonicalJson({
      title: "Fixture App",
      entry,
      type: ".bundle-type.yaml",
    }),
    ".bundle-type.yaml": canonicalJson(appSchema),
    [entry]: JSON.stringify({
      name: "Fixture App",
      version: "0.0.0",
      description: "",
      entry: "resources/app.cjs",
      ...(supportedSchemas
        ? { supportedSchemas: "resources/supported-schemas.car" }
        : {}),
    }),
    "resources/app.cjs": source,
    ...(supportedSchemas
      ? { "resources/supported-schemas.car": supportedSchemas }
      : {}),
    ...(sessionSingleton !== undefined
      ? {
          "resources/ipab-session.v1.json": `{"version":1,"singleton":${sessionSingleton}}\n`,
        }
      : {}),
  });
}

export async function consoleFixtureApp(
  store: IpfsStore,
  sessionSingleton = true,
): Promise<string> {
  const source = `
    async function main() {
      globalThis.ipab.onShutdownRequest(() => ({
        accepted: true,
        finalize: () => {
          setTimeout(() => process.exit(0), 10);
        },
      }));
      const ch = await globalThis.ipab.openChannel("ipab.mcp");
      ch.onMessage(async (msg) => {
        if (!msg || typeof msg !== "object" || msg.id === undefined) return;
        try {
          if (msg.method === "initialize") {
            await ch.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {}, resources: {} },
                serverInfo: { name: "fixture-system-console", version: "1.0.0" },
              },
            });
          } else if (msg.method === "tools/list") {
            await ch.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [
                  {
                    name: "console_overview",
                    description: "Read system console overview",
                    inputSchema: { type: "object", properties: {} },
                    _meta: { ui: { resourceUri: "ui://ipab/system-console" } },
                  },
                  {
                    name: "console_storage",
                    description: "Read system console storage summary",
                    inputSchema: { type: "object", properties: {} },
                  },
                ],
              },
            });
          } else if (msg.method === "resources/list") {
            await ch.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                resources: [
                  {
                    uri: "ui://ipab/system-console",
                    name: "IPAB System Console",
                    mimeType: "text/html;profile=mcp-app",
                  },
                ],
              },
            });
          } else if (msg.method === "resources/read") {
            await ch.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                contents: [
                  {
                    uri: "ui://ipab/system-console",
                    mimeType: "text/html;profile=mcp-app",
                    text: "<!doctype html><html><head><title>IPAB System Console</title></head><body><h1>IPAB System Console</h1><p>console_overview</p></body></html>",
                  },
                ],
              },
            });
          } else if (msg.method === "tools/call") {
            const name = msg.params && msg.params.name;
            if (name === "console_overview") {
              const data = await globalThis.ipab.systemConsole.query({ kind: "overview" });
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  content: [{ type: "text", text: JSON.stringify(data) }],
                  structuredContent: data,
                },
              });
            } else if (name === "console_storage") {
              const data = await globalThis.ipab.systemConsole.query({ kind: "storage" });
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  content: [{ type: "text", text: JSON.stringify(data) }],
                  structuredContent: data,
                },
              });
            } else {
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  isError: true,
                  content: [{ type: "text", text: "Unknown tool: " + String(name) }],
                },
              });
            }
          } else {
            await ch.send({ jsonrpc: "2.0", id: msg.id, result: {} });
          }
        } catch (err) {
          await ch.send({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              isError: true,
              content: [{ type: "text", text: String(err && err.message || err) }],
            },
          });
        }
      });
      setInterval(() => {}, 1000);
    }
    main().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  `;
  return app(store, source, undefined, undefined, sessionSingleton);
}

export function record(
  id: string,
  cid: string,
  overrides: Partial<RunRecord> = {},
): RunRecord {
  return {
    id,
    appCid: cid,
    origin: "exec",
    argv: [],
    startedAt: "2026-11-23T00:00:00Z",
    endedAt: "2026-11-23T00:00:01Z",
    status: "succeeded",
    outputCid: null,
    appExitCode: 0,
    error: null,
    retention: { owned: false, state: "none" },
    ...overrides,
  };
}

export function seedDisplayPin(state: State, name: string, cid: string): void {
  const pin = {
    name,
    cid,
    owner: `display-fixture:${name}`,
    status: "ready",
    metadata: {
      kind: "bundle",
      title: "Fixture App",
      schemaCid: appSchemaCid.toString(),
    },
  };
  state.db
    .prepare("INSERT INTO legacy_named_pins VALUES (?,?,?)")
    .run(name, pin.owner, JSON.stringify(pin));
}

export async function cli(
  directory: string,
  args: string[],
  options: {
    env?: NodeJS.ProcessEnv;
    tty?: boolean;
    stdoutIsTty?: boolean;
    columns?: number;
    confirm?: IO["confirm"];
    readSecret?: IO["readSecret"];
    requestInput?: IO["requestInput"];
    diagnostic?: (text: string) => void;
  } = {},
): Promise<{ code: number; out: string; outBytes: Buffer; err: string }> {
  const out: string[] = [],
    rawChunks: Uint8Array[] = [],
    err: string[] = [];
  const inheritedTaskConfig =
    process.env.TASK_CONTENT_CONFIG !== undefined
      ? { TASK_CONTENT_CONFIG: process.env.TASK_CONTENT_CONFIG }
      : {};
  const env: NodeJS.ProcessEnv = options.env
    ? Object.hasOwn(options.env, "TASK_CONTENT_CONFIG")
      ? options.env
      : { ...inheritedTaskConfig, ...options.env }
    : inheritedTaskConfig;
  const code = await runCli(
    ["--state-dir", directory, ...args],
    {
      out(text) {
        out.push(text);
      },
      outBytes(chunk) {
        rawChunks.push(Uint8Array.from(chunk));
      },
      err(text) {
        err.push(text);
        options.diagnostic?.(text);
      },
      tty: options.tty ?? false,
      ...(options.stdoutIsTty !== undefined
        ? { stdoutIsTty: options.stdoutIsTty }
        : {}),
      columns() {
        return options.columns;
      },
      confirm: options.confirm ?? (() => Promise.resolve(false)),
      ...(options.readSecret ? { readSecret: options.readSecret } : {}),
      ...(options.requestInput ? { requestInput: options.requestInput } : {}),
    },
    env,
  );
  return {
    code,
    out: out.join("\n"),
    outBytes: Buffer.concat(rawChunks),
    err: err.join("\n"),
  };
}

async function subprocess(
  args: string[],
  config: string,
  input: Uint8Array = new Uint8Array(),
  signal: AbortSignal,
): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
  signal.throwIfAborted();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TASK_CONTENT_CONFIG: config,
  };
  for (const key of [
    "IPAB_STATE_DIR",
    "IPAB_STORE_GATEWAY",
    "IPAB_STORE_RPC",
    "IPAB_POINTERS_SERVICE",
    "IPAB_POINTERS_API_KEY",
    "IPAB_HISTORY_ENABLED",
    "IPAB_HISTORY_LIMIT",
    "IPAB_OUTPUT_RETENTION",
  ])
    delete env[key];
  const child = spawn(process.execPath, [resolve("dist", "main.js"), ...args], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    detached: process.platform !== "win32",
  });
  let failure: Error | undefined;
  let stopping: Promise<void> | undefined;
  const abort = () => {
    if (!child.pid || stopping || child.exitCode !== null || child.signalCode)
      return;
    const pid = child.pid;
    stopping = (async () => {
      if (process.platform === "win32") {
        try {
          await promisify(execFile)(
            join(
              process.env.SystemRoot ?? "C:\\Windows",
              "System32",
              "taskkill.exe",
            ),
            ["/PID", String(pid), "/T", "/F"],
          );
        } catch (error) {
          if (child.exitCode === null && child.signalCode === null) throw error;
        }
      } else {
        try {
          process.kill(-pid, "SIGKILL");
        } catch (error) {
          if (!(
            error instanceof Error &&
            "code" in error &&
            error.code === "ESRCH"
          ))
            throw error;
        }
      }
    })();
    void stopping.catch((error: unknown) => {
      failure =
        error instanceof Error
          ? error
          : new Error("Could not stop test CLI subprocess.", { cause: error });
    });
  };
  signal.addEventListener("abort", abort, { once: true });
  const fail = (error: Error) => {
    failure ??= error;
    abort();
  };
  child.once("error", fail);
  for (const stream of [child.stdin, child.stdout, child.stderr])
    stream.once("error", fail);
  const stdout: Buffer[] = [],
    stderr: Buffer[] = [];
  child.stdout.on("data", (bytes: Buffer) => {
    stdout.push(bytes);
  });
  child.stderr.on("data", (bytes: Buffer) => {
    stderr.push(bytes);
  });
  child.stdin.end(input);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("close", (code) => {
      signal.removeEventListener("abort", abort);
      void (async () => {
        await stopping;
        if (failure) throw failure;
        signal.throwIfAborted();
        resolve(code);
      })().catch(reject);
    });
  });
  return {
    code,
    stdout: Buffer.concat(stdout),
    stderr: Buffer.concat(stderr).toString(),
  };
}
