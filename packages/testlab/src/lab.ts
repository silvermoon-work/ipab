import { randomBytes } from "node:crypto";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import { ShellSession } from "./shell.js";
import {
  checked,
  docker,
  timeoutMs,
  waitFor,
  type CommandOptions,
  type CommandResult,
  type Runner,
} from "./process.js";
import {
  id,
  imageName,
  parseTopology,
  runId,
  type Topology,
} from "./topology.js";

export const DEFAULT_IMAGE = "ipab-testlab:local";
export const DEFAULT_STARTUP_TIMEOUT = 120_000;
export const SERVICE_ORIGIN = "https://variables.test:8787";
export const OWNER_LABEL = "io.ipab.testlab.run";
export const IMAGE_LABEL = "io.ipab.testlab.image";

export interface LabState {
  readonly version: 1;
  readonly runId: string;
  readonly image: string;
  readonly topology: Topology;
}

export interface LabOptions {
  image?: string;
  runner?: Runner;
  timeout?: number;
  startupTimeout?: number;
  onCreate?: (state: LabState) => Promise<void>;
}

export interface ExecOptions {
  timeout?: number;
  stdin?: string;
  env?: Record<string, string>;
  cwd?: string;
}

const MAX_COPY_FILE_BYTES = 8 * 1024 * 1024;

function validateLabPath(path: string): void {
  if (
    !path.startsWith("/home/lab/") ||
    path.length === "/home/lab/".length ||
    path
      .slice("/home/lab/".length)
      .split("/")
      .some((part) => !part || part === "." || part === "..") ||
    /[\0:]/.test(path)
  )
    throw new Error(
      "Copy paths must be absolute paths below /home/lab/ without '..', ':' or NUL.",
    );
}

export class Testlab {
  readonly state: LabState;
  private readonly runner: Runner;
  private readonly timeout: number;
  private readonly startupTimeout: number;
  private readonly sessions = new Set<ShellSession>();

  constructor(value: unknown, options: LabOptions = {}) {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("Unsupported Testlab state.");
    const state = value as Record<string, unknown>;
    if (
      state.version !== 1 ||
      typeof state.image !== "string" ||
      Object.keys(state).some(
        (key) => !["version", "runId", "image", "topology"].includes(key),
      )
    )
      throw new Error("Unsupported Testlab state.");
    this.state = Object.freeze({
      version: 1,
      runId: runId(state.runId),
      image: imageName(state.image),
      topology: parseTopology(state.topology),
    });
    this.runner = options.runner ?? docker;
    this.timeout = timeoutMs(options.timeout);
    this.startupTimeout = timeoutMs(
      options.startupTimeout ?? options.timeout ?? DEFAULT_STARTUP_TIMEOUT,
    );
  }

  static async up(
    topology: unknown,
    options: LabOptions = {},
  ): Promise<Testlab> {
    const lab = new Testlab(
      {
        version: 1,
        runId: randomBytes(16).toString("hex"),
        image: options.image ?? DEFAULT_IMAGE,
        topology: parseTopology(topology),
      },
      options,
    );
    await options.onCreate?.(lab.state);
    await lab.start();
    return lab;
  }

  private name(kind: string, name = ""): string {
    return `ipab-tl-${this.state.runId}-${kind}${name ? `-${name}` : ""}`;
  }

  private client(client: string): string {
    id(client, "Client ID");
    if (!this.state.topology.clients.includes(client))
      throw new Error(`Unknown client "${client}".`);
    return this.name("client", client);
  }

  private async command(
    argv: string[],
    options: CommandOptions = {},
  ): Promise<CommandResult> {
    return checked(this.runner, argv, { timeout: this.timeout, ...options });
  }

  private async owned(
    kind: "container" | "network",
    name: string,
  ): Promise<void> {
    const result = await this.command([
      kind,
      "inspect",
      "--format",
      `{{index .${kind === "container" ? "Config." : ""}Labels "${OWNER_LABEL}"}}`,
      name,
    ]);
    if (result.stdout.trim() !== this.state.runId)
      throw new Error(`Refusing access to unowned ${kind} "${name}".`);
  }

