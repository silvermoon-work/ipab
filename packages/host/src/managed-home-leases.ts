import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  KernelApiError,
  type KernelClient,
  type RootSnapshot,
} from "@ipab/kernel-client";
import { inspectKernel } from "./kernel-abi.js";
import { defaultIsProcessAlive } from "./l1-endpoint.js";
import { parseCursor } from "./l1-reconciler.js";
import {
  commitInput,
  contentPath,
  deferred,
  fields,
  identity,
  invalid,
  ManagedHomeError,
  text,
} from "./managed-home-protocol.js";
import type { HomeIdentity, ManagedHomeStore } from "./managed-home-store.js";

type Generation = {
  client: KernelClient;
  signal: AbortSignal;
  pid: number;
  boot: string;
  deviceId: string;
};

interface Connection {
  readonly signal: AbortSignal;
  slot: Slot | undefined;
}

interface Slot {
  connection: Connection;
  state: "binding" | "active" | "draining";
  key: string;
  binding?: { identity: HomeIdentity; token: string; generation: Generation };
  count: number;
  drained: Promise<void>;
  finish: () => void;
  writes: Promise<unknown>;
}

type BindRequest =
  { homeId: string; initId: string } | { expected: HomeIdentity };

function revoked(): ManagedHomeError {
  return new ManagedHomeError(
    "LEASE_REVOKED",
    "Managed Home write authority has been revoked.",
  );
}

function mismatch(): ManagedHomeError {
  return new ManagedHomeError(
    "HOME_IDENTITY_MISMATCH",
    "Managed Home device or permanent root does not match.",
  );
}

const uncertain = () =>
  new ManagedHomeError(
    "HOME_COMMIT_UNCERTAIN",
    "A previous Home commit cannot yet be confirmed terminal.",
    true,
  );

function sameIdentity(a: HomeIdentity, b: HomeIdentity): boolean {
  return (
    a.owner === b.owner &&
    a.homeId === b.homeId &&
    a.deviceId === b.deviceId &&
    a.rootId === b.rootId
  );
}

export class ManagedHomeLeases {
  private readonly slots = new Map<string, Slot>();
  private stopping = false;

  constructor(
    private readonly store: ManagedHomeStore,
    private readonly workbenchRunId: string,
    private readonly generation: () => Generation,
    private readonly drainTimeoutMs = 5_000,
  ) {}

  connection(signal: AbortSignal): Connection {
    const connection: Connection = { signal, slot: undefined };
    signal.addEventListener(
      "abort",
      () => {
        if (connection.slot) this.revoke(connection.slot);
      },
      { once: true },
    );
    return connection;
  }

  invalidate(): void {
    for (const slot of this.slots.values()) this.revoke(slot);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.invalidate();
    await Promise.all([...this.slots.values()].map((slot) => slot.drained));
  }

