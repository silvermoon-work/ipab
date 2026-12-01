import { spawn, execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export async function readerFixture() {
  const work = await realpath(
    await mkdtemp(join(tmpdir(), "ipab-reader-test-")),
  );
  const cli = fileURLToPath(
    new URL("../../../apps/cli/dist/main.js", import.meta.url),
  );
  const app = fileURLToPath(new URL("../dist/app.car", import.meta.url));
  const env = { ...process.env, TASK_CONTENT_CONFIG: join(work, "store.json") };
  await writeFile(
    env.TASK_CONTENT_CONFIG,
    JSON.stringify({
      backend: "local",
      dataDir: join(work, "blocks"),
    }),
  );
  const args = ["--state-dir", join(work, "state"), "--json"];
  async function command(values: string[]) {
    const result = await promisify(execFile)(
      process.execPath,
      [cli, ...args, ...values],
      { env },
    );
    const data: unknown = JSON.parse(result.stdout);
    if (
      !data ||
      typeof data !== "object" ||
      !("cid" in data) ||
      typeof data.cid !== "string"
    )
      throw new Error("CLI did not return a CID");
    return data.cid;
  }
  async function bundle(
    name: string,
    entry: string,
    contentType: string,
    files: Record<string, string>,
  ) {
    const folder = join(work, name);
    await mkdir(folder);
    const input = {
      ".bundle.yaml": JSON.stringify({
        title: name,
        entry,
        type: ".bundle-type.yaml",
      }),
      ".bundle-type.yaml": JSON.stringify({ contentType }),
      ...files,
    };
    for (const [path, text] of Object.entries(input)) {
      const target = join(folder, ...path.split("/"));
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, text);
    }
    return command([
      "bundle",
      "build",
      folder,
      "--output",
      join(work, `${name}.car`),
    ]);
  }
  let child: ReturnType<typeof spawn> | undefined;
  let closed: Promise<number | null> | undefined;
  try {
    const other = await bundle("other", "entry.json", "application/json", {
      "entry.json": "{}",
      "README.md": "# Other Bundle\n\nThe other Markdown resource.",
    });
    const content = await bundle("first", "index.md", "text/markdown", {
      "index.md": `# First Bundle\n\n[Relative detail](notes/detail.md)\n\n[Other Bundle](ipfs://${other})\n\n[Other Markdown](ipfs://${other}/README.md)\n\n[Missing](missing.md)\n\n| Check | Value |\n|---|---|\n| render | yes |`,
      "notes/detail.md": "# Relative Detail\n\n[Return to entry](../index.md)",
    });
    const appCid = await command(["bundle", "import", app]);
    child = spawn(
      process.execPath,
      [
        cli,
        "--state-dir",
        join(work, "state"),
        "exec",
        appCid,
        content,
        "--no-open",
      ],
      {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    closed = new Promise<number | null>((resolve, reject) => {
      child!.once("error", reject);
      child!.once("close", resolve);
    });
    let stderr = "";
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Reader startup timeout: ${stderr}`));
      }, 20_000);
      child!.stderr!.on("data", (bytes: Buffer) => {
        stderr += bytes.toString();
        const match = /http:\/\/127\.0\.0\.1:\d+/u.exec(stderr);
        if (match) {
          clearTimeout(timer);
          resolve(match[0]);
        }
      });
      void closed!.then((code) => {
        clearTimeout(timer);
        reject(new Error(`Reader exited ${code}: ${stderr}`));
      }, reject);
    });
    const running = child;
    const ended = closed;
    return {
      url,
      content,
      other,
      appCid,
      closed: ended,
      async close() {
        if (running.exitCode === null && running.signalCode === null)
          running.kill("SIGTERM");
        await ended;
        await rm(work, { recursive: true, force: true });
      },
    };
  } catch (cause) {
    if (child && child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
    await closed;
    await rm(work, { recursive: true, force: true });
    throw cause;
  }
}

if (process.argv.includes("--serve")) {
  const fixture = await readerFixture();
  console.log(
    JSON.stringify({
      url: fixture.url,
      content: fixture.content,
      other: fixture.other,
    }),
  );
  try {
    await fixture.closed;
  } finally {
    await fixture.close();
    console.log("Reader fixture closed and cleaned.");
  }
}