  private async start(): Promise<void> {
    const startup = { timeout: this.startupTimeout };
    const image = await this.command(
      [
        "image",
        "inspect",
        "--format",
        `{{index .Config.Labels "${IMAGE_LABEL}"}}`,
        this.state.image,
      ],
      startup,
    );
    if (image.stdout.trim() !== "1")
      throw new Error(
        "Image is not prepared for Testlab. Run ipab-testlab prepare first.",
      );
    const apiKey = randomBytes(32).toString("base64url");
    try {
      for (const name of Object.keys(this.state.topology.networks))
        await this.network(this.name("net", name));
      for (const client of this.state.topology.clients)
        await this.network(this.name("service", client));
      await this.create(
        this.name("worker"),
        "worker",
        apiKey,
        this.state.topology.clients[0]!,
      );
      for (const [index, client] of this.state.topology.clients.entries()) {
        if (index !== 0)
          await this.command(
            [
              "network",
              "connect",
              "--alias",
              "variables.test",
              this.name("service", client),
              this.name("worker"),
            ],
            startup,
          );
        const container = this.client(client);
        await this.create(container, "client", apiKey, client);
        for (const [name, network] of Object.entries(
          this.state.topology.networks,
        )) {
          if (network.clients.includes(client))
            await this.command(
              [
                "network",
                "connect",
                "--alias",
                client,
                this.name("net", name),
                container,
              ],
              startup,
            );
        }
      }
      await this.command(
        [
          "start",
          this.name("worker"),
          ...this.state.topology.clients.map((client) => this.client(client)),
        ],
        startup,
      );
      for (const client of this.state.topology.clients) {
        let lastHealth = "No health probe result was received.";
        try {
          await waitFor(async () => {
            const result = await this.exec(
              client,
              ["node", "/opt/testlab/health.mjs"],
              { timeout: Math.min(this.startupTimeout, 5_000) },
            );
            lastHealth = (
              result.stderr.trim() ||
              result.stdout.trim() ||
              `Health probe exited ${result.exitCode}.`
            ).slice(-8192);
            return result.exitCode === 0;
          }, startup);
        } catch (error) {
          throw new Error(
            `Client ${client} health readiness failed: ${error instanceof Error ? error.message : String(error)} Last health diagnostics: ${lastHealth}`,
            { cause: error },
          );
        }
        const version = await this.ipab(client, ["--version"], startup);
        if (version.exitCode !== 0)
          throw new Error(
            `Client ${client} IPAB is not ready: ${version.stderr}`,
          );
      }
    } catch (error) {
      try {
        await this.down();
      } catch (cleanup) {
        throw new AggregateError(
          [error, cleanup],
          `Testlab ${this.state.runId} startup and rollback failed; retry down for this run.`,
          { cause: cleanup },
        );
      }
      throw error;
    }
  }

  private async network(name: string): Promise<void> {
    await this.command(
      [
        "network",
        "create",
        "--internal",
        "--driver",
        "bridge",
        "--label",
        `${OWNER_LABEL}=${this.state.runId}`,
        "--opt",
        "com.docker.network.bridge.enable_ip_masquerade=false",
        "--opt",
        "com.docker.network.bridge.gateway_mode_ipv4=isolated",
        name,
      ],
      { timeout: this.startupTimeout },
    );
  }

  private async create(
    name: string,
    role: string,
    apiKey: string,
    serviceClient: string,
  ): Promise<void> {
    await this.command(
      [
        "create",
        "--pull=never",
        "--name",
        name,
        "--label",
        `${OWNER_LABEL}=${this.state.runId}`,
        "--network",
        this.name("service", serviceClient),
        ...(role === "worker" ? ["--network-alias", "variables.test"] : []),
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--sysctl",
        "net.ipv4.ip_forward=0",
        "--init",
        "--env",
        `TESTLAB_API_KEY=${apiKey}`,
        this.state.image,
        role,
      ],
      { timeout: this.startupTimeout },
    );
  }