  request(
    connection: Connection,
    operation: string,
    value: unknown,
  ): Promise<unknown> {
    switch (operation) {
      case "hello":
        fields(value);
        if (this.stopping)
          throw new ManagedHomeError(
            "HOST_NOT_READY",
            "Managed Host is stopping.",
            true,
          );
        this.generation();
        return Promise.resolve({ workbenchRunId: this.workbenchRunId });
      case "initialize": {
        const { homeId, initId } = fields(value, "homeId", "initId");
        const id = text(initId, "initId");
        if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id))
          invalid("Expected a random initialization UUID.");
        return this.bind(connection, {
          homeId: text(homeId, "homeId"),
          initId: id,
        });
      }
      case "resume":
        return this.bind(connection, { expected: identity(value) });
      case "release": {
        const { token } = fields(value, "token");
        const slot = connection.slot;
        if (slot?.binding?.token === token && slot) {
          this.revoke(slot);
          return slot.drained.then(() => null);
        }
        return Promise.resolve(null);
      }
      case "snapshot":
        return this.use(
          connection,
          fields(value, "token").token,
          false,
          async (slot, binding) =>
            this.validate(slot, binding.identity, binding.generation),
        );
      case "inspect": {
        const { token, path } = fields(value, "token", "path");
        const target = contentPath(path);
        return this.use(
          connection,
          token,
          false,
          async (slot, { identity: id, generation }) => {
            await this.validate(slot, id, generation);
            this.current(slot, generation);
            return generation.client.content.inspect({
              target: { rootId: id.rootId, path: target },
            });
          },
        );
      }
      case "commit": {
        const { token, change } = fields(value, "token", "change");
        const input = commitInput(change);
        return this.use(
          connection,
          token,
          true,
          async (slot, { identity: id, generation }) => {
            await this.validate(slot, id, generation);
            if (this.store.pending(id)) throw uncertain();
            const requestId = randomUUID();
            this.current(slot, generation);
            this.store.record(id, {
              requestId,
              workbenchRunId: this.workbenchRunId,
              kernelBoot: generation.boot,
              kernelPid: generation.pid,
              rootId: id.rootId,
              expectedHead: input.expectedHead,
            });
            const response = await generation.client.content
              .commit({
                rootId: id.rootId,
                expectedHead: input.expectedHead,
                changes: [...input.changes],
              })
              .catch((error: unknown) => {
                if (error instanceof KernelApiError && error.httpStatus < 500) {
                  this.store.clear(id, requestId);
                  throw new ManagedHomeError(error.code, error.message);
                }
                this.revoke(slot);
                throw uncertain();
              });
            if (
              response.rootId !== id.rootId ||
              parseCursor(response.cursor).boot !== generation.boot
            ) {
              this.revoke(slot);
              throw uncertain();
            }
            this.store.clear(id, requestId);
            return response;
          },
        );
      }
      default:
        return invalid("Unknown managed Home operation.");
    }
  }

  private current(slot: Slot, generation?: Generation): void {
    if (
      this.stopping ||
      slot.connection.signal.aborted ||
      slot.state === "draining" ||
      generation?.signal.aborted ||
      this.slots.get(slot.key) !== slot
    )
      throw revoked();
  }

  private revoke(slot: Slot): void {
    slot.state = "draining";
    this.finish(slot);
  }

  private finish(slot: Slot): void {
    if (slot.count || slot.state !== "draining") return;
    if (this.slots.get(slot.key) === slot) this.slots.delete(slot.key);
    if (slot.connection.slot === slot) slot.connection.slot = undefined;
    slot.finish();
  }

  private async bind(
    connection: Connection,
    request: BindRequest,
  ): Promise<unknown> {
    const owner = "runtime";
    if ("expected" in request && request.expected.owner !== owner) {
      throw new ManagedHomeError(
        "HOME_OWNER_MISMATCH",
        "Home owner does not match this entry.",
      );
    }
    const homeId =
      "expected" in request ? request.expected.homeId : request.homeId;
    const key = `${owner}:${homeId}`;
    const deadline = AbortSignal.timeout(this.drainTimeoutMs);
    const signal = AbortSignal.any([connection.signal, deadline]);
    const ensureOpen = () => {
      if (connection.signal.aborted || this.stopping) throw revoked();
    };
    for (;;) {
      ensureOpen();
      const old = this.slots.get(key);
      if (
        (connection.slot && connection.slot !== old) ||
        (old && old.state !== "draining")
      ) {
        throw new ManagedHomeError(
          "HOME_BUSY",
          "A writer is already bound to this Home or connection.",
          true,
        );
      }
      if (!old) break;
      const cancelled = new AbortController();
      try {
        await Promise.race([
          old.drained,
          sleep(this.drainTimeoutMs, undefined, {
            signal: AbortSignal.any([signal, cancelled.signal]),
            ref: false,
          }),
        ]);
      } catch {
        ensureOpen();
        if (deadline.aborted)
          throw new ManagedHomeError(
            "HOME_DRAINING",
            "Previous Home requests are still draining.",
            true,
          );
        throw new ManagedHomeError(
          "HOST_NOT_READY",
          "Could not wait for the Home drain.",
          true,
        );
      } finally {
        cancelled.abort();
      }
      if (deadline.aborted && this.slots.get(key)?.state === "draining") {
        throw new ManagedHomeError(
          "HOME_DRAINING",
          "Previous Home requests are still draining.",
          true,
        );
      }
    }
    const done = deferred<void>();
    const slot: Slot = {
      connection,
      key,
      state: "binding",
      count: 1,
      drained: done.promise,
      finish: done.resolve,
      writes: Promise.resolve(),
    };
    connection.slot = slot;
    this.slots.set(key, slot);
    try {
      const generation = this.generation();
      const row = this.store.get(owner, homeId);
      let home: HomeIdentity;
      if (!row) {
        if ("expected" in request)
          throw new ManagedHomeError(
            "HOME_NOT_FOUND",
            "Home has not been initialized.",
          );
        await this.checkGeneration(generation);
        this.current(slot, generation);
        this.store.begin(owner, homeId, generation.deviceId, request.initId);
        try {
          const root = await generation.client.root
            .create({
              initialCid: null,
              ttlMs: null,
            })
            .catch((error: unknown) => {
              if (error instanceof KernelApiError && error.httpStatus === 400) {
                this.store.cancelInitialization(owner, homeId, request.initId);
                throw new ManagedHomeError(error.code, error.message);
              }
              throw error;
            });
          home = {
            owner,
            homeId,
            deviceId: generation.deviceId,
            rootId: root.rootId,
          };
          if (root.expiresAt !== null || root.rootId === "main")
            throw mismatch();
          await this.checkRoot(home, generation);
          if (
            generation.signal.aborted ||
            !this.store.complete(home, request.initId)
          )
            throw mismatch();
        } catch (error) {
          if (
            error instanceof ManagedHomeError &&
            error.code !== "HOME_IDENTITY_MISMATCH"
          )
            throw error;
          throw new ManagedHomeError(
            "HOME_INIT_UNCERTAIN",
            "Home initialization requires reconciliation.",
            false,
            { cause: error },
          );
        }
      } else {
        if (row.rootId === null)
          throw new ManagedHomeError(
            "HOME_INIT_UNCERTAIN",
            "Home initialization requires reconciliation.",
          );
        if ("initId" in request && row.initId !== request.initId) {
          throw new ManagedHomeError(
            "HOME_EXISTS",
            "Home is already initialized.",
          );
        }
        home = { owner, homeId, deviceId: row.deviceId, rootId: row.rootId };
        if ("expected" in request && !sameIdentity(home, request.expected))
          throw mismatch();
      }
      await this.validate(slot, home, generation);
      const pending = this.store.pending(home);
      if (pending) {
        if (
          pending.rootId !== home.rootId ||
          pending.kernelBoot === generation.boot ||
          defaultIsProcessAlive(pending.kernelPid)
        )
          throw uncertain();
        this.store.clear(home, pending.requestId);
      }
      this.current(slot, generation);
      slot.state = "active";
      const token = randomUUID();
      slot.binding = { identity: home, generation, token };
      return { identity: home, token };
    } catch (error) {
      this.revoke(slot);
      throw error;
    } finally {
      slot.count--;
      this.finish(slot);
    }
  }

  private use(
    connection: Connection,
    token: unknown,
    write: boolean,
    operation: (
      slot: Slot,
      binding: NonNullable<Slot["binding"]>,
    ) => Promise<unknown>,
  ): Promise<unknown> {
    const slot = connection.slot;
    const binding = slot?.binding;
    if (!slot || slot.state !== "active" || !binding || binding.token !== token)
      throw revoked();
    this.current(slot, binding.generation);
    slot.count++;
    const run = () => {
      this.current(slot, binding.generation);
      return operation(slot, binding);
    };
    const task = (write ? slot.writes : Promise.resolve())
      .then(run)
      .finally(() => {
        slot.count--;
        this.finish(slot);
      });
    if (write) slot.writes = task.catch(() => undefined);
    return task;
  }

  private async checkGeneration(generation: Generation): Promise<void> {
    const info = await inspectKernel(generation.client);
    if (
      info.deviceId !== generation.deviceId ||
      parseCursor(info.cursor).boot !== generation.boot
    )
      throw mismatch();
  }

  private async checkRoot(
    id: HomeIdentity,
    generation: Generation,
  ): Promise<RootSnapshot> {
    if (id.deviceId !== generation.deviceId || id.rootId === "main")
      throw mismatch();
    await this.checkGeneration(generation);
    const root = await generation.client.root
      .inspect({ rootId: id.rootId })
      .catch((error: unknown) => {
        if (error instanceof KernelApiError && error.httpStatus === 404)
          throw mismatch();
        throw error;
      });
    if (
      root.rootId !== id.rootId ||
      root.expiresAt !== null ||
      parseCursor(root.cursor).boot !== generation.boot
    )
      throw mismatch();
    return root;
  }

  private async validate(
    slot: Slot,
    id: HomeIdentity,
    generation: Generation,
  ): Promise<RootSnapshot> {
    const validateMapping = () => {
      const row = this.store.get(id.owner, id.homeId);
      if (!row || row.deviceId !== id.deviceId || row.rootId !== id.rootId)
        throw mismatch();
    };
    try {
      this.current(slot, generation);
      validateMapping();
      const root = await this.checkRoot(id, generation);
      this.current(slot, generation);
      validateMapping();
      return root;
    } catch (error) {
      this.revoke(slot);
      throw error;
    }
  }
}
