import { randomUUID } from "node:crypto";
import { CID } from "multiformats/cid";
import { openBundle } from "@ipab/bundle";
import {
  DEFAULT_HUB_LIMITS,
  type HubFsMutationOp,
  type HubHeadReceipt,
} from "@ipab/hub-protocol";
import {
  DEFAULT_PROTECTED_ROOT_FILES,
  walkUnixfsNames,
} from "@ipab/hub-protocol/unixfs";
import type { IpfsStore } from "@ipab/ipfs-store";
import { HostError, message, pathConflictError, syntax } from "../errors.js";
import { Ownership } from "../history.js";
import type { HubBlockClient } from "../hub-client.js";
import type { HubSwarmEntry } from "../hub-store.js";
import {
  formalName,
  formatNameReference,
  templateName,
} from "../name-reference.js";
import { inspectSkillBundle, skillSchema } from "../skill-definition.js";
import { exactCid, type State } from "../state.js";
import { normalizeSwarmFsPath } from "../swarm-fs-path.js";
import type { ResolvedSwarmRootPaths } from "../swarm-meta.js";
import type {
  RemoveSwarmSkillTargetResult,
  SetSwarmSkillTargetResult,
  SharedSkill,
  TypeSkillAssociation,
} from "../swarm.js";
import { templateOutputTree } from "../template-presentation.js";
import { inspectTemplate, templatePublicationSource } from "../templates.js";
import { listUnixfsDirectoryLinks, resolveUnixfsPath } from "../unixfs-tree.js";

const GLOBAL_SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

export interface VerifiedHubCatalogSession {
  readonly entry: HubSwarmEntry;
  readonly store: IpfsStore;
  readonly fsRootCid: CID;
  readonly paths: ResolvedSwarmRootPaths;
  readonly headCid: string;
  readonly seq: number;
  readonly source: "network" | "offline-cache";
  readonly prefetchBlocks?: HubBlockClient["prefetchBlocks"];
}

export interface VerifiedHubWriteSession extends VerifiedHubCatalogSession {
  uploadDag(
    sourceStore: IpfsStore,
    rootCid: string,
    signal?: AbortSignal,
  ): Promise<void>;
  mutateFs(
    ops: readonly HubFsMutationOp[],
    idempotencyKey?: string,
  ): Promise<HubHeadReceipt>;
  refreshAfterMutation(signal?: AbortSignal): Promise<void>;
}

export interface HubCatalogSessionRunner {
  withVerifiedCatalogSession<T>(
    ref: string,
    options: {
      readonly refresh?: boolean;
      readonly signal?: AbortSignal;
    },
    action: (session: VerifiedHubCatalogSession) => Promise<T>,
  ): Promise<T>;
  withVerifiedHubWriteSession<T>(
    ref: string,
    signal: AbortSignal | undefined,
    action: (session: VerifiedHubWriteSession) => Promise<T>,
  ): Promise<T>;
}

export interface HubTemplateEntry {
  readonly swarm: string;
  readonly alias: string;
  readonly templatePath: string;
  readonly metaCid: string;
  readonly headCid: string;
  readonly seq: number;
  readonly name: string;
  readonly selector: string;
  readonly reference: string;
  readonly targetCid: string;
  readonly templateCid: string;
  readonly title: string;
  readonly description: string;
  readonly typeCid: string;
  readonly definition: Awaited<
    ReturnType<typeof inspectTemplate>
  >["definition"];
  readonly parameters: Awaited<
    ReturnType<typeof inspectTemplate>
  >["parameters"];
  readonly offline?: true;
}

export type HubTemplateSetResult = HubTemplateEntry;

export interface HubTemplateRemoveResult {
  readonly swarm: string;
  readonly alias: string;
  readonly templatePath: string;
  readonly metaCid: string;
  readonly headCid: string;
  readonly seq: number;
  readonly selector: string;
  readonly name: string;
  readonly reference: string;
  readonly targetCid: string;
}

export interface HubSkillSetResult {
  readonly swarm: string;
  readonly alias: string;
  readonly skillPath: string;
  readonly cid: string;
  readonly identity: string;
  readonly description: string;
  readonly headCid: string;
  readonly seq: number;
  readonly changed: boolean;
  readonly targets: SetSwarmSkillTargetResult[];
}

export interface HubSkillRemoveResult {
  readonly swarm: string;
  readonly alias: string;
  readonly skillPath: string;
  readonly headCid: string;
  readonly seq: number;
  readonly changed: boolean;
  readonly removed: RemoveSwarmSkillTargetResult[];
}

