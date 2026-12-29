import { randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { addAbortSignal, Readable } from "node:stream";
import {
  contentPathError,
  type Availability,
  type ContentApi,
  type ContentSpace,
  type HostCallContext,
  type Target,
  type TemporaryRootLease,
} from "@ipab/host-client";
import { code as dagPb } from "@ipld/dag-pb";
import {
  parseCid,
  peekRootBlock,
  readRootBlock,
  sparseCar,
} from "./temporary-root-car.js";
import { hamtChildren } from "./temporary-root-dag-pb.js";
import {
  fail,
  TemporaryRootEditor,
  validateChanges,
} from "./temporary-root-editor.js";
import { uploadScopedCar } from "./temporary-root-upload.js";

type Instance = {
  head: string;
  id: string;
  version: bigint;
  deadline: number;
  lease: TemporaryRootLease;
  abort: AbortController;
  grants: Set<string>;
  shards: Set<string>;
  protected: Set<string>;
  timer?: NodeJS.Timeout;
  tail: Promise<void>;
  queued: number;
};

const MARGIN = 30_000;

function forbidden(): never {
  return fail(
    "temporaryRoot.forbidden",
    "CID is outside this temporary root.",
    403,
  );
}

function local(ctx: HostCallContext) {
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

function time(value: string) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    fail(
      "temporaryRoot.protectionUnavailable",
      "Invalid kernel protection time.",
      503,
    );
  }
  return Date.parse(value);
}

function assertWindow(protectedUntil: string, expiresAt: number) {
  if (time(protectedUntil) < expiresAt + MARGIN) {
    fail(
      "temporaryRoot.protectionUnavailable",
      "Kernel protection does not cover the lease.",
      503,
    );
  }
}

export class TemporaryRoots {
  private readonly instances = new Map<string, Instance>();
  private starting = 0;
  private uploads = 0;
  private readonly scratch: string;

  constructor(
    private readonly io: ContentApi,
    stateDir: string,
    private readonly space: ContentSpace = "shared",
  ) {
    this.scratch = join(
      stateDir,
      space === "private"
        ? "private-temporary-root-staging"
        : "temporary-root-staging",
    );
  }

  async start() {
    await mkdir(this.scratch, { mode: 0o700, recursive: true });
    if (!(await lstat(this.scratch)).isDirectory()) {
      fail(
        "storage.failure",
        "Temporary CAR staging must be a real directory.",
        500,
      );
    }
    for (const entry of await readdir(this.scratch, { withFileTypes: true })) {
      if (entry.isDirectory() && /^car-[a-zA-Z0-9]{6}$/.test(entry.name)) {
        await rm(join(this.scratch, entry.name), {
          recursive: true,
          force: true,
        });
      }
    }
  }

  close() {
    for (const handle of this.instances.keys()) this.drop(handle);
  }

  private drop(handle: string) {
    const state = this.instances.get(handle);
    if (!state) return;
    this.instances.delete(handle);
    clearTimeout(state.timer);
    state.abort.abort();
  }

  private alive(handle: string): Instance {
    this.assertHandleSpace(handle);
    const state = this.instances.get(handle);
    if (state && performance.now() < state.deadline) return state;
    this.drop(handle);
    return fail("temporaryRoot.gone", "Temporary root is no longer live.", 410);
  }

  private assertHandleSpace(handle: string) {
    if (handle.startsWith("private.") !== (this.space === "private"))
      fail(
        "temporaryRoot.forbidden",
        "Temporary root belongs to another content space.",
        403,
      );
  }

  private arm(handle: string, state: Instance) {
    clearTimeout(state.timer);
    state.timer = setTimeout(
      () => {
        if (performance.now() >= state.deadline) this.drop(handle);
        else this.arm(handle, state);
      },
      Math.ceil(state.deadline - performance.now()),
    );
    state.timer.unref();
  }

  private require(state: Instance, value: unknown) {
    const cid = parseCid(value).toString();
    if (!state.grants.has(cid)) forbidden();
    return cid;
  }

