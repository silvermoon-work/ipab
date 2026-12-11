import { fileURLToPath } from "node:url";
import { openBundle } from "@ipab/bundle";
import {
  appDescription,
  appSchemaCid,
  builtinAppSchema,
} from "./app-definition.js";
import { builtinApps } from "./builtin-apps.js";
import {
  formatBuiltinAppUri,
  isBuiltinReference,
  parseBuiltinUri,
} from "./builtin-uri.js";
import { readCar } from "./authoring.js";
import { bytes } from "./space.js";
import { relativePath } from "./space-path.js";
import { readSupportedSchemas } from "./supported-schemas.js";
import { builtinTemplateSchema } from "./template-definition.js";

export interface BuiltinAppEntry {
  readonly name: string;
  readonly uri: string;
  readonly cid: string;
  readonly owner: string;
  readonly title: string;
  readonly schemaCid: string;
  readonly reserved?: boolean;
}

export interface BuiltinContentSnapshot {
  readonly apps: readonly BuiltinAppEntry[];
  readonly blocks: ReadonlyMap<string, Uint8Array>;
  readonly defaults: ReadonlyMap<string, string>;
  readonly appCids: ReadonlyMap<string, string>;
  readonly reservedAppNames: ReadonlySet<string>;
}

export async function loadBuiltinApps(
  entries: readonly { name: string; url: URL; reserved?: boolean }[],
): Promise<{
  apps: readonly BuiltinAppEntry[];
  blocks: ReadonlyMap<string, Uint8Array>;
  defaults: ReadonlyMap<string, string>;
  appCids: ReadonlyMap<string, string>;
  reservedAppNames: ReadonlySet<string>;
}> {
  const apps: BuiltinAppEntry[] = [];
  const blocks = new Map<string, Uint8Array>();
  const defaults = new Map<string, string>();
  const appCids = new Map<string, string>();
  const reservedAppNames = new Set<string>();
  const names = new Set<string>();
  for (const { name, url, reserved } of entries) {
    if (!/^[a-z][a-z0-9-]*$/.test(name) || names.has(name))
      throw new Error(`Invalid or duplicate built-in App name: ${name}.`);
    names.add(name);
    const car = await readCar(fileURLToPath(url), {});
    const bundle = await openBundle(car.root, { resolveCid: car.resolveCid });
    if (bundle.schemaKey !== appSchemaCid.toString())
      throw new Error(`Built-in ${name} is not an exact Node App Bundle.`);
    const description = appDescription(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          await bytes(await bundle.readFile(bundle.manifest.entry), 65536),
        ),
      ) as unknown,
    );
    const entry = relativePath(description.entry);
    if (!entry.startsWith("resources/") || !entry.endsWith(".cjs"))
      throw new Error(`Built-in ${name} has an invalid Node entry.`);
    await bytes(await bundle.readFile(entry), 8 * 1024 * 1024);
    const cid = car.root.toV1().toString();
    const uri = formatBuiltinAppUri(name);
    appCids.set(name, cid);
    if (reserved) reservedAppNames.add(name);
    if (description.supportedSchemas) {
      const path = relativePath(description.supportedSchemas);
      if (!path.startsWith("resources/") || path === entry)
        throw new Error(
          `Built-in ${name} has an invalid supportedSchemas path.`,
        );
      for (const schema of await readSupportedSchemas(
        await bundle.readFile(path),
      )) {
        if (defaults.has(schema))
          throw new Error(
            `Ambiguous built-in App default for Schema ${schema}.`,
          );
        defaults.set(schema, cid);
      }
    }
    apps.push({
      name,
      uri,
      cid,
      owner: uri,
      title: bundle.manifest.title,
      schemaCid: bundle.schemaKey,
      ...(reserved ? { reserved: true } : {}),
    });
    for (const [key, value] of car.blocks) blocks.set(key, value);
  }
  return { apps, blocks, defaults, appCids, reservedAppNames };
}

export function resolveReservedBuiltinApp(
  reference: string,
  builtins: Pick<BuiltinContentSnapshot, "appCids" | "reservedAppNames">,
): string | null {
  const normalized = reference.trim();
  if (!isBuiltinReference(normalized)) return null;
  const parsed = parseBuiltinUri(normalized);
  if (!parsed || parsed.kind !== "app") return null;
  if (!builtins.reservedAppNames.has(parsed.name)) return null;
  const cid = builtins.appCids.get(parsed.name);
  if (!cid) {
    throw new Error(
      `Built-in App "${parsed.name}" is missing or corrupted in this @ipab/cli installation.`,
    );
  }
  return cid;
}

async function loadBuiltins(): Promise<BuiltinContentSnapshot> {
  const apps = await loadBuiltinApps(
    builtinApps.map(({ name, reserved }) => ({
      name,
      ...(reserved ? { reserved } : {}),
      url: new URL(`../dist/builtins/app.${name}.car`, import.meta.url),
    })),
  );
  const blocks = new Map(apps.blocks);
  for (const schema of [
    await builtinAppSchema(),
    await builtinTemplateSchema(),
  ]) {
    const cid = schema.cid.toString();
    blocks.set(cid, schema.bytes);
  }
  return { ...apps, blocks };
}

let loaded: ReturnType<typeof loadBuiltins> | undefined;
export function builtinContent() {
  return (loaded ??= loadBuiltins());
}