// ---- Pure planning & validation helpers ----

export function validateHubGlobalSkillName(name: string): string {
  if (!GLOBAL_SKILL_NAME_RE.test(name) || name.length > 64) {
    syntax(
      `Invalid global Skill name "${name}". Expected lowercase kebab-case (1..64 characters).`,
    );
  }
  return name;
}

export function canonicalizeSkillTypes(types: readonly string[]): string[] {
  return [...new Set(types.map((schema) => exactCid(schema, true)))].sort(
    (left, right) => left.localeCompare(right),
  );
}

function assertWritableHubCatalogPath(path: string): string {
  const normalized = normalizeSwarmFsPath(formalName(path), {
    allowRoot: false,
    allowTrailingSlash: false,
  });
  if (
    normalized.segments.length === 1 &&
    DEFAULT_PROTECTED_ROOT_FILES.has(normalized.segments[0]!)
  ) {
    throw new HostError(
      `Cannot modify protected Swarm root file "${normalized.path}".`,
      2,
      "PROTECTED_PATH",
      "validation",
    );
  }
  return normalized.path;
}

export function planHubTemplateSet(params: {
  readonly templatePath: string;
  readonly selector: string;
  readonly contentCid: string;
  readonly existingCid: string | null;
  readonly expectCid?: string;
  readonly headCid: string;
}): { readonly name: string; readonly op: HubFsMutationOp } {
  const sel = templateName(params.selector);
  const contentCid = exactCid(params.contentCid);
  const expected =
    params.expectCid !== undefined ? exactCid(params.expectCid) : null;
  const name = assertWritableHubCatalogPath(`${params.templatePath}/${sel}`);
  if (params.existingCid !== expected) {
    throw pathConflictError(
      `Edit conflict for ${name}; occupied Names require --expect EXACT_OLD_CID; inspect the current Name before retrying.`,
      {
        path: name,
        expectedCid: expected,
        actualCid: params.existingCid,
        oursCid: contentCid,
        headCid: params.headCid,
      },
    );
  }
  return {
    name,
    op: {
      op: "set",
      path: name,
      targetCid: contentCid,
      expectedCid: expected,
    },
  };
}

export function planHubTemplateRemove(params: {
  readonly templatePath: string;
  readonly selector: string;
  readonly existingCid: string | null;
  readonly expectCid: string;
  readonly headCid: string;
}): { readonly name: string; readonly op: HubFsMutationOp } {
  const sel = templateName(params.selector);
  const expected = exactCid(params.expectCid);
  const name = assertWritableHubCatalogPath(`${params.templatePath}/${sel}`);
  if (params.existingCid === null) {
    throw new HostError(
      `Template Name "${name}" is missing; nothing was removed.`,
      1,
      "NOT_FOUND",
      "state",
    );
  }
  if (params.existingCid !== expected) {
    throw pathConflictError(
      `Edit conflict for ${name}; --expect must match the exact old Name target CID.`,
      {
        path: name,
        expectedCid: expected,
        actualCid: params.existingCid,
        oursCid: null,
        headCid: params.headCid,
      },
    );
  }
  return {
    name,
    op: {
      op: "delete",
      path: name,
      expectedCid: expected,
    },
  };
}