  private async probe(
    cids: string[],
    ctx: HostCallContext,
  ): Promise<Availability> {
    const result = await this.io.probe({ cids }, ctx);
    if (
      result.states.length !== cids.length ||
      result.states.some(
        (state: unknown) =>
          state !== "complete" && state !== "partial" && state !== "missing",
      )
    ) {
      fail(
        "temporaryRoot.protectionUnavailable",
        "Invalid kernel availability response.",
        503,
      );
    }
    time(result.protectedUntil);
    return result;
  }

  private async protect(cids: string[], ctx: HostCallContext) {
    if (!cids.length) return undefined;
    const result = await this.probe(cids, ctx);
    const missing = cids.filter(
      (_, index) => result.states[index] !== "complete",
    );
    if (missing.length)
      fail("content.incomplete", "CID closure is unavailable.", 409, {
        kind: "missing",
        cids: missing.slice(0, 64),
      });
    return result.protectedUntil;
  }

  private async directory(cid: string, ctx: HostCallContext) {
    const result = await this.io.inspect(
      { target: { root: cid, path: "/" } },
      ctx,
    );
    if (result.node.kind !== "directory" && result.node.kind !== "bundle") {
      fail(
        "content.wrongKind",
        "Temporary root requires a directory or Bundle.",
        422,
      );
    }
  }

  private context(state: Instance, ctx: HostCallContext): HostCallContext {
    return {
      source: "local",
      signal: AbortSignal.any([ctx.signal, state.abort.signal]),
    };
  }

  async create(
    value: unknown,
    duration: unknown,
    ctx: HostCallContext,
    parent?: string,
  ) {
    local(ctx);
    const source = parent === undefined ? undefined : this.alive(parent);
    const cid = source
      ? this.require(source, value)
      : parseCid(value).toString();
    const period = ttl(duration);
    if (this.instances.size + this.starting >= 32)
      fail("temporaryRoot.limit", "Too many temporary roots.", 429);
    this.starting++;
    try {
      const call = source ? this.context(source, ctx) : ctx;
      const protectedUntil = (await this.protect([cid], call))!;
      await this.directory(cid, call);
      call.signal.throwIfAborted();
      if (parent !== undefined) this.alive(parent);
      const end = Date.now() + period;
      assertWindow(protectedUntil, end);
      const token = randomBytes(32).toString("base64url");
      const handle = this.space === "private" ? `private.${token}` : token;
      const lease = { expiresAt: new Date(end).toISOString(), protectedUntil };
      const state: Instance = {
        head: cid,
        id: randomUUID(),
        version: 0n,
        deadline: performance.now() + period,
        lease,
        abort: new AbortController(),
        grants: new Set([cid]),
        shards: new Set(),
        protected: new Set([cid]),
        tail: Promise.resolve(),
        queued: 0,
      };
      this.instances.set(handle, state);
      this.arm(handle, state);
      return { handle, ...lease };
    } finally {
      this.starting--;
    }
  }

  async renew(handle: string, duration: unknown, ctx: HostCallContext) {
    local(ctx);
    const state = this.alive(handle);
    const period = ttl(duration);
    const call = this.context(state, ctx);
    for (;;) {
      const cids = [...state.protected];
      let until: string;
      try {
        until = (await this.protect(cids, call))!;
      } catch (error) {
        this.alive(handle);
        throw error;
      }
      this.alive(handle);
      call.signal.throwIfAborted();
      if (cids.length !== state.protected.size) continue;
      const now = performance.now();
      const deadline = Math.max(state.deadline, now + period);
      const end = Date.now() + (deadline - now);
      if (
        Math.abs(
          time(state.lease.expiresAt) - (Date.now() + state.deadline - now),
        ) > 5000
      ) {
        fail(
          "temporaryRoot.protectionUnavailable",
          "Clock shifted during the lease.",
          503,
        );
      }
      assertWindow(until, end);
      state.deadline = deadline;
      state.lease = {
        expiresAt: new Date(end).toISOString(),
        protectedUntil: until,
      };
      this.arm(handle, state);
      return state.lease;
    }
  }

