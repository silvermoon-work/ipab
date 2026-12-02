import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { DEFAULT_IMAGE } from "./lab.js";
import { imageName } from "./topology.js";
import { checked, docker, type Runner } from "./process.js";

export async function prepare(options: {
  image?: string;
  root?: string;
  registry: string;
  runner?: Runner;
  diagnostic?: (text: string) => void;
}): Promise<{ image: string }> {
  const image = imageName(options.image ?? DEFAULT_IMAGE);
  const registry = new URL(options.registry);
  if (
    !["http:", "https:"].includes(registry.protocol) ||
    registry.username ||
    registry.password
  )
    throw new Error(
      "Registry must be an HTTP(S) URL without embedded credentials.",
    );
  const root = resolve(
    options.root ?? fileURLToPath(new URL("../../..", import.meta.url)),
  );
  const node = (await readFile(join(root, ".node-version"), "utf8")).trim();
  const manifest = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  ) as { packageManager: string };
  if (
    !/^\d+\.\d+\.\d+$/.test(node) ||
    !/^pnpm@\d+\.\d+\.\d+$/.test(manifest.packageManager)
  )
    throw new Error(
      "Preparation requires exact Node and pnpm versions in the repository.",
    );
  await checked(
    options.runner ?? docker,
    [
      "build",
      "--tag",
      image,
      "--file",
      join(root, "packages", "testlab", "docker", "Dockerfile"),
      "--build-arg",
      `NODE_VERSION=${node}`,
      "--build-arg",
      `PNPM_VERSION=${manifest.packageManager.slice(5)}`,
      "--build-arg",
      `TLS_NONCE=${randomUUID()}`,
      "--secret",
      "id=registry,env=IPAB_TESTLAB_REGISTRY",
      root,
    ],
    {
      timeout: 3_600_000,
      env: { ...process.env, IPAB_TESTLAB_REGISTRY: registry.href },
      ...(options.diagnostic ? { diagnostic: options.diagnostic } : {}),
    },
  );
  return { image };
}