export function planHubSkillSet(params: {
  readonly skillPath: string;
  readonly skillCid: string;
  readonly identity: string;
  readonly global: boolean;
  readonly types: readonly string[];
  readonly replace: boolean;
  readonly existingByPath: ReadonlyMap<string, string | null>;
  readonly headCid: string;
  readonly maxOps?: number;
}):
  | { readonly kind: "noop"; readonly targets: SetSwarmSkillTargetResult[] }
  | {
      readonly kind: "commit";
      readonly ops: HubFsMutationOp[];
      readonly targets: SetSwarmSkillTargetResult[];
    } {
  if (!params.global && params.types.length === 0) {
    syntax("skills set requires --global and/or at least one --type SCHEMA.");
  }
  const skillCid = exactCid(params.skillCid);
  const identity = validateHubGlobalSkillName(params.identity);
  const canonicalTypes = canonicalizeSkillTypes(params.types);
  const maxOps = params.maxOps ?? DEFAULT_HUB_LIMITS.maxMutationOps;

  const planned: Array<{
    readonly scope: "global" | "type";
    readonly name: string;
    readonly schemaCid?: string;
    readonly existing: string | null;
  }> = [];

  if (params.global) {
    const name = assertWritableHubCatalogPath(
      `${params.skillPath}/global/${identity}`,
    );
    planned.push({
      scope: "global",
      name,
      existing: params.existingByPath.get(name) ?? null,
    });
  }
  for (const schemaCid of canonicalTypes) {
    const name = assertWritableHubCatalogPath(
      `${params.skillPath}/types/${schemaCid}`,
    );
    planned.push({
      scope: "type",
      schemaCid,
      name,
      existing: params.existingByPath.get(name) ?? null,
    });
  }

  const conflicts = planned.filter(
    (target) => target.existing !== null && target.existing !== skillCid,
  );
  if (conflicts.length > 0 && !params.replace) {
    const first = conflicts[0]!;
    throw pathConflictError(
      `Skill target(s) already point to a different CID (${conflicts.map((target) => target.name).join(", ")}); use --replace to overwrite.`,
      {
        path: first.name,
        expectedCid: null,
        actualCid: first.existing,
        oursCid: skillCid,
        headCid: params.headCid,
        conflicts: conflicts.map((target) => ({
          path: target.name,
          expectedCid: null,
          actualCid: target.existing,
          baseCid: null,
          oursCid: skillCid,
          theirsCid: target.existing,
        })),
      },
    );
  }

  const targets: SetSwarmSkillTargetResult[] = planned.map((target) => ({
    scope: target.scope,
    name: target.name,
    ...(target.schemaCid ? { schemaCid: target.schemaCid } : {}),
    cid: skillCid,
    previousCid: target.existing,
    changed: target.existing !== skillCid,
  }));

  if (targets.every((target) => !target.changed)) {
    return { kind: "noop", targets };
  }

  if (planned.length > maxOps) {
    throw new HostError(
      `Skill mutation requires ${planned.length} operations, exceeding the Hub atomic batch limit (${maxOps}).`,
      2,
      "BATCH_LIMIT_EXCEEDED",
      "validation",
    );
  }

  // Guard ALL planned links — including already-matching links in a mixed set —
  // against concurrent modification in one atomic Hub mutation.
  const ops: HubFsMutationOp[] = planned.map((target) => ({
    op: "set",
    path: target.name,
    targetCid: skillCid,
    expectedCid: target.existing,
  }));

  return { kind: "commit", ops, targets };
}

export function planHubSkillRemove(params: {
  readonly skillPath: string;
  readonly globalName?: string;
  readonly types: readonly string[];
  readonly existingByPath: ReadonlyMap<string, string | null>;
  readonly maxOps?: number;
}): {
  readonly ops: HubFsMutationOp[];
  readonly removed: RemoveSwarmSkillTargetResult[];
} {
  if (params.globalName === undefined && params.types.length === 0) {
    syntax(
      "skills remove requires --global NAME and/or at least one --type SCHEMA.",
    );
  }
  const globalName =
    params.globalName !== undefined
      ? validateHubGlobalSkillName(params.globalName)
      : undefined;
  const canonicalTypes = canonicalizeSkillTypes(params.types);
  const maxOps = params.maxOps ?? DEFAULT_HUB_LIMITS.maxMutationOps;

  const planned: Array<{
    readonly scope: "global" | "type";
    readonly name: string;
    readonly schemaCid?: string;
    readonly existing: string | null;
  }> = [];

  if (globalName !== undefined) {
    const name = assertWritableHubCatalogPath(
      `${params.skillPath}/global/${globalName}`,
    );
    planned.push({
      scope: "global",
      name,
      existing: params.existingByPath.get(name) ?? null,
    });
  }
  for (const schemaCid of canonicalTypes) {
    const name = assertWritableHubCatalogPath(
      `${params.skillPath}/types/${schemaCid}`,
    );
    planned.push({
      scope: "type",
      schemaCid,
      name,
      existing: params.existingByPath.get(name) ?? null,
    });
  }

  const missing = planned.filter((target) => target.existing === null);
  if (missing.length > 0) {
    throw new HostError(
      `Skill target(s) not found: ${missing.map((target) => target.name).join(", ")}.`,
      1,
      "SKILL_NOT_FOUND",
      "state",
    );
  }

  if (planned.length > maxOps) {
    throw new HostError(
      `Skill removal requires ${planned.length} operations, exceeding the Hub atomic batch limit (${maxOps}).`,
      2,
      "BATCH_LIMIT_EXCEEDED",
      "validation",
    );
  }

  const ops: HubFsMutationOp[] = planned.map((target) => ({
    op: "delete",
    path: target.name,
    expectedCid: target.existing!,
  }));
  const removed: RemoveSwarmSkillTargetResult[] = planned.map((target) => ({
    scope: target.scope,
    name: target.name,
    ...(target.schemaCid ? { schemaCid: target.schemaCid } : {}),
    removedCid: target.existing!,
  }));

  return { ops, removed };
}