  release(handle: string, ctx: HostCallContext) {
    local(ctx);
    this.assertHandleSpace(handle);
    this.drop(handle);
  }

  content(handle: string, ctx: HostCallContext): ContentApi {
    local(ctx);
    const state = this.alive(handle);
    const call = this.context(state, ctx);
    const snapshot = () => ({
      headCid: state.head,
      cursor: `${state.id}:${state.version}`,
    });
    const target = ({ root, path }: Target) => {
      const invalid = contentPathError(path);
      if (invalid) fail("protocol.invalidRequest", invalid, 400);
      return {
        root: root === null ? state.head : this.require(state, root),
        path,
      };
    };
    const live = async <T>(fn: () => Promise<T>) => {
      try {
        const result = await fn();
        this.alive(handle);
        call.signal.throwIfAborted();
        return result;
      } catch (error) {
        this.alive(handle);
        throw error;
      }
    };
    const grant = (cids: string[], shardsOnly = false) => {
      this.alive(handle);
      call.signal.throwIfAborted();
      const eligible = new Set(cids.filter((cid) => !state.grants.has(cid)));
      const fresh = [...eligible].filter((cid) => !state.shards.has(cid));
      if (state.grants.size + state.shards.size + fresh.length > 65_536)
        fail("temporaryRoot.limit", "Temporary root grant quota reached.", 429);
      if (shardsOnly) {
        for (const cid of fresh) state.shards.add(cid);
      } else {
        for (const cid of eligible) {
          state.shards.delete(cid);
          state.grants.add(cid);
        }
      }
    };
    const retain = (cid: string, until: string) => {
      assertWindow(until, time(state.lease.expiresAt));
      if (!state.protected.has(cid) && state.protected.size >= 4096) {
        fail(
          "temporaryRoot.limit",
          "Temporary root protection quota reached.",
          429,
        );
      }
      grant([cid]);
      state.protected.add(cid);
      if (time(until) < time(state.lease.protectedUntil)) {
        state.lease = { ...state.lease, protectedUntil: until };
      }
    };
    return {
      snapshot: () => Promise.resolve(snapshot()),
      inspect: async (req) => {
        const result = await live(() =>
          this.io.inspect({ target: target(req.target) }, call),
        );
        grant([result.cid]);
        return result;
      },
      list: async (req) => {
        const result = await live(() =>
          this.io.list({ ...req, target: target(req.target) }, call),
        );
        grant([result.cid, ...result.entries.map((entry) => entry.cid)]);
        return result;
      },
      probe: ({ cids }) => {
        if (!cids.length || cids.length > 4096)
          fail("protocol.invalidRequest", "Invalid probe batch size.", 400);
        return live(() =>
          this.probe(
            cids.map((cid) => this.require(state, cid)),
            call,
          ),
        );
      },
      getFile: async (t, range) => {
        const file = await this.io.getFile(target(t), range, call);
        if (!call.signal.aborted) return file;
        file.cancel();
        this.alive(handle);
        throw call.signal.reason;
      },
      getCar: async (t, _ctx, range) => {
        const explicit =
          t.root !== null && t.path === "/" && range === undefined
            ? parseCid(t.root)
            : undefined;
        const shard =
          explicit && state.shards.has(explicit.toString())
            ? explicit
            : undefined;
        const selected = shard ? t : target(t);
        const car = await this.io.getCar(selected, call, range);
        try {
          this.alive(handle);
          call.signal.throwIfAborted();
          if (range !== undefined) return car;
          if (shard) {
            const block = await readRootBlock(car, shard);
            const children = hamtChildren(block.bytes);
            if (!children) forbidden();
            grant(
              children.map((child) => parseCid(child.toString()).toString()),
              true,
            );
            const bytes = addAbortSignal(
              call.signal,
              sparseCar(block.cid, [block]),
            );
            const cid = shard.toString();
            return {
              rootCid: cid,
              nodeCid: cid,
              bytes,
              cancel: () => {
                bytes.destroy();
              },
            };
          }
          const cid = parseCid(car.nodeCid);
          if (cid.code !== dagPb) return car;
          const { block, bytes } = await peekRootBlock(car, cid, call.signal);
          this.alive(handle);
          call.signal.throwIfAborted();
          const children = hamtChildren(block.bytes);
          if (children)
            grant(
              children.map((child) => parseCid(child.toString()).toString()),
              true,
            );
          return { ...car, bytes };
        } catch (error) {
          car.cancel();
          this.alive(handle);
          throw error;
        }
      },
      putFile: async (source) => {
        const receipt = await live(() => this.io.putFile(source, call));
        retain(receipt.cid, receipt.protectedUntil);
        return receipt;
      },
      putCar: async (source) => {
        if (this.uploads >= 4)
          fail("temporaryRoot.limit", "Too many temporary CAR uploads.", 429);
        this.uploads++;
        const stream = addAbortSignal(call.signal, Readable.from(source));
        try {
          const receipt = await live(() =>
            uploadScopedCar(this.scratch, stream, state.grants, this.io, call),
          );
          retain(receipt.cid, receipt.protectedUntil);
          return receipt;
        } finally {
          this.uploads--;
          stream.destroy();
        }
      },
      commit: ({ expectedHead, changes }) => {
        validateChanges(changes);
        if (expectedHead !== null) parseCid(expectedHead);
        if (state.queued >= 64)
          fail("temporaryRoot.limit", "Too many queued writes.", 429);
        state.queued++;
        const operation = state.tail
          .then(async () => {
            this.alive(handle);
            call.signal.throwIfAborted();
            const previousHead = state.head;
            const deps = [
              ...new Set(
                changes.flatMap((change) =>
                  change.kind === "bind"
                    ? [this.require(state, change.cid)]
                    : [],
                ),
              ),
            ];
            const depsUntil = await this.protect(deps, call);
            if (depsUntil) assertWindow(depsUntil, time(state.lease.expiresAt));
            if (expectedHead !== null && expectedHead !== previousHead) {
              fail("content.headConflict", "Temporary HEAD changed.", 409, {
                kind: "head",
                actual: previousHead,
              });
            }
            const editor = new TemporaryRootEditor(this.io, call);
            const cid = await editor.apply(previousHead, changes);
            const head = cid.toString();
            if (head !== previousHead) {
              this.alive(handle);
              call.signal.throwIfAborted();
              const availability = await this.probe([head], call);
              if (availability.states[0] !== "complete") {
                const blocks = [...editor.blocks.values()];
                const missing = [];
                for (let i = 0; i < blocks.length; i += 4096) {
                  const batch = blocks.slice(i, i + 4096);
                  const existing = await this.probe(
                    batch.map(({ cid }) => cid.toString()),
                    call,
                  );
                  missing.push(
                    ...batch.filter(
                      (_, index) => existing.states[index] === "missing",
                    ),
                  );
                }
                const receipt = await this.io.putCar(
                  sparseCar(cid, missing),
                  call,
                );
                if (receipt.cid !== head)
                  fail(
                    "content.invalidGraph",
                    "CAR receipt did not match candidate.",
                    422,
                  );
              }
              const until = (await this.protect([head], call))!;
              await this.directory(head, call);
              this.alive(handle);
              call.signal.throwIfAborted();
              retain(head, until);
              state.head = head;
              state.version++;
            }
            this.alive(handle);
            call.signal.throwIfAborted();
            return { ...snapshot(), previousHead };
          })
          .finally(() => {
            state.queued--;
          });
        state.tail = operation.then(
          () => undefined,
          () => undefined,
        );
        return live(() => operation);
      },
    };
  }
}
