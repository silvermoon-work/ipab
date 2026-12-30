import { randomBytes } from "node:crypto";
import {
  HostApiError,
  isHostFailureError,
  type ContentApi,
  type ContentSpace,
  type HostCallContext,
  type OpenBytes,
  type Target,
  type TemporaryRootLease,
} from "@ipab/host-client";
import type { RootSnapshot } from "@ipab/kernel-client";
import { getLeasePort, type LeasePort } from "./l1-host-api.js";
import { fail, leaseTime, temporaryCid } from "./temporary-root-errors.js";

type Entry = {
  readonly space: ContentSpace;
  readonly port: LeasePort;
  readonly rootId: string;
  readonly io: ContentApi;
  readonly abort: AbortController;
  lease: TemporaryRootLease;
  deadline: number;
  timer?: NodeJS.Timeout;
  deleting?: Promise<void>;
};

const rootIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function gone(): never {
  return fail("temporaryRoot.gone", "Temporary root is no longer live.", 410);
}

function local(ctx: HostCallContext): void {
  if (ctx.source !== "local")
    fail("temporaryRoot.forbidden", "Temporary roots require local IPC.", 403);
  ctx.signal.throwIfAborted();
}

function ttl(input: unknown): number {
  if (input === undefined) return 300_000;
  if (
    typeof input !== "number" ||
    !Number.isInteger(input) ||
    input < 1000 ||
    input > 900_000
  ) {
    fail(
      "protocol.invalidRequest",
      "ttlMs must be an integer from 1000 to 900000.",
      400,
    );
  }
  return input;
}

function checkRoot(condition: boolean): void {
  if (!condition)
    throw new HostApiError("BAD_GATEWAY", "Unexpected kernel lease root.", 502);
}

function lease({ expiresAt }: RootSnapshot): TemporaryRootLease {
  if (expiresAt === null)
    fail(
      "temporaryRoot.protectionUnavailable",
      "Expected a finite kernel lease.",
      503,
    );
  leaseTime(expiresAt);
  return { expiresAt, protectedUntil: expiresAt };
}

function cleanupContext(): HostCallContext {
  return { source: "local", signal: AbortSignal.timeout(1000) };
}

function warnCleanup(): void {
  process.emitWarning(
    "Temporary lease cleanup did not finish; the kernel TTL remains in force.",
  );
}

export class TemporaryRoots {
  // The table itself scopes handles to the authenticated local owner of this server.
  private readonly entries = new Map<string, Entry>();
  private readonly starting = { shared: 0, private: 0 };
  private readonly uploads = { shared: 0, private: 0 };
  private readonly lifetime = new AbortController();
  private readonly ports: Record<ContentSpace, LeasePort | undefined>;

  constructor(shared: ContentApi, privateContent?: ContentApi) {
    this.ports = {
      shared: getLeasePort(shared),
      private: getLeasePort(privateContent),
    };
  }

  async close() {
    this.lifetime.abort();
    const ctx = cleanupContext();
    const pending = Promise.allSettled(
      [...this.entries].map(([handle, entry]) =>
        this.delete(handle, entry, ctx),
      ),
    );
    const results = await Promise.race([
      pending,
      new Promise<undefined>((resolve) => {
        ctx.signal.addEventListener(
          "abort",
          () => {
            resolve(undefined);
          },
          {
            once: true,
          },
        );
      }),
    ]);
    if (!results || results.some((result) => result.status === "rejected"))
      warnCleanup();
    for (const [handle, entry] of this.entries) this.drop(handle, entry);
  }

  private drop(handle: string, entry: Entry) {
    if (this.entries.get(handle) !== entry) return;
    this.entries.delete(handle);
    clearTimeout(entry.timer);
    entry.abort.abort();
  }

  private find(space: ContentSpace, handle: string, ctx: HostCallContext) {
    local(ctx);
    if (handle.startsWith("private.") !== (space === "private"))
      fail(
        "temporaryRoot.forbidden",
        "Temporary root belongs to another content space.",
        403,
      );
    const entry = this.entries.get(handle);
    if (!entry) return undefined;
    if (entry.space !== space)
      fail(
        "temporaryRoot.forbidden",
        "Temporary root belongs to another content space.",
        403,
      );
    if (performance.now() >= entry.deadline) {
      this.drop(handle, entry);
      return undefined;
    }
    return entry;
  }

