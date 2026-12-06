import { mkdir, writeFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { resolveViewerSource } from "../src/source.js";

const cid = "bafyreid3qonq3i2rjekgz7mtarpu4zbfmgg4uhtcjtpijdgrrhdke5opzq";
let folder: string | undefined;
afterEach(async () => {
  if (folder) await rm(folder, { recursive: true, force: true });
});
it(
  "accepts existing directories and exact CIDs, never mutable local aliases",
  { tags: ["unit"] },
  async () => {
    folder = resolve(".test-work", randomUUID());
    await mkdir(folder, { recursive: true });
    expect(await resolveViewerSource(folder)).toEqual({ folder });
    expect(await resolveViewerSource(cid)).toEqual({ contentCid: cid });
    await expect(resolveViewerSource("my-check")).rejects.toThrow(
      "Local content aliases",
    );
  },
);
it(
  "does not swallow real directory failures or accept invalid sources",
  { tags: ["unit"] },
  async () => {
    for (const source of ["missing-source", "pending", "invalid-pin"])
      await expect(resolveViewerSource(source)).rejects.toThrow(
        "Unknown viewer",
      );
    folder = resolve(".test-work", randomUUID());
    await mkdir(folder, { recursive: true });
    const file = join(folder, "file");
    await writeFile(file, "");
    await expect(resolveViewerSource(file)).rejects.toThrow("not a directory");
    for (const source of ["", "x".repeat(4097)])
      await expect(resolveViewerSource(source)).rejects.toThrow("1..4096");
  },
);
