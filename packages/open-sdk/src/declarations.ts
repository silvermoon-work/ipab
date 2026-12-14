import {
  encodeSchema,
  type BundleManifest,
  type BundleType,
} from "@ipab/bundle/data";
import { normalizeAssetPath, normalizeAssetRoot } from "@ipab/mcp-apps-sdk";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
export { ImageContentSchema } from "@modelcontextprotocol/sdk/types.js";
export type {
  CallToolResult,
  ImageContent,
} from "@modelcontextprotocol/sdk/types.js";

/** Alias for exact Bundle Type definition from @ipab/bundle/data. */
export type BundleTypeDefinition = BundleType;

/** A synchronous runtime validator; Zod schemas satisfy this contract. */
export interface SchemaParser<T> {
  parse(value: unknown): T;
}

export interface OpenBundleReader {
  readonly cid: string;
  readonly typeCid: string;
  readonly type: BundleType;
  readonly manifest: BundleManifest;
  readonly files: readonly string[];
  readFile(
    path: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ReadableStream<Uint8Array>>;
}

export type OpenFilePatch = Readonly<Record<string, Uint8Array>>;

export interface OpenSavePatch {
  readonly files: OpenFilePatch;
  /** Explicit Bundle-relative path to set as manifest.preview on first-time attachment. */
  readonly previewPath?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isOpenSavePatch(value: unknown): value is OpenSavePatch {
  if (!isPlainRecord(value) || !Object.hasOwn(value, "files")) {
    return false;
  }
  if (!isPlainRecord(value.files)) {
    return false;
  }
  for (const key of Object.keys(value)) {
    if (key !== "files" && key !== "previewPath") {
      return false;
    }
  }
  if (
    Object.hasOwn(value, "previewPath") &&
    value.previewPath !== undefined &&
    typeof value.previewPath !== "string"
  ) {
    return false;
  }
  for (const entry of Object.values(value.files)) {
    if (!(entry instanceof Uint8Array)) {
      return false;
    }
  }
  return true;
}

export interface OpenOperationOptions {
  readonly signal?: AbortSignal;
}

/** 1. Read-only Codec: one-way conversion from a DAG Bundle to an in-memory Model. */
export interface ViewerCodec<Model> {
  /** Exact Bundle Type Schema definition (used for exact matching and supportedTypes). */
  readonly type: BundleTypeDefinition;
  load(
    bundle: OpenBundleReader,
    ctx: { readonly signal?: AbortSignal },
  ): Promise<Model> | Model;
}

/** 1b. Bidirectional Codec: extends ViewerCodec with optional save serialization. */
export interface BundleCodec<
  Model,
  SaveResult extends OpenFilePatch | OpenSavePatch = OpenFilePatch,
> extends ViewerCodec<Model> {
  /** Omit for read-only formats. */
  save?(
    model: Readonly<Model>,
    ctx: { readonly bundle: OpenBundleReader; readonly signal?: AbortSignal },
  ): Promise<SaveResult> | SaveResult;
}

/** Captured with the query's model inside the session's serial execution slot. */
export interface OpenQueryContext {
  readonly signal?: AbortSignal;
  /** Host-managed session identity; null for hosts that do not supply it. */
  readonly sessionId: string | null;
  /** Authoritative model revision, not a save counter or confirmed Bundle identity. */
  readonly revision: number;
}

/** 2. Query: read-only content slice / projection (never mutates Model; available in Viewer and Editor sessions). */
export interface ViewerQuery<Model, Input = unknown> {
  readonly description: string;
  readonly input: SchemaParser<Input>;
  /** Optional interactive view URI to open in an MCP Host. */
  readonly viewUri?: `ui://${string}`;
  execute(
    model: Readonly<Model>,
    input: Input,
    ctx: OpenQueryContext,
  ): Promise<CallToolResult> | CallToolResult;
}

/** Editor Query: isomorphic to ViewerQuery. */
export type EditorQuery<Model, Input = unknown> = ViewerQuery<Model, Input>;

export interface OperatorApplyResult<Model> {
  readonly model: Model;
  readonly result?: CallToolResult;
}

/** 3. Operator: pure write state transition Prev -> Next (only exposed in writable Editor sessions). */
export interface EditorOperator<Model, Input = unknown> {
  readonly description: string;
  readonly input: SchemaParser<Input>;
  apply(
    prev: Readonly<Model>,
    input: Input,
    ctx: { readonly signal?: AbortSignal },
  ): Promise<OperatorApplyResult<Model>> | OperatorApplyResult<Model>;
}

/** 4. View declaration (Node side): declares an offline self-contained frontend entry asset. */
export interface ViewerViewDeclaration {
  readonly resourceUri: `ui://${string}`;
  readonly name: string;
  readonly description?: string;
  /** Optional static asset root subdirectory under "resources/" (defaults to "resources/mcp"). */
  readonly assetRoot?: string;
  /** Path inside the App Bundle to the self-contained HTML entry (e.g. "resources/mcp/viewer.html"). */
  readonly entry: string;
}

export type EditorViewDeclaration = ViewerViewDeclaration;

/** Minimal read-only Viewer definition. */
export interface ViewerDefinition<Model> {
  readonly name: string;
  readonly version: string;
  /** Optional default static asset root subdirectory under "resources/" for views. */
  readonly assetRoot?: string;
  /** In-memory model runtime validator. */
  readonly model: SchemaParser<Model>;
  /** One or more exact read-only Bundle codecs sharing the same in-memory Model. */
  readonly codecs: readonly [ViewerCodec<Model>, ...ViewerCodec<Model>[]];
  /** Read-only queries / projections (registered with readOnlyHint: true). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly queries?: Readonly<Record<string, ViewerQuery<Model, any>>>;
  /** Optional interactive views (omit for headless / agent-only viewers). */
  readonly views?: readonly ViewerViewDeclaration[];
}

/** Minimal Editor definition. */
export interface EditorDefinition<Model> {
  readonly name: string;
  readonly version: string;
  /** Optional default static asset root subdirectory under "resources/" for views. */
  readonly assetRoot?: string;
  /** In-memory model runtime validator. */
  readonly model: SchemaParser<Model>;
  /** One or more exact Bundle codecs sharing the same in-memory Model. */
  readonly codecs: readonly [
    BundleCodec<Model, OpenFilePatch | OpenSavePatch>,
    ...BundleCodec<Model, OpenFilePatch | OpenSavePatch>[],
  ];
  /** Read-only queries / projections (registered with readOnlyHint: true). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly queries?: Readonly<Record<string, EditorQuery<Model, any>>>;
  /** Write operators (serialized through the session queue; only exposed when writable). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly operators?: Readonly<Record<string, EditorOperator<Model, any>>>;
  /** Optional interactive views (omit for headless / agent-only editors). */
  readonly views?: readonly EditorViewDeclaration[];
}

const RESERVED_TOOL_NAMES = new Set([
  "session_state",
  "save",
  "close",
  "session_suspend",
  "restore_draft",
  "discard_draft",
]);

function validateUiResourceUri(uri: string): void {
  if (!uri.startsWith("ui://")) {
    throw new Error(
      `Invalid view resourceUri "${uri}": must start with "ui://"`,
    );
  }
  if (/\s/.test(uri)) {
    throw new Error(
      `Invalid view resourceUri "${uri}": must not contain whitespace`,
    );
  }
  const rest = uri.slice("ui://".length);
  if (!rest || rest.startsWith("/")) {
    throw new Error(
      `Invalid view resourceUri "${uri}": must include a non-empty host/path after "ui://"`,
    );
  }
}

function validateViews(
  views: readonly ViewerViewDeclaration[] | undefined,
  label: "Viewer" | "Editor",
  normalizedAppAssetRoot: string | undefined,
): {
  readonly viewUris: Set<string>;
  readonly frozenViews: readonly ViewerViewDeclaration[];
} {
  const viewNames = new Set<string>();
  const viewUris = new Set<string>();
  const frozenViews: ViewerViewDeclaration[] = [];

  if (views) {
    for (const view of views) {
      if (!view.name.trim()) {
        throw new Error(`${label} view name must not be empty`);
      }
      if (!view.entry.trim()) {
        throw new Error(`${label} view "${view.name}" entry must not be empty`);
      }
      validateUiResourceUri(view.resourceUri);
      if (viewNames.has(view.name)) {
        throw new Error(
          `Duplicate ${label.toLowerCase()} view name: ${view.name}`,
        );
      }
      if (viewUris.has(view.resourceUri)) {
        throw new Error(
          `Duplicate ${label.toLowerCase()} view resourceUri: ${view.resourceUri}`,
        );
      }
      const normalizedViewAssetRoot =
        view.assetRoot !== undefined
          ? normalizeAssetRoot(view.assetRoot)
          : undefined;
      const effectiveAssetRoot =
        normalizedViewAssetRoot ?? normalizedAppAssetRoot;
      if (effectiveAssetRoot !== undefined) {
        const normalizedEntry = normalizeAssetPath(view.entry);
        if (
          normalizedEntry.startsWith("resources/") &&
          !normalizedEntry.startsWith(`${effectiveAssetRoot}/`)
        ) {
          throw new Error(
            `${label} view "${view.name}" entry "${normalizedEntry}" must be inside assetRoot "${effectiveAssetRoot}/".`,
          );
        }
      }
      viewNames.add(view.name);
      viewUris.add(view.resourceUri);
      frozenViews.push(
        Object.freeze({
          ...view,
          ...(normalizedViewAssetRoot !== undefined
            ? { assetRoot: normalizedViewAssetRoot }
            : {}),
        }),
      );
    }
  }

  return { viewUris, frozenViews };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyViewerQuery<Model> = ViewerQuery<Model, any>;

function validateQueries<Model>(
  queries: Readonly<Record<string, AnyViewerQuery<Model>>> | undefined,
  viewUris: ReadonlySet<string>,
  label: "Viewer" | "Editor",
): {
  readonly usedToolNames: Set<string>;
  readonly frozenQueries: Readonly<Record<string, AnyViewerQuery<Model>>>;
} {
  const usedToolNames = new Set<string>();
  const frozenQueries: Record<string, AnyViewerQuery<Model>> = {};
  if (queries) {
    const queryEntries = Object.entries(queries) as [
      string,
      ViewerQuery<Model>,
    ][];
    for (const [name, query] of queryEntries) {
      if (!name.trim()) {
        throw new Error(`${label} query name must not be empty`);
      }
      if (RESERVED_TOOL_NAMES.has(name)) {
        throw new Error(
          `${label} query name "${name}" is reserved by open-sdk`,
        );
      }
      if (query.viewUri !== undefined) {
        validateUiResourceUri(query.viewUri);
        if (!viewUris.has(query.viewUri)) {
          throw new Error(
            `${label} query "${name}" references undeclared viewUri: ${query.viewUri}`,
          );
        }
      }
      usedToolNames.add(name);
      frozenQueries[name] = Object.freeze({ ...query });
    }
  }
  return { usedToolNames, frozenQueries };
}

export function defineViewer<
  Model,
  QueryInputs extends Readonly<Record<string, unknown>> = Record<never, never>,
>(definition: {
  readonly name: string;
  readonly version: string;
  readonly assetRoot?: string;
  readonly model: SchemaParser<Model>;
  readonly codecs: readonly [
    ViewerCodec<NoInfer<Model>>,
    ...ViewerCodec<NoInfer<Model>>[],
  ];
  readonly queries?: {
    readonly [K in keyof QueryInputs]: ViewerQuery<
      NoInfer<Model>,
      QueryInputs[K]
    >;
  };
  readonly views?: readonly ViewerViewDeclaration[];
}): ViewerDefinition<Model> {
  if (!definition.name.trim()) {
    throw new Error("Viewer name must not be empty");
  }
  if (!definition.version.trim()) {
    throw new Error("Viewer version must not be empty");
  }
  if (definition.codecs.length === 0) {
    throw new Error("Viewer must declare at least one codec");
  }

  const normalizedAppAssetRoot =
    definition.assetRoot !== undefined
      ? normalizeAssetRoot(definition.assetRoot)
      : undefined;

  const frozenCodecs = definition.codecs.map((codec) =>
    Object.freeze({
      type: structuredClone(codec.type),
      load: codec.load.bind(codec),
    }),
  ) as unknown as readonly [ViewerCodec<Model>, ...ViewerCodec<Model>[]];

  const { viewUris, frozenViews } = validateViews(
    definition.views,
    "Viewer",
    normalizedAppAssetRoot,
  );
  const { frozenQueries } = validateQueries(
    definition.queries,
    viewUris,
    "Viewer",
  );

  return Object.freeze({
    name: definition.name,
    version: definition.version,
    ...(normalizedAppAssetRoot !== undefined
      ? { assetRoot: normalizedAppAssetRoot }
      : {}),
    model: definition.model,
    codecs: Object.freeze(frozenCodecs),
    ...(definition.queries ? { queries: Object.freeze(frozenQueries) } : {}),
    ...(definition.views ? { views: Object.freeze(frozenViews) } : {}),
  });
}

export function defineEditor<
  Model,
  QueryInputs extends Readonly<Record<string, unknown>> = Record<never, never>,
  OperatorInputs extends Readonly<Record<string, unknown>> = Record<
    never,
    never
  >,
>(definition: {
  readonly name: string;
  readonly version: string;
  readonly assetRoot?: string;
  readonly model: SchemaParser<Model>;
  readonly codecs: readonly [
    BundleCodec<NoInfer<Model>, OpenFilePatch | OpenSavePatch>,
    ...BundleCodec<NoInfer<Model>, OpenFilePatch | OpenSavePatch>[],
  ];
  readonly queries?: {
    readonly [K in keyof QueryInputs]: EditorQuery<
      NoInfer<Model>,
      QueryInputs[K]
    >;
  };
  readonly operators?: {
    readonly [K in keyof OperatorInputs]: EditorOperator<
      NoInfer<Model>,
      OperatorInputs[K]
    >;
  };
  readonly views?: readonly EditorViewDeclaration[];
}): EditorDefinition<Model> {
  if (!definition.name.trim()) {
    throw new Error("Editor name must not be empty");
  }
  if (!definition.version.trim()) {
    throw new Error("Editor version must not be empty");
  }
  if (definition.codecs.length === 0) {
    throw new Error("Editor must declare at least one codec");
  }

  const normalizedAppAssetRoot =
    definition.assetRoot !== undefined
      ? normalizeAssetRoot(definition.assetRoot)
      : undefined;

  const frozenCodecs = definition.codecs.map((codec) =>
    Object.freeze({
      type: structuredClone(codec.type),
      load: codec.load.bind(codec),
      ...(codec.save ? { save: codec.save.bind(codec) } : {}),
    }),
  ) as unknown as readonly [
    BundleCodec<Model, OpenFilePatch | OpenSavePatch>,
    ...BundleCodec<Model, OpenFilePatch | OpenSavePatch>[],
  ];

  const { viewUris, frozenViews } = validateViews(
    definition.views,
    "Editor",
    normalizedAppAssetRoot,
  );
  const { usedToolNames, frozenQueries } = validateQueries(
    definition.queries,
    viewUris,
    "Editor",
  );

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const frozenOperators: Record<string, EditorOperator<Model, any>> = {};
  if (definition.operators) {
    const operatorEntries = Object.entries(definition.operators) as [
      string,
      EditorOperator<Model>,
    ][];
    for (const [name, operator] of operatorEntries) {
      if (!name.trim()) {
        throw new Error("Editor operator name must not be empty");
      }
      if (RESERVED_TOOL_NAMES.has(name)) {
        throw new Error(
          `Editor operator name "${name}" is reserved by open-sdk`,
        );
      }
      if (usedToolNames.has(name)) {
        throw new Error(
          `Editor operator name "${name}" collides with a query of the same name`,
        );
      }
      usedToolNames.add(name);
      frozenOperators[name] = Object.freeze({ ...operator });
    }
  }

  return Object.freeze({
    name: definition.name,
    version: definition.version,
    ...(normalizedAppAssetRoot !== undefined
      ? { assetRoot: normalizedAppAssetRoot }
      : {}),
    model: definition.model,
    codecs: Object.freeze(frozenCodecs),
    ...(definition.queries ? { queries: Object.freeze(frozenQueries) } : {}),
    ...(definition.operators
      ? { operators: Object.freeze(frozenOperators) }
      : {}),
    ...(definition.views ? { views: Object.freeze(frozenViews) } : {}),
  });
}

export interface SupportedOpenType {
  readonly typeCid: string;
  readonly type: BundleType;
}

/** Derive exact Bundle Type CIDs from a ViewerDefinition or EditorDefinition for prepareApp and session dispatch. */
export async function supportedTypes<Model>(
  definition: Pick<ViewerDefinition<Model>, "codecs">,
): Promise<readonly SupportedOpenType[]> {
  const seen = new Set<string>();
  const result: SupportedOpenType[] = [];
  for (const codec of definition.codecs) {
    const schema = await encodeSchema(codec.type);
    const typeCid = schema.cid.toString();
    if (seen.has(typeCid)) {
      throw new Error(`Duplicate exact type across editor codecs: ${typeCid}`);
    }
    seen.add(typeCid);
    result.push({ typeCid, type: structuredClone(schema.type) });
  }
  return result;
}
