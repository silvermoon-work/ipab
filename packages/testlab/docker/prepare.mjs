import { writeFile, rm, mkdir } from "node:fs/promises";
import { kuboBinary } from "/workspace/apps/cli/dist/kubo-install.js";
import {
  assetName,
  KUBO_VERSION,
} from "/workspace/apps/cli/dist/kubo-release.js";

const archive = `/opt/testlab/${assetName(KUBO_VERSION)}`;
const response = await fetch(
  `https://github.com/ipfs/kubo/releases/download/v${KUBO_VERSION}/${assetName(KUBO_VERSION)}`,
  {
    signal: AbortSignal.timeout(120_000),
  },
);
if (!response.ok || !response.body)
  throw new Error(`Kubo preparation download failed: HTTP ${response.status}`);
await writeFile(archive, response.body);
await mkdir("/opt/testlab/seed/state", { recursive: true, mode: 0o700 });
await kuboBinary("/opt/testlab/seed/state", { archive });
await rm(archive);
