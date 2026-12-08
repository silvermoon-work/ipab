import { spawn, execFile } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { swarmRootType } from "@ipab/bundle/swarm-state";

interface FixtureDaemonEndpoint {
  port: number;
  token: string;
}

async function readDaemonEndpoint(
  stateDir: string,
): Promise<FixtureDaemonEndpoint | null> {
  let raw: string;
  try {
    raw = await readFile(
      join(stateDir, "swarm-daemon", "endpoint.json"),
      "utf8",
    );
  } catch (cause) {
    if (
      cause &&
      typeof cause === "object" &&
      "code" in cause &&
      cause.code === "ENOENT"
    )
      return null;
    throw cause;
  }
  const parsed: unknown = JSON.parse(raw);
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !("port" in parsed) ||
    !("token" in parsed) ||
    typeof parsed.port !== "number" ||
    typeof parsed.token !== "string"
  )
    return null;
  return { port: parsed.port, token: parsed.token };
}

export async function explorerFixture() {
  const root = resolve(import.meta.dirname, "..");
  const work = await mkdtemp(
    join(await realpath(tmpdir()), "ipab-explorer-fixture-"),
  );
  const cli = resolve(root, "..", "..", "apps", "cli", "dist", "main.js");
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
  async function cleanup() {
    const stateDir = join(work, "state");
    const endpoint = await readDaemonEndpoint(stateDir);
    if (endpoint) {
      await fetch(
        `http://127.0.0.1:${String(endpoint.port)}/v1/daemon/shutdown`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${endpoint.token}`,
            "content-type": "application/json",
          },
          body: "{}",
        },
      ).catch(() => undefined);
      const deadline = Date.now() + 10_000;
      while (await readDaemonEndpoint(stateDir)) {
        if (Date.now() >= deadline)
          throw new Error("Fixture daemon did not shut down");
        await delay(50);
      }
    }
    await rm(work, { recursive: true, force: true });
  }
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
    type: unknown,
    value: string,
    mounts: string[] = [],
  ) {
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
    for (const path of mounts) {
      await mkdir(dirname(join(folder, path)), { recursive: true });
      await cp(join(work, "Field notes"), join(folder, path), {
        recursive: true,
      });
    }
    if (mounts.length)
      await writeFile(
        join(folder, "README.md"),
        "# Example Swarm\nAn isolated UnixFS fixture.\n",
      );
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
      swarmRootType,
      JSON.stringify({
        v: 7,
        configUrl:
          "https://example.invalid/v1/0123456789abcdef/fedcba9876543210",
        templatePath: "ipab/template",
        registryPath: "ipab/registry",
        skillPath: "ipab/skills",
      }),
      [
        "notes/field-notes",
        "notes/readme",
        "ipab/template/web-app",
        "ipab/registry/example",
        "ipab/skills/ipab",
      ],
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
        await cleanup();
      },
    };
  } catch (cause) {
    if (child && child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
    await closed;
    await cleanup();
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