// ---- Helpers for store inspection ----

async function storeHasBlock(
  store: IpfsStore,
  cid: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    await store.block.get(cid, signal ? { signal } : undefined);
    return true;
  } catch {
    return false;
  }
}

async function inspectDirectHubSkill(
  store: IpfsStore,
  label: string,
  cid: string,
  signal?: AbortSignal,
) {
  let bundle: Awaited<ReturnType<typeof openBundle>>;
  try {
    bundle = await openBundle(CID.parse(cid), {
      resolveCid: (key, req) =>
        store.block.get(
          key.toString(),
          req.signal ? { signal: req.signal } : signal ? { signal } : undefined,
        ),
      ...(signal ? { signal } : {}),
    });
  } catch (cause) {
    if (cause instanceof HostError) throw cause;
    throw new HostError(
      `${label} must directly reference an exact Skill type Bundle, not an Artifact or another content type.`,
    );
  }
  if (bundle.schemaKey !== skillSchema.cid.toString()) {
    throw new HostError(
      `${label} must directly reference an exact Skill type Bundle, not an Artifact or another content type.`,
    );
  }
  return inspectSkillBundle(bundle);
}

// ---- Typed Hub catalog readers ----

export async function listHubTemplates(
  session: VerifiedHubCatalogSession,
  selector?: string,
  signal?: AbortSignal,
): Promise<HubTemplateEntry[]> {
  signal?.throwIfAborted();
  const templatePath = session.paths.templatePath;

  const inspectOne = async (
    sel: string,
    targetCid: CID,
  ): Promise<HubTemplateEntry> => {
    signal?.throwIfAborted();
    const cidStr = targetCid.toV1().toString();
    const name = formalName(`${templatePath}/${sel}`);
    const details = await inspectTemplate(session.store, cidStr);
    return {
      swarm: session.entry.url,
      alias: session.entry.alias,
      templatePath,
      metaCid: session.fsRootCid.toString(),
      headCid: session.headCid,
      seq: session.seq,
      name,
      selector: sel,
      reference: formatNameReference(session.entry.alias, name),
      targetCid: cidStr,
      ...details,
      ...(session.source === "offline-cache" ? { offline: true as const } : {}),
    };
  };

  if (selector !== undefined) {
    const sel = templateName(selector);
    const fullPath = formalName(`${templatePath}/${sel}`);
    const target = await resolveUnixfsPath(
      session.store,
      session.fsRootCid,
      fullPath,
    );
    if (!target) {
      throw new HostError(
        `Template Name "${fullPath}" was not found.`,
        1,
        "NOT_FOUND",
        "state",
      );
    }
    return [await inspectOne(sel, target)];
  }

  const templateDir = await resolveUnixfsPath(
    session.store,
    session.fsRootCid,
    templatePath,
  );
  if (!templateDir) {
    return [];
  }

  const walked = await walkUnixfsNames(session.store, templateDir, {
    stopAtBundle: true,
  });
  if (walked.skippedSubtrees > 0) {
    throw new HostError(
      `Template catalog under "${templatePath}" has incomplete cached DAG blocks; refresh online and retry.`,
      1,
      "HUB_UNAVAILABLE",
      "hub",
    );
  }
  if (session.prefetchBlocks && walked.entries.length > 0) {
    await session.prefetchBlocks(
      walked.entries.map((entry) => CID.parse(entry.targetCid)),
      signal ? { signal } : undefined,
    );
  }

  const items: HubTemplateEntry[] = [];
  for (const entry of walked.entries) {
    const sel = templateName(entry.name);
    items.push(await inspectOne(sel, CID.parse(entry.targetCid)));
  }
  items.sort((left, right) => left.selector.localeCompare(right.selector));
  return items;
}

