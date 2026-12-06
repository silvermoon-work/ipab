import {
  encodeSchema,
  type BundleManifest,
  type BundleType,
} from "@ipab/bundle/data";
import type { RunWebAppOptions } from "@ipab/web-app-sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { OpenSession } from "./session.js";

export type OpenWebInterface = Pick<
  RunWebAppOptions,
  | "frontendRoot"
  | "handlers"
  | "readResource"
  | "renderFrontend"
  | "openBrowser"
>;

/** Name a shared parser instance for an editor's unified runtime model. */
export function defineModel<T>(parser: OpenParser<T>): OpenParser<T> {
  return parser;
}

/** A synchronous runtime validator; Zod schemas satisfy this contract. */
export interface OpenParser<T> {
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
    options?: { signal?: AbortSignal },
  ): Promise<ReadableStream<Uint8Array>>;
}
export type OpenFilePatch = Readonly<Record<string, Uint8Array>>;
export interface OpenOperationOptions {
  readonly signal?: AbortSignal;
}
export interface OpenActionContext<Model, Input> {
  /** Isolated draft: only successful write actions can commit its changes. */
  readonly model: Model;
  readonly input: Input;
  readonly signal?: AbortSignal;
}
export interface OpenAction {
  readonly kind: "read" | "write";
  readonly model: OpenParser<unknown>;
  readonly input: OpenParser<unknown>;
  readonly output: OpenParser<unknown>;
  execute(
    model: unknown,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<unknown>;
}
export interface Action<Model, Input, Output> extends OpenAction {
  readonly model: OpenParser<Model>;
  readonly input: OpenParser<Input>;
  readonly output: OpenParser<Output>;
}
export function defineAction<Model, Input, Output>(definition: {
  readonly kind: "read" | "write";
  readonly model: OpenParser<Model>;
  readonly input: OpenParser<Input>;
  readonly output: OpenParser<Output>;
  readonly run: (
    context: OpenActionContext<Model, Input>,
  ) => Output | Promise<Output>;
}): Action<Model, Input, Output> {
  return Object.freeze({
    kind: definition.kind,
    model: definition.model,
    input: definition.input,
    output: definition.output,
    async execute(model: unknown, input: unknown, signal?: AbortSignal) {
      return definition.run({
        model: model as Model,
        input: input as Input,
        ...(signal ? { signal } : {}),
      });
    },
  });
}
export interface OpenFormat {
  readonly type: BundleType;
  readonly model: OpenParser<unknown>;
  load(
    bundle: OpenBundleReader,
    options: OpenOperationOptions,
  ): Promise<unknown>;
  save?(
    model: unknown,
    options: OpenOperationOptions & { readonly bundle: OpenBundleReader },
  ): Promise<OpenFilePatch>;
}
export interface Format<Model> extends OpenFormat {
  readonly model: OpenParser<Model>;
}
export function defineFormat<Model>(definition: {
  readonly type: BundleType;
  readonly model: OpenParser<Model>;
  readonly load: (
    bundle: OpenBundleReader,
    options: OpenOperationOptions,
  ) => Model | Promise<Model>;
  readonly save?: (
    model: Model,
    options: OpenOperationOptions & { readonly bundle: OpenBundleReader },
  ) => OpenFilePatch | Promise<OpenFilePatch>;
}): Format<Model> {
  // Copy the full definition, not just its JSON Schema: MIME and absent schema matter.
  const type = structuredClone(definition.type);
  return Object.freeze({
    type,
    model: definition.model,
    async load(bundle: OpenBundleReader, options: OpenOperationOptions) {
      return definition.load(bundle, options);
    },
    ...(definition.save
      ? {
          async save(
            model: unknown,
            options: OpenOperationOptions & {
              readonly bundle: OpenBundleReader;
            },
          ) {
            return definition.save!(model as Model, options);
          },
        }
      : {}),
  });
}
export interface OpenEditor {
  readonly id: string;
  readonly model: OpenParser<unknown>;
  readonly formats: readonly OpenFormat[];
  readonly actions: Readonly<Record<string, OpenAction>>;
  readonly web?: (session: OpenSession) => OpenWebInterface;
  readonly mcp?: (session: OpenSession) => McpServer;
}
export interface Editor<
  Model,
  Actions extends Record<string, OpenAction>,
> extends OpenEditor {
  readonly model: OpenParser<Model>;
  readonly formats: readonly Format<Model>[];
  readonly actions: Readonly<Actions>;
}
export function defineEditor<
  Model,
  const Actions extends Record<string, OpenAction>,
>(definition: {
  readonly id: string;
  readonly model: OpenParser<Model>;
  readonly formats: readonly Format<NoInfer<Model>>[];
  readonly actions: Actions &
    Readonly<Record<string, Action<NoInfer<Model>, unknown, unknown>>>;
  readonly web?: (
    session: OpenSession<NoInfer<Model>, Actions>,
  ) => OpenWebInterface;
  readonly mcp?: (session: OpenSession<NoInfer<Model>, Actions>) => McpServer;
}): Editor<Model, Actions> {
  if (!definition.id.trim()) throw new Error("Editor id must not be empty");
  if (definition.formats.length === 0)
    throw new Error("Editor must declare at least one format");
  for (const format of definition.formats)
    if (format.model !== definition.model)
      throw new Error("Every editor format must use the same model parser");
  for (const action of Object.values(definition.actions))
    if (action.model !== definition.model)
      throw new Error("Every editor action must use the same model parser");
  return Object.freeze({
    id: definition.id,
    model: definition.model,
    formats: Object.freeze([...definition.formats]),
    actions: Object.freeze({ ...definition.actions }),
    ...(definition.web
      ? {
          web: (session: OpenSession) =>
            definition.web!(session as OpenSession<Model, Actions>),
        }
      : {}),
    ...(definition.mcp
      ? {
          mcp: (session: OpenSession) =>
            definition.mcp!(session as OpenSession<Model, Actions>),
        }
      : {}),
  });
}
export interface OpenAppDefinition<
  Editors extends readonly OpenEditor[] = readonly OpenEditor[],
> {
  readonly editors: Editors;
}
export function defineOpenApp<const Editors extends readonly OpenEditor[]>(
  definition: OpenAppDefinition<Editors>,
): OpenAppDefinition<Editors> {
  if (definition.editors.length === 0)
    throw new Error("Open app must declare at least one editor");
  const ids = new Set<string>();
  for (const editor of definition.editors) {
    if (ids.has(editor.id))
      throw new Error(`Duplicate editor id: ${editor.id}`);
    ids.add(editor.id);
  }
  return Object.freeze({
    editors: Object.freeze([...definition.editors]) as unknown as Editors,
  });
}
export interface SupportedOpenType {
  readonly typeCid: string;
  readonly type: BundleType;
}
/** The same exact-type registry is used at build time and session dispatch. */
export async function supportedTypes(
  app: OpenAppDefinition,
): Promise<readonly SupportedOpenType[]> {
  const seen = new Set<string>();
  const result: SupportedOpenType[] = [];
  for (const editor of app.editors) {
    for (const format of editor.formats) {
      const schema = await encodeSchema(format.type);
      const typeCid = schema.cid.toString();
      if (seen.has(typeCid))
        throw new Error(
          `Duplicate exact type across editor/formats: ${typeCid}`,
        );
      seen.add(typeCid);
      result.push({ typeCid, type: structuredClone(schema.type) });
    }
  }
  return result;
}
export type ActionInput<A extends OpenAction> = ReturnType<A["input"]["parse"]>;
export type ActionOutput<A extends OpenAction> = ReturnType<
  A["output"]["parse"]
>;
export type EditorModel<E extends OpenEditor> = ReturnType<E["model"]["parse"]>;
// Distribute across heterogeneous editor unions rather than intersecting action keys.
export type EditorActionName<E extends OpenEditor> = E extends OpenEditor
  ? keyof E["actions"] & string
  : never;
export type EditorAction<
  E extends OpenEditor,
  Name extends string,
> = E extends OpenEditor
  ? Name extends keyof E["actions"]
    ? E["actions"][Name]
    : never
  : never;
export type AppEditor<A extends OpenAppDefinition> = A["editors"][number];
export type AppModel<A extends OpenAppDefinition> = EditorModel<AppEditor<A>>;
export type AppActionName<A extends OpenAppDefinition> = EditorActionName<
  AppEditor<A>
>;
export type AppAction<
  A extends OpenAppDefinition,
  Name extends string,
> = EditorAction<AppEditor<A>, Name>;
export type AppActionInput<
  A extends OpenAppDefinition,
  Name extends AppActionName<A>,
> = ActionInput<AppAction<A, Name>>;
export type AppActionOutput<
  A extends OpenAppDefinition,
  Name extends AppActionName<A>,
> = ActionOutput<AppAction<A, Name>>;