  async exec(
    client: string,
    argv: string[],
    options: ExecOptions = {},
  ): Promise<CommandResult> {
    const container = this.client(client);
    if (
      argv.length === 0 ||
      argv.some((arg) => typeof arg !== "string" || arg.includes("\0")) ||
      !argv[0]
    )
      throw new Error(
        "exec requires a nonempty executable and NUL-free argument strings.",
      );
    const timeout = timeoutMs(options.timeout ?? this.timeout);
    if (
      options.cwd !== undefined &&
      (!options.cwd.startsWith("/") || options.cwd.includes("\0"))
    )
      throw new Error(
        "exec cwd must be an absolute container path without NUL.",
      );
    if (
      options.env &&
      Object.entries(options.env).some(
        ([key, value]) =>
          !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
          typeof value !== "string" ||
          value.includes("\0"),
      )
    )
      throw new Error(
        "exec environment requires valid names and NUL-free string values.",
      );
    await this.owned("container", container);
    const result = await this.command(
      [
        "exec",
        "-i",
        container,
        "node",
        "/opt/testlab/exec.mjs",
        JSON.stringify({ argv, timeout, cwd: options.cwd, env: options.env }),
      ],
      {
        ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
        timeout: Math.min(timeout + 5_000, 3_600_000),
      },
    );
    const parsed: unknown = JSON.parse(result.stdout);
    if (!parsed || typeof parsed !== "object")
      throw new Error("Invalid exec response.");
    const value = parsed as Record<string, unknown>;
    if (
      !Number.isInteger(value.exitCode) ||
      typeof value.stdout !== "string" ||
      typeof value.stderr !== "string"
    )
      throw new Error("Invalid exec response.");
    if (value.failure)
      throw new Error(
        `Client execution failed: ${typeof value.failure === "string" ? value.failure : "invalid execution failure response"}`,
        {
          cause: {
            exitCode: value.exitCode,
            stdout: value.stdout,
            stderr: value.stderr,
          },
        },
      );
    return {
      exitCode: value.exitCode as number,
      stdout: value.stdout,
      stderr: value.stderr,
    };
  }

  async shell(client: string): Promise<ShellSession> {
    const container = this.client(client);
    await this.owned("container", container);
    const session = new ShellSession(container);
    this.sessions.add(session);
    return session;
  }

  ipab(
    client: string,
    argv: string[],
    options?: ExecOptions,
  ): Promise<CommandResult> {
    return this.exec(
      client,
      ["node", "/workspace/apps/cli/dist/main.js", ...argv],
      options,
    );
  }

  async copy(
    from: string,
    source: string,
    to: string,
    destination: string,
  ): Promise<void> {
    // Container-local absolute paths only; docker cp never receives host paths.
    validateLabPath(source);
    validateLabPath(destination);
    const result = await this.exec(from, [
      "node",
      "/opt/testlab/file.mjs",
      "read",
      source,
    ]);
    if (result.exitCode !== 0)
      throw new Error(`Copy read failed: ${result.stderr}`);
    const written = await this.exec(
      to,
      ["node", "/opt/testlab/file.mjs", "write", destination],
      { stdin: result.stdout },
    );
    if (written.exitCode !== 0)
      throw new Error(`Copy write failed: ${written.stderr}`);
  }