  private live(space: ContentSpace, handle: string, ctx: HostCallContext) {
    const entry = this.find(space, handle, ctx);
    if (!entry || entry.abort.signal.aborted || this.lifetime.signal.aborted)
      gone();
    return entry;
  }

  private arm(handle: string, entry: Entry) {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(
      () => {
        if (performance.now() >= entry.deadline) this.drop(handle, entry);
        else this.arm(handle, entry);
      },
      Math.ceil(entry.deadline - performance.now()),
    );
    entry.timer.unref();
  }

  private context(ctx: HostCallContext, entry?: Entry): HostCallContext {
    const signals = [ctx.signal, this.lifetime.signal];
    if (entry) signals.push(entry.abort.signal);
    return { source: "local", signal: AbortSignal.any(signals) };
  }

  private async run<T>(
    handle: string,
    entry: Entry,
    ctx: HostCallContext,
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (isHostFailureError(error) && error.code === "temporaryRoot.gone")
        this.drop(handle, entry);
      this.live(entry.space, handle, ctx);
      throw error;
    }
  }

  async create(
    space: ContentSpace,
    value: unknown,
    duration: unknown,
    ctx: HostCallContext,
    parent?: string,
  ) {
    local(ctx);
    this.lifetime.signal.throwIfAborted();
    const source =
      parent === undefined ? undefined : this.live(space, parent, ctx);
    const cid =
      parent === undefined && value === null ? null : temporaryCid(value);
    const period = ttl(duration);
    const port = source?.port ?? this.ports[space];
    if (!port)
      fail("protocol.unknownRoute", "Temporary roots are unavailable.", 404);
    let active = this.starting[space];
    for (const entry of this.entries.values())
      if (entry.space === space) active++;
    if (active >= 32)
      fail("temporaryRoot.limit", "Too many temporary roots.", 429);
    this.starting[space]++;
    let unclaimed: string | undefined;
    try {
      const call = this.context(ctx, source);
      if (parent !== undefined && source) {
        await this.run(parent, source, ctx, () =>
          port.inspect(source.rootId, call),
        );
        this.live(space, parent, ctx);
      }
      let snapshot: RootSnapshot;
      try {
        snapshot = await port.create(cid, period, call);
      } catch (error) {
        if (parent !== undefined) this.live(space, parent, ctx);
        throw error;
      }
      checkRoot(
        rootIdPattern.test(snapshot.rootId) &&
          ![...this.entries.values()].some(
            (entry) => entry.port === port && entry.rootId === snapshot.rootId,
          ),
      );
      const initial = lease(snapshot);
      unclaimed = snapshot.rootId;
      checkRoot(cid === null || cid === snapshot.headCid);
      if (parent !== undefined) this.live(space, parent, ctx);
      call.signal.throwIfAborted();
      const remaining = leaseTime(initial.expiresAt) - Date.now();
      if (remaining <= 0) gone();
      const deadline = performance.now() + remaining;
      const prefix = space === "private" ? "private." : "";
      let handle: string;
      do {
        handle = prefix + randomBytes(32).toString("base64url");
      } while (this.entries.has(handle));
      const entry: Entry = {
        space,
        port,
        rootId: snapshot.rootId,
        io: port.bind(snapshot.rootId),
        abort: new AbortController(),
        lease: initial,
        deadline,
      };
      this.entries.set(handle, entry);
      this.arm(handle, entry);
      unclaimed = undefined;
      return { handle, ...initial };
    } finally {
      if (unclaimed !== undefined) {
        try {
          await port.delete(unclaimed, cleanupContext());
        } catch {
          warnCleanup();
        }
      }
      this.starting[space]--;
    }
  }

  async renew(
    space: ContentSpace,
    handle: string,
    duration: unknown,
    ctx: HostCallContext,
  ) {
    const entry = this.live(space, handle, ctx);
    const period = ttl(duration);
    const call = this.context(ctx, entry);
    const snapshot = await this.run(handle, entry, ctx, () =>
      entry.port.renew(entry.rootId, period, call),
    );
    this.live(space, handle, ctx);
    checkRoot(snapshot.rootId === entry.rootId);
    const next = lease(snapshot);
    if (leaseTime(next.expiresAt) > leaseTime(entry.lease.expiresAt)) {
      const remaining = leaseTime(next.expiresAt) - Date.now();
      if (remaining <= 0) {
        this.drop(handle, entry);
        gone();
      }
      entry.deadline = Math.max(entry.deadline, performance.now() + remaining);
      entry.lease = next;
      this.arm(handle, entry);
    }
    return entry.lease;
  }

  private delete(
    handle: string,
    entry: Entry,
    ctx: HostCallContext,
  ): Promise<void> {
    entry.abort.abort();
    entry.deleting ??= entry.port
      .delete(entry.rootId, ctx)
      .then(() => {
        this.drop(handle, entry);
      })
      .finally(() => {
        delete entry.deleting;
      });
    return entry.deleting;
  }

  async release(space: ContentSpace, handle: string, ctx: HostCallContext) {
    const entry = this.find(space, handle, ctx);
    if (entry) await this.delete(handle, entry, cleanupContext());
  }

  content(
    space: ContentSpace,
    handle: string,
    ctx: HostCallContext,
  ): ContentApi {
    const entry = this.live(space, handle, ctx);
    const call = this.context(ctx, entry);
    const io = entry.io;
    const target = ({ root, path }: Target) => ({
      root: root === null ? null : temporaryCid(root),
      path,
    });
    const check = () => {
      this.live(space, handle, ctx);
      call.signal.throwIfAborted();
    };
    const run = async <T>(operation: () => Promise<T>): Promise<T> => {
      check();
      const value = await this.run(handle, entry, ctx, operation);
      check();
      return value;
    };
    const read = async <T extends OpenBytes>(
      operation: () => Promise<T>,
    ): Promise<T> => {
      check();
      const value = await this.run(handle, entry, ctx, operation);
      try {
        check();
        return value;
      } catch (error) {
        value.cancel();
        throw error;
      }
    };
    return {
      snapshot: () => run(() => io.snapshot(call)),
      inspect: (req) =>
        run(() => io.inspect({ target: target(req.target) }, call)),
      list: ({ target: selected, after, limit }) =>
        run(() => io.list({ target: target(selected), after, limit }, call)),
      probe: async ({ cids }) => {
        if (!cids.length || cids.length > 4096)
          fail("protocol.invalidRequest", "Invalid probe batch size.", 400);
        const result = await run(() =>
          io.probe({ cids: cids.map(temporaryCid) }, call),
        );
        if (
          result.states.length !== cids.length ||
          result.states.some(
            (value: unknown) =>
              value !== "complete" &&
              value !== "partial" &&
              value !== "missing",
          )
        )
          fail(
            "temporaryRoot.protectionUnavailable",
            "Invalid kernel availability response.",
            503,
          );
        leaseTime(result.protectedUntil);
        return result;
      },
      commit: ({ expectedHead, changes }) => {
        if (expectedHead !== null) temporaryCid(expectedHead);
        for (const change of changes) {
          if (change.kind === "bind") temporaryCid(change.cid);
          if (change.expect.kind === "equal") temporaryCid(change.expect.cid);
        }
        return run(() => io.commit({ expectedHead, changes }, call));
      },
      getFile: (selected, range) =>
        read(() => io.getFile(target(selected), range, call)),
      getCar: (selected, _ctx, range) =>
        read(() => io.getCar(target(selected), call, range)),
      putFile: (source) => run(() => io.putFile(source, call)),
      putCar: async (source) => {
        if (this.uploads[space] >= 4)
          fail("temporaryRoot.limit", "Too many temporary CAR uploads.", 429);
        this.uploads[space]++;
        try {
          return await run(() => io.putCar(source, call));
        } finally {
          this.uploads[space]--;
        }
      },
    };
  }
}