export async function showHubTemplate(
  session: VerifiedHubCatalogSession,
  selector: string,
  includeTree: boolean,
  signal?: AbortSignal,
): Promise<{
  readonly item: HubTemplateEntry;
  readonly tree?: Awaited<ReturnType<typeof templateOutputTree>>;
  readonly alias: string;
}> {
  const [item] = await listHubTemplates(session, selector, signal);
  const tree = includeTree
    ? await templateOutputTree(session.store, item!.templateCid)
    : undefined;
  return {
    item: item!,
    ...(tree !== undefined ? { tree } : {}),
    alias: session.entry.alias,
  };
}

export async function resolveHubTemplateSelector(
  session: VerifiedHubCatalogSession,
  selector: string,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const normalizedSelector = formalName(selector);
  const prefix = `${session.paths.templatePath}/`;
  const fullPath = normalizedSelector.startsWith(prefix)
    ? normalizedSelector
    : formalName(`${prefix}${normalizedSelector}`);
  const target = await resolveUnixfsPath(
    session.store,
    session.fsRootCid,
    fullPath,
  );
  if (!target) {
    throw new HostError(
      `Template Name "${fullPath}" was not found.`,
      1,
      "NOT_FOUND",
      "state",
    );
  }
  return target.toV1().toString();
}

export async function listHubGlobalSkills(
  session: VerifiedHubCatalogSession,
  requested: readonly string[] = [],
  signal?: AbortSignal,
): Promise<SharedSkill[]> {
  signal?.throwIfAborted();
  const globalDir = `${session.paths.skillPath}/global`;
  const dirCid = await resolveUnixfsPath(
    session.store,
    session.fsRootCid,
    globalDir,
  );
  const result: SharedSkill[] = [];
  if (dirCid) {
    const links = await listUnixfsDirectoryLinks(session.store, dirCid);
    const sortedNames = [...links.keys()].sort((left, right) =>
      left.localeCompare(right),
    );
    if (session.prefetchBlocks && sortedNames.length > 0) {
      await session.prefetchBlocks(
        sortedNames.map((leaf) => links.get(leaf)!.cid),
        signal ? { signal } : undefined,
      );
    }
    const identities = new Set<string>();
    for (const leaf of sortedNames) {
      signal?.throwIfAborted();
      const name = `${globalDir}/${leaf}`;
      const cid = links.get(leaf)!.cid.toV1().toString();
      const metadata = await inspectDirectHubSkill(
        session.store,
        `Name "${name}"`,
        cid,
        signal,
      );
      if (identities.has(metadata.name)) {
        throw new HostError(
          `Duplicate Skill installation name "${metadata.name}" in this Swarm.`,
        );
      }
      identities.add(metadata.name);
      result.push({
        name,
        cid,
        identity: metadata.name,
        description: metadata.description,
      });
    }
  }

  const missing = requested.filter(
    (reference) =>
      !result.some(
        (skill) => skill.name === reference || skill.identity === reference,
      ),
  );
  if (missing.length > 0) {
    throw new HostError(
      `Skill identities or shared Names not found under ${globalDir}: ${missing.join(", ")}.`,
    );
  }
  return result;
}

export async function listHubTypeSkills(
  session: VerifiedHubCatalogSession,
  signal?: AbortSignal,
): Promise<TypeSkillAssociation[]> {
  signal?.throwIfAborted();
  const typesDir = `${session.paths.skillPath}/types`;
  const dirCid = await resolveUnixfsPath(
    session.store,
    session.fsRootCid,
    typesDir,
  );
  if (!dirCid) {
    return [];
  }
  const links = await listUnixfsDirectoryLinks(session.store, dirCid);
  const sortedLeaves = [...links.keys()].sort((left, right) =>
    left.localeCompare(right),
  );
  if (session.prefetchBlocks && sortedLeaves.length > 0) {
    await session.prefetchBlocks(
      sortedLeaves.map((leaf) => links.get(leaf)!.cid),
      signal ? { signal } : undefined,
    );
  }
  const result: TypeSkillAssociation[] = [];
  for (const leaf of sortedLeaves) {
    signal?.throwIfAborted();
    const name = `${typesDir}/${leaf}`;
    let canonicalSchema: string;
    try {
      canonicalSchema = exactCid(leaf, true);
    } catch {
      throw new HostError(
        `Type Skill Name "${name}" must use a canonical schema CID.`,
      );
    }
    if (canonicalSchema !== leaf) {
      throw new HostError(
        `Type Skill Name "${name}" must use a canonical schema CID.`,
      );
    }
    const cid = links.get(leaf)!.cid.toV1().toString();
    const metadata = await inspectDirectHubSkill(
      session.store,
      `Type Skill Name "${name}"`,
      cid,
      signal,
    );
    result.push({
      schemaCid: canonicalSchema,
      name,
      cid,
      identity: metadata.name,
      description: metadata.description,
    });
  }
  return result;
}

