import { randomUUID } from "node:crypto";
import {
  lstat,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
  HostApiError,
  HostFailureError,
  PRIVATE_STATE_DIRECTORY as PRIVATE_DIRECTORY,
  PRIVATE_STATE_PAIR_MARKER as PAIR_MARKER,
  PRIVATE_STATE_STORE_MARKER as STORE_MARKER,
  isHostFailureError,
  type ContentAddress,
  type ContentApi,
  type ContentScope,
  type ContentTransfer,
  type HostCallContext,
} from "@ipab/host-client";
import { deriveKernelEndpoint } from "./kernel-host.js";
import { ensureSecureDirectory } from "./l1-endpoint.js";
import { createL1ContentApi } from "./l1-host-api.js";
import { L1KernelWatchdog, type L1WatchdogOptions } from "./l1-watchdog.js";

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

const INITIALIZING = "private-v1 initializing\n";
const ESTABLISHED = "private-v1\n";

async function writeMarker(file: string, value: string): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, value, { flag: "wx", mode: 0o600, flush: true });
  try {
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function assertSharedStateDirectory(
  stateDir: string,
): Promise<void> {
  if (!(await exists(stateDir))) return;
  const resolved = await realpath(stateDir);
  if (
    (await exists(path.join(resolved, STORE_MARKER))) ||
    (path.basename(resolved).toLowerCase() === PRIVATE_DIRECTORY &&
      (await exists(path.join(path.dirname(resolved), PAIR_MARKER))))
  ) {
    throw new HostApiError(
      "PRIVATE_LOCAL_ONLY",
      "A private state directory cannot run as a shared workbench.",
      403,
    );
  }
}

function assertLocal(ctx: HostCallContext): void {
  if (ctx.source !== "local") {
    throw new HostApiError(
      "PRIVATE_LOCAL_ONLY",
      "Private content operations require local IPC.",
      403,
    );
  }
  ctx.signal.throwIfAborted();
}

export class PrivateKernelSlot {
  private readonly shutdown = new AbortController();
  private opening: Promise<L1KernelWatchdog> | undefined;

  constructor(
    private readonly workbenchDir: string,
    private readonly binary: Pick<
      L1WatchdogOptions,
      "env" | "nodeBin" | "binaryPath"
    >,
  ) {}

  readonly content = createL1ContentApi(
    async (ctx) => {
      assertLocal(ctx);
      const watchdog = await (this.opening ??= this.open().catch(
        (cause: unknown) => {
          this.opening = undefined;
          throw new HostApiError(
            "PRIVATE_UNAVAILABLE",
            "Private storage could not be opened safely. Check local state and stop stray private kernel processes before retrying.",
            503,
            undefined,
            { cause },
          );
        },
      ));
      ctx.signal.throwIfAborted();
      const { state } = watchdog.getStatus();
      if (state !== "healthy" && state !== "busy") {
        throw new HostApiError(
          "PRIVATE_UNAVAILABLE",
          "The private kernel is recovering; retry when it is ready.",
          503,
        );
      }
      return watchdog.getClient();
    },
    () => this.shutdown.signal.aborted,
  );

  private async open(): Promise<L1KernelWatchdog> {
    this.shutdown.signal.throwIfAborted();
    const workbenchDir = await realpath(this.workbenchDir);
    const stateDir = path.join(workbenchDir, PRIVATE_DIRECTORY);
    const pair = path.join(workbenchDir, PAIR_MARKER);
    const marker = path.join(stateDir, STORE_MARKER);
    const identity = path.join(stateDir, "ipab-private-device");
    const paired = await exists(pair);
    const directoryExists = await exists(stateDir);
    if (paired !== directoryExists)
      throw new Error("Missing or unrecognized private state directory.");
    if (!paired) {
      await writeFile(pair, INITIALIZING, { flag: "wx", mode: 0o600 });
      await ensureSecureDirectory(stateDir);
      await writeFile(marker, `${workbenchDir}\n`, { flag: "wx", mode: 0o600 });
    }
    if (!(await lstat(pair)).isFile())
      throw new Error("Invalid private state pair marker.");
    let phase = await readFile(pair, "utf8");
    if (phase !== INITIALIZING && phase !== ESTABLISHED)
      throw new Error("Unknown private state initialization phase.");
    const verifyDirectory = async () => {
      if (!(await exists(stateDir)))
        throw new Error("Private state directory is missing.");
      await ensureSecureDirectory(stateDir);
      if (
        !(await lstat(pair)).isFile() ||
        !(await lstat(marker)).isFile() ||
        (await readFile(pair, "utf8")) !== phase ||
        (await readFile(marker, "utf8")) !== `${workbenchDir}\n`
      ) {
        throw new Error("Private state directory marker mismatch.");
      }
      if (
        path.relative(stateDir, await realpath(stateDir)) !== "" ||
        deriveKernelEndpoint(stateDir) === deriveKernelEndpoint(workbenchDir)
      ) {
        throw new Error(
          "Private kernel state directory or endpoint aliases the workbench.",
        );
      }
      await ensureSecureDirectory(path.join(stateDir, "runtime"));
    };
    await verifyDirectory();
    let expectedDeviceId: string | undefined;
    if (phase === ESTABLISHED || (await exists(identity))) {
      if (!(await lstat(identity)).isFile())
        throw new Error("Invalid private kernel identity file.");
      expectedDeviceId = (await readFile(identity, "utf8")).trim();
      if (!expectedDeviceId)
        throw new Error("Missing private kernel identity.");
    }
    const watchdog = new L1KernelWatchdog({
      ...this.binary,
      stateDir,
      supervised: true,
      beforeSpawn: verifyDirectory,
      validateIdentity: (info) => {
        if (
          expectedDeviceId !== undefined &&
          info.deviceId !== expectedDeviceId
        ) {
          throw new Error(
            "Private kernel identity does not match the recorded device.",
          );
        }
      },
      deps: { ensureDir: verifyDirectory },
    });
    try {
      const info = await watchdog.start(this.shutdown.signal);
      this.shutdown.signal.throwIfAborted();
      if (expectedDeviceId === undefined) {
        expectedDeviceId = info.deviceId;
        await writeMarker(identity, `${info.deviceId}\n`);
      }
      if (phase === INITIALIZING) {
        // No request can use this store until its identity and established marker are in place.
        await writeMarker(pair, ESTABLISHED);
        phase = ESTABLISHED;
      }
      return watchdog;
    } catch (error) {
      await watchdog.stop({ detachAttached: true });
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.shutdown.abort();
    const watchdog = await this.opening?.catch(() => undefined);
    await watchdog?.stop();
  }
}

export interface LocalContentApi {
  readonly private: ContentApi;
  scope(address: ContentAddress, ctx: HostCallContext): ContentScope;
  copy(
    input: ContentTransfer,
    ctx: HostCallContext,
  ): ReturnType<ContentApi["commit"]>;
  move(
    input: ContentTransfer,
    ctx: HostCallContext,
  ): ReturnType<ContentApi["commit"]>;
}

function contentHeadConflict(actual: string): HostFailureError {
  return new HostFailureError({
    code: "content.headConflict",
    message: "HEAD does not match expectedHead.",
    httpStatus: 409,
    detail: { kind: "head", actual },
  });
}

async function* boundedCopy(
  bytes: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
) {
  const maximum = 512 * 1024 * 1024;
  let total = 0;
  for await (const chunk of bytes) {
    signal.throwIfAborted();
    total += chunk.byteLength;
    if (total > maximum) {
      throw new HostApiError(
        "PAYLOAD_TOO_LARGE",
        "Cross-space copy exceeds 512 MiB.",
        413,
      );
    }
    yield chunk;
  }
}

export function createLocalContentApi(
  shared: ContentApi,
  privateContent: ContentApi,
): LocalContentApi {
  const transfer = async (
    input: ContentTransfer,
    ctx: HostCallContext,
    move: boolean,
  ) => {
    assertLocal(ctx);
    const { from, to, expect, expectedHead, expose } = input;
    const crosses = from.space !== to.space;
    const publishes = crosses && from.space === "private";
    if (move && crosses) {
      throw new HostApiError(
        "PRIVATE_MOVE_FORBIDDEN",
        "Move cannot cross content spaces; copy explicitly before removing the source.",
        403,
      );
    }
    if (publishes && expose !== true) {
      throw new HostApiError(
        "PRIVATE_COPY_CONFIRM_REQUIRED",
        "Private-to-shared copy requires explicit exposure of the selected content.",
        403,
      );
    }
    if (
      to.path === "/" ||
      (publishes && from.path === "/") ||
      (move &&
        (from.root !== null ||
          from.path === "/" ||
          from.path === to.path ||
          from.path.startsWith(`${to.path}/`) ||
          to.path.startsWith(`${from.path}/`)))
    ) {
      throw new HostApiError(
        "INVALID_INPUT",
        "Unsafe transfer: root, historical move, or overlapping move paths.",
        400,
      );
    }
    const source = from.space === "private" ? privateContent : shared;
    const destination = to.space === "private" ? privateContent : shared;
    const root = from.root ?? (await source.snapshot(ctx)).headCid;
    const { cid } = await source.inspect(
      { target: { root, path: from.path } },
      ctx,
    );
    const bind = { kind: "bind", path: to.path, cid, expect } as const;
    if (move) {
      if (expectedHead !== null && expectedHead !== root) {
        throw contentHeadConflict(root);
      }
      return destination.commit(
        {
          expectedHead: root,
          changes: [
            { kind: "remove", path: from.path, expect: { kind: "equal", cid } },
            bind,
          ],
        },
        ctx,
      );
    }
    if (!crosses)
      return destination.commit({ expectedHead, changes: [bind] }, ctx);

    const current = (await destination.snapshot(ctx)).headCid;
    if (expectedHead !== null && expectedHead !== current) {
      throw contentHeadConflict(current);
    }
    if (expect.kind !== "any") {
      let existing: string | null;
      try {
        existing = (
          await destination.inspect(
            { target: { root: current, path: to.path } },
            ctx,
          )
        ).cid;
      } catch (error) {
        if (!isHostFailureError(error) || error.code !== "content.notFound")
          throw error;
        existing = null;
      }
      if (existing !== (expect.kind === "equal" ? expect.cid : null)) {
        throw new HostFailureError({
          code: "content.pathConflict",
          message: "Target path condition failed.",
          httpStatus: 409,
          detail: { kind: "path", index: 0, actual: existing },
        });
      }
    }
    const car = await source.getCar({ root: cid, path: "/" }, ctx);
    try {
      if (car.nodeCid !== cid || car.rootCid !== cid) {
        throw new HostApiError(
          "BAD_GATEWAY",
          "Source returned a CAR for the wrong content node.",
          502,
        );
      }
      try {
        const receipt = await destination.putCar(
          boundedCopy(car.bytes, ctx.signal),
          ctx,
        );
        const probe = await destination.probe({ cids: [cid] }, ctx);
        if (receipt.cid !== cid || probe.states[0] !== "complete") {
          throw new HostApiError(
            "BAD_GATEWAY",
            "Destination did not receive the complete content node.",
            502,
          );
        }
        return await destination.commit({ expectedHead, changes: [bind] }, ctx);
      } catch (error) {
        if (!publishes) throw error;
        const warning =
          "The copy may already be reachable by CID; check the destination before retrying.";
        if (isHostFailureError(error)) {
          throw new HostFailureError({
            code: error.code,
            message: `${error.message} ${warning}`,
            httpStatus: error.httpStatus,
            detail: error.detail,
          });
        }
        throw new HostApiError(
          error instanceof HostApiError ? error.code : "PRIVATE_COPY_FAILED",
          `${error instanceof HostApiError ? error.message : "Copy did not complete."} ${warning}`,
          error instanceof HostApiError ? error.statusCode : 502,
        );
      }
    } finally {
      car.cancel();
    }
  };
  return {
    private: privateContent,
    scope: (address, ctx) => {
      assertLocal(ctx);
      return {
        ...address,
        boundary: "/",
        origin: address.path === "/" ? "direct" : "inherited",
      };
    },
    copy: (input, ctx) => transfer(input, ctx, false),
    move: (input, ctx) => transfer(input, ctx, true),
  };
}
