import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import { CID } from "multiformats/cid";
import { bundleLimits, openBundle } from "@ipab/bundle";
import type { IpfsStore } from "@ipab/ipfs-store";
import { HostError } from "./errors.js";
import { publicationSource } from "./publish-source.js";
import type { PublicationOperation } from "./swarm.js";
import { bytes } from "./space.js";
import {
  templateDefinition,
  templateSchemaCid,
} from "./template-definition.js";

export async function inspectTemplate(store: IpfsStore, cid: string) {
  const bundle = await openBundle(CID.parse(cid), {
    resolveCid: (key) => store.block.get(key.toString()),
  });
  if (bundle.schemaKey !== templateSchemaCid.toString())
    throw new HostError(
      "Template Bundle must use the exact project-template type CID.",
    );
  const definition = templateDefinition(
    await bytes(
      await bundle.readFile(bundle.manifest.entry),
      bundleLimits.parsingBytes,
    ),
  );
  return {
    templateCid: bundle.cid.toString(),
    typeCid: bundle.schemaKey,
    title: bundle.manifest.title,
    description: bundle.manifest.description,
    definition,
    parameters: definition.parameters,
  };
}

export async function templatePublicationSource(
  input: string,
  store: IpfsStore,
  operation?: PublicationOperation,
) {
  let cid: CID | undefined;
  try {
    cid = CID.parse(input);
  } catch {
    // Only explicit local Template Bundles are accepted besides exact CIDs.
  }
  if (!cid) {
    if (
      /^[A-Za-z][A-Za-z0-9+.-]*:/.test(input) &&
      !/^[A-Za-z]:[\\/]/.test(input)
    )
      throw new HostError(
        "Template SOURCE does not accept URIs; use an exact CID, self-contained CAR or explicit Template Bundle directory.",
      );
    const path = resolve(input);
    const stat = await lstat(path);
    if (
      stat.isSymbolicLink() ||
      (!stat.isDirectory() &&
        !(stat.isFile() && path.toLowerCase().endsWith(".car")))
    )
      throw new HostError(
        "Template SOURCE must be an exact CID, self-contained CAR or explicit Template Bundle directory.",
      );
    if (stat.isDirectory()) {
      const manifest = await lstat(resolve(path, ".bundle.yaml"));
      if (!manifest.isFile() || manifest.isSymbolicLink())
        throw new HostError(
          "Template directory requires an explicit regular .bundle.yaml.",
        );
    }
  }
  const content = await publicationSource(
    input,
    store,
    operation
      ? {
          owner: operation.owner,
          session: operation.session,
          options: operation.signal ? { signal: operation.signal } : {},
          onImportFailure: () => {
            operation.recoveryRequired = true;
          },
        }
      : undefined,
  );
  await inspectTemplate(store, content);
  return content;
}