export async function resolveHubTypeSkill(
  session: VerifiedHubCatalogSession,
  schemaCid: string,
  signal?: AbortSignal,
): Promise<TypeSkillAssociation | undefined> {
  signal?.throwIfAborted();
  const canonicalSchema = exactCid(schemaCid, true);
  const name = `${session.paths.skillPath}/types/${canonicalSchema}`;
  const target = await resolveUnixfsPath(
    session.store,
    session.fsRootCid,
    name,
  );
  if (!target) {
    return undefined;
  }
  const cid = target.toV1().toString();
  const metadata = await inspectDirectHubSkill(
    session.store,
    `Type Skill Name "${name}"`,
    cid,
    signal,
  );
  return {
    schemaCid: canonicalSchema,
    name,
    cid,
    identity: metadata.name,
    description: metadata.description,
  };
}

// ---- Typed Hub catalog writers ----

export async function setHubTemplate(
  runner: HubCatalogSessionRunner,
  params: {
    readonly ref: string;
    readonly selector: string;
    readonly source: string;
    readonly expect?: string;
    readonly sourceStore: IpfsStore;
    readonly state: State;
    readonly signal?: AbortSignal;
    readonly diagnostic?: (text: string) => void;
  },
): Promise<HubTemplateSetResult> {
  params.signal?.throwIfAborted();
  const sel = templateName(params.selector);
  const expectCid =
    params.expect !== undefined ? exactCid(params.expect) : undefined;

  let exactInputCid: string | undefined;
  try {
    exactInputCid = exactCid(CID.parse(params.source).toString());
  } catch {
    exactInputCid = undefined;
  }

  let owner: Ownership | undefined;
  let recoveryRequired = false;
  const canCreateOwnership =
    typeof params.sourceStore.registerOwnerAsync === "function" &&
    typeof params.state.saveHold === "function";
  const sessionId = `hub-template-pub:${randomUUID()}`;

  try {
    let contentCid: string;
    let inSourceStore: boolean;
    let prevalidatedDetails:
      Awaited<ReturnType<typeof inspectTemplate>> | undefined;

    if (
      exactInputCid &&
      !(await storeHasBlock(params.sourceStore, exactInputCid, params.signal))
    ) {
      contentCid = exactInputCid;
      inSourceStore = false;
    } else {
      if (canCreateOwnership) {
        owner = await Ownership.create(
          params.state,
          params.sourceStore,
          sessionId,
          sessionId,
        );
      }
      const operation = owner
        ? {
            owner,
            session: sessionId,
            ...(params.signal ? { signal: params.signal } : {}),
            recoveryRequired: false,
          }
        : undefined;
      contentCid = await templatePublicationSource(
        params.source,
        params.sourceStore,
        operation,
      );
      if (operation?.recoveryRequired) {
        recoveryRequired = true;
      }
      params.signal?.throwIfAborted();
      prevalidatedDetails = await inspectTemplate(
        params.sourceStore,
        contentCid,
      );
      inSourceStore = true;
    }

    return await runner.withVerifiedHubWriteSession(
      params.ref,
      params.signal,
      async (writeSession) => {
        params.signal?.throwIfAborted();
        const details =
          prevalidatedDetails ??
          (await inspectTemplate(writeSession.store, contentCid));
        const targetPath = formalName(
          `${writeSession.paths.templatePath}/${sel}`,
        );
        const existingCid =
          (
            await resolveUnixfsPath(
              writeSession.store,
              writeSession.fsRootCid,
              targetPath,
            )
          )
            ?.toV1()
            .toString() ?? null;

        const plan = planHubTemplateSet({
          templatePath: writeSession.paths.templatePath,
          selector: sel,
          contentCid,
          existingCid,
          ...(expectCid !== undefined ? { expectCid } : {}),
          headCid: writeSession.headCid,
        });

        if (inSourceStore) {
          await writeSession.uploadDag(
            params.sourceStore,
            contentCid,
            params.signal,
          );
          params.signal?.throwIfAborted();
        }

        const idempotencyKey = randomUUID();
        const receipt = await writeSession.mutateFs([plan.op], idempotencyKey);
        await writeSession
          .refreshAfterMutation(params.signal)
          .catch((cause) => {
            params.diagnostic?.(
              `Template published on Hub (${receipt.headCid}), but cache refresh failed: ${message(cause)}.`,
            );
          });

        return {
          swarm: writeSession.entry.url,
          alias: writeSession.entry.alias,
          templatePath: writeSession.paths.templatePath,
          metaCid: writeSession.fsRootCid.toString(),
          headCid: receipt.headCid,
          seq: receipt.seq,
          name: plan.name,
          selector: sel,
          reference: formatNameReference(writeSession.entry.alias, plan.name),
          targetCid: contentCid,
          ...details,
        };
      },
    );
  } finally {
    if (owner) {
      if (recoveryRequired) {
        const hold = params.state.hold(owner.owner);
        if (hold) params.state.saveHold({ ...hold, pid: null });
      } else {
        await owner.release().catch(() => {});
      }
    }
  }
}

