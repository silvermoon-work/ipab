import { spawn, execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { swarmStateType } from "@ipab/bundle/swarm-state";

export async function explorerFixture() {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const work = await mkdtemp(join(root, ".ipab-explorer-fixture-"));
  const cli = fileURLToPath(
    new URL("../../../apps/cli/dist/main.js", import.meta.url),
  );
  const env = {
    ...process.env,
    HOME: join(work, "home"),
    USERPROFILE: join(work, "home"),
    TASK_CONTENT_CONFIG: join(work, "store.json"),
  };
  await mkdir(env.HOME, { recursive: true });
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
  async function bundle(name: string, type: unknown, value: string) {
    const folder = join(work, name);
    await mkdir(folder);
    for (const [path, content] of Object.entries({
      ".bundle.yaml": JSON.stringify({
        title: name,
        entry: "entry.json",
        type: ".bundle-type.yaml",
      }),
      ".bundle-type.yaml": JSON.stringify(type),
      "entry.json": value,
    }))
      await writeFile(join(folder, path), content);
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
    const target = await bundle(
      "Field notes",
      { contentType: "application/json" },
      '{"note":"Isolated Explorer fixture"}',
    );
    const state = await bundle(
      "Example Swarm State",
      swarmStateType,
      JSON.stringify({
        v: 6,
        configUrl:
          "https://example.invalid/v1/0123456789abcdef/fedcba9876543210",
        templatePath: "ipab/template",
        registryPath: "ipab/registry",
        skillPath: "ipab/skills",
        names: {
          "notes/field-notes": target,
          "notes/readme": target,
          ipab: target,
          "ipab/template/web-app": target,
          "ipab/registry/example": target,
          "ipab/skills/ipab": target,
        },
      }),
    );
    const app = await command([
      "bundle",
      "import",
      join(root, "dist", "app.car"),
    ]);
    child = spawn(
      process.execPath,
      [
        cli,
        "--state-dir",
        join(work, "state"),
        "exec",
        app,
        state,
        "--no-open",
      ],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    closed = new Promise<number | null>((resolve, reject) => {
      child!.once("error", reject);
      child!.once("close", resolve);
    });
    let stderr = "";
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Explorer startup timeout: ${stderr}`));
      }, 25_000);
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
        reject(new Error(`Explorer exited ${code}: ${stderr}`));
      }, reject);
    });
    const running = child;
    const ended = closed;
    return {
      url,
      state,
      target,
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
  const fixture = await explorerFixture();
  console.log(
    JSON.stringify({
      url: fixture.url,
      state: fixture.state,
      target: fixture.target,
    }),
  );
  try {
    await fixture.closed;
  } finally {
    await fixture.close();
  }
}
