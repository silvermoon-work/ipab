import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { type KernelClient, type RootSnapshot } from "@ipab/kernel-client";
import {
  assertAllowedContentFields,
  assertContentPath,
  HostApiError,
  HostFailureError,
  PRIVATE_ROOT_RECEIPT,
  PRIVATE_STATE_DIRECTORY,
  PRIVATE_STATE_PAIR_MARKER,
  PRIVATE_STATE_STORE_MARKER,
  type ContentAddress,
  type ContentApi,
  type ContentScope,
  type ContentTransfer,
  type HostCallContext,
} from "@ipab/host-client";
import { inspectKernel, MAIN_ROOT_ID } from "./kernel-abi.js";
import { assertContentCid, createBoundContentApi } from "./l1-host-api.js";
import { parseCursor } from "./l1-reconciler.js";
import type { ManagedHomeStore } from "./managed-home-store.js";

async function statIfPresent(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function assertSharedStateDirectory(
  stateDir: string,
): Promise<void> {
  if (!(await statIfPresent(stateDir))) return;
  const resolved = await realpath(stateDir);
  if (
    (await statIfPresent(path.join(resolved, PRIVATE_STATE_STORE_MARKER))) ||
    (path.basename(resolved).toLowerCase() === PRIVATE_STATE_DIRECTORY &&
      (await statIfPresent(
        path.join(path.dirname(resolved), PRIVATE_STATE_PAIR_MARKER),
      )))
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

const owner = "local";
const homeId = "default";
const unavailable = () =>
  new HostApiError(
    "PRIVATE_UNAVAILABLE",
    "Private root ownership cannot be verified. Check local state before retrying.",
    503,
  );

interface PrivateIdentity {
  readonly version: 1;
  readonly deviceId: string;
  readonly rootId: string;
  readonly initId: string;
}

export interface SharedKernelGeneration {
  readonly client: KernelClient;
  readonly signal: AbortSignal;
  readonly pid: number;
  readonly boot: string;
  readonly deviceId: string;
}

function sameIdentity(a: PrivateIdentity, b: PrivateIdentity): boolean {
  return (
    a.deviceId === b.deviceId && a.rootId === b.rootId && a.initId === b.initId
  );
}

export class LocalPrivateRoot {
  private readonly shutdown = new AbortController();
  private readonly receiptPath: string;
  private loadingReceipt: Promise<PrivateIdentity> | undefined;
  private hasOwnershipHistory = false;
  private observedIdentity: PrivateIdentity | undefined;

  constructor(
    private readonly stateDir: string,
    private readonly homes: ManagedHomeStore,
    private readonly generation: () => SharedKernelGeneration,
    isStopping: () => boolean,
    getKernelSignal: () => AbortSignal,
  ) {
    this.receiptPath = path.join(stateDir, PRIVATE_ROOT_RECEIPT);
    this.content = createBoundContentApi(
      (ctx) => this.resolve(ctx),
      isStopping,
      undefined,
      () => AbortSignal.any([getKernelSignal(), this.shutdown.signal]),
      assertLocal,
    );
  }

  readonly content: ContentApi;

  private async readReceipt(): Promise<PrivateIdentity | undefined> {
    const stat = await statIfPresent(this.receiptPath);
    if (!stat) return undefined;
    this.hasOwnershipHistory = true;
    if (
      !stat.isFile() ||
      stat.size > 4096 ||
      (process.getuid &&
        (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
    ) {
      throw unavailable();
    }
    const file = await open(
      this.receiptPath,
      constants.O_RDONLY |
        (process.platform === "win32" ? 0 : constants.O_NOFOLLOW),
    );
    try {
      const actual = await file.stat();
      if (
        actual.dev !== stat.dev ||
        actual.ino !== stat.ino ||
        actual.size !== stat.size
      )
        throw unavailable();
      const raw: unknown = JSON.parse(await file.readFile("utf8"));
      if (
        typeof raw !== "object" ||
        raw === null ||
        !("version" in raw) ||
        raw.version !== 1 ||
        !("initId" in raw) ||
        typeof raw.initId !== "string" ||
        !raw.initId ||
        !("deviceId" in raw) ||
        typeof raw.deviceId !== "string" ||
        !raw.deviceId ||
        !("rootId" in raw) ||
        typeof raw.rootId !== "string" ||
        !raw.rootId ||
        raw.rootId === MAIN_ROOT_ID
      )
        throw unavailable();
      return {
        version: 1,
        initId: raw.initId,
        deviceId: raw.deviceId,
        rootId: raw.rootId,
      };
    } finally {
      await file.close();
    }
  }

  private async checkGeneration(
    generation: SharedKernelGeneration,
    signal: AbortSignal,
  ) {
    const info = await inspectKernel(generation.client, { signal });
    signal.throwIfAborted();
    if (
      info.deviceId !== generation.deviceId ||
      parseCursor(info.cursor).boot !== generation.boot
    )
      throw unavailable();
  }

  private async inspectRoot(
    identity: PrivateIdentity,
    generation: SharedKernelGeneration,
    signal: AbortSignal,
  ): Promise<RootSnapshot> {
    if (identity.deviceId !== generation.deviceId) throw unavailable();
    await this.checkGeneration(generation, signal);
    const root = await generation.client.root.inspect(
      { rootId: identity.rootId },
      { signal },
    );
    signal.throwIfAborted();
    if (
      root.rootId !== identity.rootId ||
      root.expiresAt !== null ||
      parseCursor(root.cursor).boot !== generation.boot
    )
      throw unavailable();
    return root;
  }

  private async initialize(generation: SharedKernelGeneration): Promise<void> {
    const signal = AbortSignal.any([generation.signal, this.shutdown.signal]);
    if (
      this.hasOwnershipHistory ||
      (await statIfPresent(
        path.join(this.stateDir, PRIVATE_STATE_DIRECTORY),
      )) ||
      (await statIfPresent(path.join(this.stateDir, PRIVATE_STATE_PAIR_MARKER)))
    ) {
      throw new HostApiError(
        "PRIVATE_UNAVAILABLE",
        "Private storage has existing state without a verified mapping. Check local state; legacy storage requires offline migration.",
        503,
      );
    }
    await this.checkGeneration(generation, signal);
    const initId = randomUUID();
    this.hasOwnershipHistory = true;
    this.homes.begin(owner, homeId, generation.deviceId, initId);
    const root = await generation.client.root.create(
      { initialCid: null, ttlMs: null },
      { signal },
    );
    signal.throwIfAborted();
    if (
      !root.rootId ||
      root.rootId === MAIN_ROOT_ID ||
      root.expiresAt !== null ||
      parseCursor(root.cursor).boot !== generation.boot
    )
      throw unavailable();
    const identity: PrivateIdentity = {
      version: 1,
      initId,
      rootId: root.rootId,
      deviceId: generation.deviceId,
    };
    this.observedIdentity = identity;
    await writeFile(this.receiptPath, JSON.stringify(identity), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    signal.throwIfAborted();
    if (!this.homes.complete({ ...identity, owner, homeId }, initId))
      throw unavailable();
  }

  private async loadReceipt(generation: SharedKernelGeneration) {
    if (this.homes.get(owner, homeId)) this.hasOwnershipHistory = true;
    const receipt = await this.readReceipt();
    if (receipt) return receipt;
    if (this.hasOwnershipHistory) throw unavailable();
    await this.initialize(generation);
    const initialized = await this.readReceipt();
    if (!initialized) throw unavailable();
    return initialized;
  }

  private async waitForReceipt(
    generation: SharedKernelGeneration,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const existing = (this.loadingReceipt ??= this.loadReceipt(
      generation,
    ).finally(() => {
      this.loadingReceipt = undefined;
    }));
    let cancel = () => {};
    const cancelled = new Promise<never>((_, reject) => {
      cancel = () => {
        const reason: unknown = signal.reason;
        reject(
          reason instanceof Error
            ? reason
            : new DOMException("Request aborted.", "AbortError"),
        );
      };
      signal.addEventListener("abort", cancel, { once: true });
    });
    try {
      return await Promise.race([existing, cancelled]);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  private async resolve(ctx: HostCallContext) {
    assertLocal(ctx);
    const generation = this.generation();
    const signal = AbortSignal.any([
      ctx.signal,
      generation.signal,
      this.shutdown.signal,
    ]);
    try {
      const identity = await this.waitForReceipt(generation, signal);
      signal.throwIfAborted();
      const verify = () => {
        signal.throwIfAborted();
        const row = this.homes.get(owner, homeId);
        if (
          !row ||
          row.deviceId !== identity.deviceId ||
          row.rootId !== identity.rootId ||
          row.initId !== identity.initId ||
          (this.observedIdentity &&
            !sameIdentity(this.observedIdentity, identity))
        )
          throw unavailable();
      };
      verify();
      this.observedIdentity = identity;
      const snapshot = await this.inspectRoot(identity, generation, signal);
      return {
        client: generation.client,
        rootId: identity.rootId,
        readSnapshot: () => Promise.resolve(snapshot),
        verify,
      };
    } catch (cause) {
      signal.throwIfAborted();
      if (cause instanceof HostApiError && cause.code === "PRIVATE_UNAVAILABLE")
        throw cause;
      throw new HostApiError(
        "PRIVATE_UNAVAILABLE",
        "Private root ownership cannot be verified. Check local state before retrying.",
        503,
        undefined,
        { cause },
      );
    }
  }

  async stop(): Promise<void> {
    this.shutdown.abort(
      new HostApiError("HOST_STOPPING", "L1 host is shutting down.", 503),
    );
    await this.loadingReceipt?.catch(() => undefined);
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

function assertAddress(address: unknown): asserts address is ContentAddress {
  if (
    typeof address !== "object" ||
    address === null ||
    !("space" in address) ||
    !("path" in address) ||
    (address.space !== "shared" && address.space !== "private") ||
    typeof address.path !== "string"
  )
    throw new HostApiError("INVALID_INPUT", "Invalid content address.", 400);
  assertContentPath(address.path);
}

function validateCondition(expect: unknown): void {
  assertAllowedContentFields(expect, ["kind", "cid"]);
  if (expect.kind === "equal") assertContentCid(expect.cid);
  else if (
    (expect.kind !== "absent" && expect.kind !== "any") ||
    Object.hasOwn(expect, "cid")
  )
    throw new HostApiError(
      "INVALID_INPUT",
      "Invalid target path condition.",
      400,
    );
}

export function createLocalContentApi(
  shared: ContentApi,
  privateContent: ContentApi,
  kernelSignal?: () => AbortSignal,
): LocalContentApi {
  const transfer = async (
    input: ContentTransfer,
    ctx: HostCallContext,
    move: boolean,
  ) => {
    assertLocal(ctx);
    assertAllowedContentFields(input, [
      "from",
      "to",
      "expect",
      "expectedHead",
      "expose",
    ]);
    const { from, to, expect, expectedHead, expose } = input;
    assertAllowedContentFields(from, ["space", "root", "path"]);
    assertAllowedContentFields(to, ["space", "path"]);
    assertAddress(from);
    assertAddress(to);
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
    if (from.root !== null) assertContentCid(from.root);
    if (expectedHead !== null) assertContentCid(expectedHead);
    validateCondition(expect);
    const epoch = kernelSignal?.();
    const signal = epoch ? AbortSignal.any([ctx.signal, epoch]) : ctx.signal;
    const call = { ...ctx, signal };
    signal.throwIfAborted();
    const source = from.space === "private" ? privateContent : shared;
    const destination = to.space === "private" ? privateContent : shared;
    const root = from.root ?? (await source.snapshot(call)).headCid;
    signal.throwIfAborted();
    const { cid } = await source.inspect(
      { target: { root, path: from.path } },
      call,
    );
    signal.throwIfAborted();
    const bind = { kind: "bind", path: to.path, cid, expect } as const;
    if (!move)
      return destination.commit({ expectedHead, changes: [bind] }, call);
    if (expectedHead !== null && expectedHead !== root)
      throw contentHeadConflict(root);
    return destination.commit(
      {
        expectedHead: root,
        changes: [
          { kind: "remove", path: from.path, expect: { kind: "equal", cid } },
          bind,
        ],
      },
      call,
    );
  };
  return {
    private: privateContent,
    scope: (address, ctx) => {
      assertLocal(ctx);
      assertAllowedContentFields(address, ["space", "path"]);
      assertAddress(address);
      return {
        space: address.space,
        path: address.path,
        boundary: "/",
        origin: address.path === "/" ? "direct" : "inherited",
      };
    },
    copy: (input, ctx) => transfer(input, ctx, false),
    move: (input, ctx) => transfer(input, ctx, true),
  };
}