export async function removeHubTemplate(
  runner: HubCatalogSessionRunner,
  params: {
    readonly ref: string;
    readonly selector: string;
    readonly expect: string;
    readonly signal?: AbortSignal;
    readonly diagnostic?: (text: string) => void;
  },
): Promise<HubTemplateRemoveResult> {
  params.signal?.throwIfAborted();
  const sel = templateName(params.selector);
  const expectCid = exactCid(params.expect);

  return await runner.withVerifiedHubWriteSession(
    params.ref,
    params.signal,
    async (writeSession) => {
      params.signal?.throwIfAborted();
      const targetPath = formalName(
        `${writeSession.paths.templatePath}/${sel}`,
      );
      const existingCid =
        (
          await resolveUnixfsPath(
            writeSession.store,
            writeSession.fsRootCid,
            targetPath,
          )
        )
          ?.toV1()
          .toString() ?? null;

      const plan = planHubTemplateRemove({
        templatePath: writeSession.paths.templatePath,
        selector: sel,
        existingCid,
        expectCid,
        headCid: writeSession.headCid,
      });

      const idempotencyKey = randomUUID();
      const receipt = await writeSession.mutateFs([plan.op], idempotencyKey);
      await writeSession.refreshAfterMutation(params.signal).catch((cause) => {
        params.diagnostic?.(
          `Template removed on Hub (${receipt.headCid}), but cache refresh failed: ${message(cause)}.`,
        );
      });

      return {
        swarm: writeSession.entry.url,
        alias: writeSession.entry.alias,
        templatePath: writeSession.paths.templatePath,
        metaCid: writeSession.fsRootCid.toString(),
        headCid: receipt.headCid,
        seq: receipt.seq,
        selector: sel,
        name: plan.name,
        reference: formatNameReference(writeSession.entry.alias, plan.name),
        targetCid: existingCid!,
      };
    },
  );
}

