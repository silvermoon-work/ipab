import type { DatabaseSync } from "node:sqlite";

export type HomeOwner = "runtime" | "local";

export interface HomeIdentity {
  readonly owner: HomeOwner;
  readonly homeId: string;
  readonly deviceId: string;
  readonly rootId: string;
}

interface HomeRow {
  owner: HomeOwner;
  homeId: string;
  deviceId: string;
  rootId: string | null;
  initId: string;
}

interface PendingWrite {
  requestId: string;
  kernelBoot: string;
  kernelPid: number;
  workbenchRunId: string;
  expectedHead: string;
  rootId: string;
}

export class ManagedHomeStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS home_root (
        owner TEXT NOT NULL CHECK (owner IN ('runtime', 'local')),
        home_id TEXT NOT NULL CHECK (length(home_id) BETWEEN 1 AND 128),
        device_id TEXT NOT NULL CHECK (length(device_id) > 0),
        root_id TEXT CHECK (length(root_id) > 0 AND root_id <> 'main'),
        phase TEXT NOT NULL CHECK (phase IN ('creating', 'ready')),
        init_id TEXT NOT NULL CHECK (length(init_id) > 0),
        CHECK ((phase = 'creating' AND root_id IS NULL) OR
               (phase = 'ready' AND root_id IS NOT NULL)),
        PRIMARY KEY (owner, home_id),
        UNIQUE (device_id, root_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS home_pending_write (
        owner TEXT NOT NULL,
        home_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        kernel_boot TEXT NOT NULL,
        kernel_pid INTEGER NOT NULL CHECK (kernel_pid > 0),
        workbench_run_id TEXT NOT NULL,
        expected_head TEXT NOT NULL,
        root_id TEXT NOT NULL,
        PRIMARY KEY (owner, home_id),
        FOREIGN KEY (owner, home_id) REFERENCES home_root(owner, home_id)
      ) STRICT;
    `);
  }

  get(owner: HomeOwner, homeId: string): HomeRow | undefined {
    return this.db
      .prepare(
        `
      SELECT owner, home_id AS homeId, device_id AS deviceId,
        root_id AS rootId, init_id AS initId
      FROM home_root WHERE owner = ? AND home_id = ?
    `,
      )
      .get(owner, homeId) as HomeRow | undefined;
  }

  begin(
    owner: HomeOwner,
    homeId: string,
    deviceId: string,
    initId: string,
  ): void {
    this.db
      .prepare(
        `
      INSERT INTO home_root (owner, home_id, device_id, phase, init_id)
      VALUES (?, ?, ?, 'creating', ?)
    `,
      )
      .run(owner, homeId, deviceId, initId);
  }

  complete(identity: HomeIdentity, initId: string): boolean {
    return (
      this.db
        .prepare(
          `
      UPDATE home_root SET phase = 'ready', root_id = ?
      WHERE owner = ? AND home_id = ? AND device_id = ?
        AND init_id = ? AND phase = 'creating'
    `,
        )
        .run(
          identity.rootId,
          identity.owner,
          identity.homeId,
          identity.deviceId,
          initId,
        ).changes === 1
    );
  }

  cancelInitialization(owner: HomeOwner, homeId: string, initId: string): void {
    if (
      this.db
        .prepare(
          `
      DELETE FROM home_root
      WHERE owner = ? AND home_id = ? AND init_id = ? AND phase = 'creating'
    `,
        )
        .run(owner, homeId, initId).changes !== 1
    ) {
      throw new Error("Managed Home initialization intent changed.");
    }
  }

  pending({ owner, homeId }: HomeIdentity): PendingWrite | undefined {
    return this.db
      .prepare(
        `
      SELECT request_id AS requestId, kernel_boot AS kernelBoot,
        kernel_pid AS kernelPid, workbench_run_id AS workbenchRunId,
        expected_head AS expectedHead, root_id AS rootId
      FROM home_pending_write WHERE owner = ? AND home_id = ?
    `,
      )
      .get(owner, homeId) as PendingWrite | undefined;
  }

  record(identity: HomeIdentity, write: PendingWrite): void {
    this.db
      .prepare(
        `
      INSERT INTO home_pending_write
        (owner, home_id, request_id, kernel_boot, kernel_pid,
         workbench_run_id, expected_head, root_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        identity.owner,
        identity.homeId,
        write.requestId,
        write.kernelBoot,
        write.kernelPid,
        write.workbenchRunId,
        write.expectedHead,
        write.rootId,
      );
  }

  clear({ owner, homeId }: HomeIdentity, requestId: string): void {
    if (
      this.db
        .prepare(
          `
      DELETE FROM home_pending_write
      WHERE owner = ? AND home_id = ? AND request_id = ?
    `,
        )
        .run(owner, homeId, requestId).changes !== 1
    ) {
      throw new Error("Managed Home pending write changed.");
    }
  }
}