  async copyFromHost(
    hostPath: string,
    to: string,
    destination: string,
  ): Promise<void> {
    validateLabPath(destination);
    const initialStat = await lstat(hostPath);
    if (initialStat.isSymbolicLink())
      throw new Error(`Copy refuses symlink source: ${hostPath}`);
    const root = await realpath(hostPath);
    if (initialStat.isFile()) {
      if (initialStat.size > MAX_COPY_FILE_BYTES)
        throw new Error(`Copy file exceeds 8 MiB limit: ${hostPath}`);
      const parentDir = posix.dirname(destination);
      if (parentDir !== "/home/lab") {
        const made = await this.exec(to, ["mkdir", "-p", parentDir]);
        if (made.exitCode !== 0)
          throw new Error(`Copy mkdir failed: ${made.stderr}`);
      }
      const bytes = await readFile(root);
      const written = await this.exec(
        to,
        ["node", "/opt/testlab/file.mjs", "write", destination],
        { stdin: bytes.toString("base64") },
      );
      if (written.exitCode !== 0)
        throw new Error(`Copy write failed: ${written.stderr}`);
      return;
    }
    if (!initialStat.isDirectory())
      throw new Error("Copy source must be a regular file or directory.");
    const dirs = new Set<string>([destination]);
    const files: Array<{ hostFile: string; destFile: string }> = [];
    const walk = async (
      currentHostDir: string,
      currentDestDir: string,
    ): Promise<void> => {
      const entries = await readdir(currentHostDir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (/[\0:/\\]/.test(entry.name))
          throw new Error(`Copy refuses unsafe entry name: ${entry.name}`);
        const entryPath = join(currentHostDir, entry.name);
        const stat = await lstat(entryPath);
        if (stat.isSymbolicLink())
          throw new Error(
            `Copy refuses symlink inside directory: ${entry.name}`,
          );
        const resolvedEntry = await realpath(entryPath);
        const rel = relative(root, resolvedEntry);
        if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`))
          throw new Error(`Copy path escapes source directory: ${entry.name}`);
        const destEntry = posix.join(currentDestDir, entry.name);
        if (stat.isDirectory()) {
          dirs.add(destEntry);
          await walk(resolvedEntry, destEntry);
        } else if (stat.isFile()) {
          if (stat.size > MAX_COPY_FILE_BYTES)
            throw new Error(`Copy file exceeds 8 MiB limit: ${entry.name}`);
          files.push({ hostFile: resolvedEntry, destFile: destEntry });
        } else {
          throw new Error(`Copy refuses non-regular file: ${entry.name}`);
        }
      }
    };
    await walk(root, destination);
    const made = await this.exec(to, ["mkdir", "-p", ...dirs]);
    if (made.exitCode !== 0)
      throw new Error(`Copy mkdir failed: ${made.stderr}`);
    for (const { hostFile, destFile } of files) {
      const bytes = await readFile(hostFile);
      const written = await this.exec(
        to,
        ["node", "/opt/testlab/file.mjs", "write", destFile],
        { stdin: bytes.toString("base64") },
      );
      if (written.exitCode !== 0)
        throw new Error(`Copy write failed: ${written.stderr}`);
    }
  }

  async address(client: string, network: string): Promise<string> {
    const container = this.client(client);
    id(network, "Network ID");
    if (!this.state.topology.networks[network]?.clients.includes(client))
      throw new Error(`Client ${client} is not on network ${network}.`);
    await this.owned("container", container);
    const result = await this.command([
      "container",
      "inspect",
      "--format",
      `{{(index .NetworkSettings.Networks "${this.name("net", network)}").IPAddress}}`,
      container,
    ]);
    const address = result.stdout.trim();
    if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(address))
      throw new Error("Container has no network address.");
    return address;
  }

  async down(): Promise<void> {
    const failures: unknown[] = [];
    await Promise.all(
      [...this.sessions].map(async (session) => {
        try {
          await session.close();
        } catch (error) {
          failures.push(error);
        }
      }),
    );
    this.sessions.clear();
    for (const kind of ["container", "network"] as const) {
      const listed = await this.command([
        kind,
        "ls",
        ...(kind === "container" ? ["--all"] : []),
        "--filter",
        `label=${OWNER_LABEL}=${this.state.runId}`,
        "--format",
        kind === "container" ? "{{.Names}}" : "{{.Name}}",
      ]);
      for (const name of listed.stdout.trim().split(/\r?\n/).filter(Boolean)) {
        try {
          if (!name.startsWith(`ipab-tl-${this.state.runId}-`))
            throw new Error(`Unexpected owned resource name "${name}".`);
          await this.owned(kind, name);
          await this.command([
            kind,
            "rm",
            ...(kind === "container" ? ["--force"] : []),
            name,
          ]);
        } catch (error) {
          failures.push(error);
        }
      }
    }
    if (failures.length)
      throw new AggregateError(
        failures,
        `Could not clean all resources for ${this.state.runId}. Retry down.`,
      );
  }
}