export async function setHubSkill(
  runner: HubCatalogSessionRunner,
  params: {
    readonly ref: string;
    readonly skillCid: string;
    readonly global: boolean;
    readonly types: readonly string[];
    readonly replace: boolean;
    readonly sourceStore?: IpfsStore;
    readonly signal?: AbortSignal;
    readonly diagnostic?: (text: string) => void;
  },
): Promise<HubSkillSetResult> {
  params.signal?.throwIfAborted();
  if (!params.global && params.types.length === 0) {
    syntax("skills set requires --global and/or at least one --type SCHEMA.");
  }
  const skillCid = exactCid(params.skillCid);
  const canonicalTypes = canonicalizeSkillTypes(params.types);

  const inSourceStore =
    params.sourceStore !== undefined &&
    (await storeHasBlock(params.sourceStore, skillCid, params.signal));

  const prevalidatedMeta = inSourceStore
    ? await inspectDirectHubSkill(
        params.sourceStore,
        `Skill target ${skillCid}`,
        skillCid,
        params.signal,
      )
    : undefined;

  return await runner.withVerifiedHubWriteSession(
    params.ref,
    params.signal,
    async (writeSession) => {
      params.signal?.throwIfAborted();
      const metadata =
        prevalidatedMeta ??
        (await inspectDirectHubSkill(
          writeSession.store,
          `Skill target ${skillCid}`,
          skillCid,
          params.signal,
        ));

      const targetPaths: string[] = [];
      if (params.global) {
        targetPaths.push(
          assertWritableHubCatalogPath(
            `${writeSession.paths.skillPath}/global/${metadata.name}`,
          ),
        );
      }
      for (const schemaCid of canonicalTypes) {
        targetPaths.push(
          assertWritableHubCatalogPath(
            `${writeSession.paths.skillPath}/types/${schemaCid}`,
          ),
        );
      }

      const existingByPath = new Map<string, string | null>();
      for (const targetPath of targetPaths) {
        const found = await resolveUnixfsPath(
          writeSession.store,
          writeSession.fsRootCid,
          targetPath,
        );
        existingByPath.set(targetPath, found ? found.toV1().toString() : null);
      }

      const plan = planHubSkillSet({
        skillPath: writeSession.paths.skillPath,
        skillCid,
        identity: metadata.name,
        global: params.global,
        types: canonicalTypes,
        replace: params.replace,
        existingByPath,
        headCid: writeSession.headCid,
      });

      if (plan.kind === "noop") {
        return {
          swarm: writeSession.entry.url,
          alias: writeSession.entry.alias,
          skillPath: writeSession.paths.skillPath,
          cid: skillCid,
          identity: metadata.name,
          description: metadata.description,
          headCid: writeSession.headCid,
          seq: writeSession.seq,
          changed: false,
          targets: plan.targets,
        };
      }

      if (inSourceStore) {
        await writeSession.uploadDag(
          params.sourceStore,
          skillCid,
          params.signal,
        );
        params.signal?.throwIfAborted();
      }

      const idempotencyKey = randomUUID();
      const receipt = await writeSession.mutateFs(plan.ops, idempotencyKey);
      await writeSession.refreshAfterMutation(params.signal).catch((cause) => {
        params.diagnostic?.(
          `Skill updated on Hub (${receipt.headCid}), but cache refresh failed: ${message(cause)}.`,
        );
      });

      return {
        swarm: writeSession.entry.url,
        alias: writeSession.entry.alias,
        skillPath: writeSession.paths.skillPath,
        cid: skillCid,
        identity: metadata.name,
        description: metadata.description,
        headCid: receipt.headCid,
        seq: receipt.seq,
        changed: true,
        targets: plan.targets,
      };
    },
  );
}

export async function removeHubSkill(
  runner: HubCatalogSessionRunner,
  params: {
    readonly ref: string;
    readonly globalName?: string;
    readonly types: readonly string[];
    readonly signal?: AbortSignal;
    readonly diagnostic?: (text: string) => void;
  },
): Promise<HubSkillRemoveResult> {
  params.signal?.throwIfAborted();
  if (params.globalName === undefined && params.types.length === 0) {
    syntax(
      "skills remove requires --global NAME and/or at least one --type SCHEMA.",
    );
  }
  const globalName =
    params.globalName !== undefined
      ? validateHubGlobalSkillName(params.globalName)
      : undefined;
  const canonicalTypes = canonicalizeSkillTypes(params.types);

  return await runner.withVerifiedHubWriteSession(
    params.ref,
    params.signal,
    async (writeSession) => {
      params.signal?.throwIfAborted();
      const targetPaths: string[] = [];
      if (globalName !== undefined) {
        targetPaths.push(
          assertWritableHubCatalogPath(
            `${writeSession.paths.skillPath}/global/${globalName}`,
          ),
        );
      }
      for (const schemaCid of canonicalTypes) {
        targetPaths.push(
          assertWritableHubCatalogPath(
            `${writeSession.paths.skillPath}/types/${schemaCid}`,
          ),
        );
      }

      const existingByPath = new Map<string, string | null>();
      for (const targetPath of targetPaths) {
        const found = await resolveUnixfsPath(
          writeSession.store,
          writeSession.fsRootCid,
          targetPath,
        );
        existingByPath.set(targetPath, found ? found.toV1().toString() : null);
      }

      const plan = planHubSkillRemove({
        skillPath: writeSession.paths.skillPath,
        ...(globalName !== undefined ? { globalName } : {}),
        types: canonicalTypes,
        existingByPath,
      });

      const idempotencyKey = randomUUID();
      const receipt = await writeSession.mutateFs(plan.ops, idempotencyKey);
      await writeSession.refreshAfterMutation(params.signal).catch((cause) => {
        params.diagnostic?.(
          `Skill removed on Hub (${receipt.headCid}), but cache refresh failed: ${message(cause)}.`,
        );
      });

      return {
        swarm: writeSession.entry.url,
        alias: writeSession.entry.alias,
        skillPath: writeSession.paths.skillPath,
        headCid: receipt.headCid,
        seq: receipt.seq,
        changed: true,
        removed: plan.removed,
      };
    },
  );
}
