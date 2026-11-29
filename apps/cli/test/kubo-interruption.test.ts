import { spawn } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { it, expect, vi } from "vitest";
import { setupDevice } from "../src/setup.js";
import { prepareStateStorage } from "../src/state-storage.js";

it(
  "reclaims only the installer-owned stage after a process is killed mid-transfer",
  { tags: ["release-e2e"], timeout: 60_000 },
  async () => {
    const base = resolve(".test-work");
    await mkdir(base, { recursive: true });
    const root = await mkdtemp(join(base, "interrupted-install-"));
    const state = join(root, "state");
    const env = {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      IPAB_STATE_DIR: state,
    };
    prepareStateStorage(state, env);
    const path = (file: string) => pathToFileURL(resolve("dist", file)).href;
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
    import {kuboBinary} from ${JSON.stringify(path("kubo-install.js"))};
    import {KUBO_VERSION as version,releaseDigests} from ${JSON.stringify(path("kubo-release.js"))};
    const tag_name = 'v'+version;
    globalThis.fetch = async (url) => url.includes('/releases/tags/') ? Response.json({
      tag_name, draft:false, prerelease:false,
      assets:Object.entries(releaseDigests).map(([name,digest])=>({name,digest:'sha256:'+digest,size:8192,browser_download_url:'https://github.com/ipfs/kubo/releases/download/'+tag_name+'/'+name}))
    }) : new Response(new ReadableStream({start(controller){controller.enqueue(new Uint8Array(8192));}}));
    setInterval(()=>{},1000);
    await kuboBinary(process.env.IPAB_STATE_DIR);
  `,
      ],
      { env, stdio: "ignore", windowsHide: true },
    );
    const closed = new Promise<void>((done, reject) => {
      child.once("error", reject);
      child.once("close", () => {
        done();
      });
    });
    const directory = join(state, "kubo-bin"),
      journal = join(directory, "installing.json");
    try {
      let stage = "";
      await vi.waitFor(
        async () => {
          if (child.exitCode !== null)
            throw new Error("Installer exited before transfer");
          stage = (
            JSON.parse(await readFile(journal, "utf8")) as { stage: string }
          ).stage;
          const folder = join(directory, stage);
          const archive = (await readdir(folder)).find((file) =>
            file.startsWith("kubo_v"),
          );
          expect(archive && (await stat(join(folder, archive))).size).toBe(
            8192,
          );
        },
        { timeout: 25_000, interval: 100 },
      );
      child.kill("SIGKILL");
      await closed;
      const legacy = join(directory, `${"y".repeat(43)}.zip`);
      await writeFile(legacy, "unidentified partial file");
      const network = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("network disabled"));
      try {
        await expect(
          setupDevice(state, env, { archive: legacy }),
        ).rejects.toThrow("archive checksum mismatch");
        const leftovers = await readdir(directory);
        expect(leftovers).not.toContain(stage);
        expect(leftovers).not.toContain("installation.json");
        expect(leftovers).not.toContain("installing.json");
        expect(await readFile(legacy, "utf8")).toBe(
          "unidentified partial file",
        );
        // An operator-supplied test fixture still must match the shipped release digest.
        if (process.env.IPAB_TEST_KUBO_ARCHIVE) {
          const options = { archive: process.env.IPAB_TEST_KUBO_ARCHIVE };
          const installed = await setupDevice(state, env, options);
          expect(await setupDevice(state, env, options)).toEqual(installed);
        }
        expect(network).not.toHaveBeenCalled();
      } finally {
        network.mockRestore();
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      await closed;
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 4,
        retryDelay: 100,
      });
    }
  },
);
