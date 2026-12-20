import { spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CarWriter } from "@ipld/car/writer";
import { build as esbuild } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { encodeSchema, type BundleType } from "@ipab/bundle";
import { initHub, startHubServer } from "@ipab/hub";
import { accountIdentity } from "../src/identity.js";
import { appSchema } from "../src/space.js";

const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const cliBin = join(repoRoot, "apps", "cli", "dist", "main.js");
const stockOpenAppServerEntry = join(
  repoRoot,
  "templates",
  "open-app",
  "project",
  "src",
  "server",
  "main.ts",
);
const stockOpenAppSchemaPath = join(
  repoRoot,
  "templates",
  "open-app",
  "project",
  "schemas",
  "document.json",
);

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

interface CliRunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly json: Record<string, unknown> | null;
}

function runCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  timeoutMs = 30_000,
): Promise<CliRunResult> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [cliBin, ...args], {
      cwd,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectRun(
        new Error(
          `CLI timed out after ${String(timeoutMs)}ms: ${args.join(" ")}`,
        ),
      );
    }, timeoutMs);
    timer.unref();
    child.on("error", (error) => {
      clearTimeout(timer);
      rejectRun(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString("utf8");
      const stderr = Buffer.concat(err).toString("utf8");
      let json: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(stdout) as unknown;
        if (parsed && typeof parsed === "object") {
          json = parsed as Record<string, unknown>;
        }
      } catch {
        // Not JSON
      }
      resolveRun({ code: code ?? 1, stdout, stderr, json });
    });
  });
}

async function buildEditorFixture(work: string): Promise<{
  readonly editorCar: string;
  readonly rejectingCar: string;
  readonly docADir: string;
  readonly docABytes: string;
}> {
  const buildDir = join(work, "build");
  await mkdir(buildDir, { recursive: true });
  const appJsPath = join(buildDir, "app.cjs");
  await esbuild({
    entryPoints: [stockOpenAppServerEntry],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile: appJsPath,
    logLevel: "silent",
  });
  const compiledEditor = await readFile(appJsPath, "utf8");
  const docType = JSON.parse(
    await readFile(stockOpenAppSchemaPath, "utf8"),
  ) as BundleType;
  const encodedDoc = await encodeSchema(docType);

  const docADir = join(work, "docA");
  await mkdir(docADir, { recursive: true });
  const docABytes = JSON.stringify({ title: "Doc A", text: "body-marker-A" });
  await writeFile(join(docADir, ".bundle-type.yaml"), JSON.stringify(docType));
  await writeFile(
    join(docADir, ".bundle.yaml"),
    "title: Doc A\ndescription: A\nentry: document.json\ntype: .bundle-type.yaml\n",
  );
  await writeFile(join(docADir, "document.json"), docABytes);

  const editorDir = join(work, "editor-dir");
  await mkdir(join(editorDir, "resources"), { recursive: true });
  const { writer, out } = CarWriter.create([encodedDoc.cid]);
  const chunks: Uint8Array[] = [];
  const done = (async () => {
    for await (const c of out) chunks.push(c);
  })();
  await writer.put({ cid: encodedDoc.cid, bytes: encodedDoc.bytes });
  await writer.close();
  await done;
  await writeFile(
    join(editorDir, "resources", "supported-schemas.car"),
    Buffer.concat(chunks),
  );
  await writeFile(join(editorDir, "resources", "app.cjs"), compiledEditor);
  await writeFile(
    join(editorDir, ".bundle-type.yaml"),
    JSON.stringify(appSchema),
  );
  await writeFile(
    join(editorDir, ".bundle.yaml"),
    "title: Editor\ndescription: Stock Open App\nentry: app.json\ntype: .bundle-type.yaml\n",
  );
  await writeFile(
    join(editorDir, "app.json"),
    JSON.stringify({
      name: "editor",
      version: "0.1.0",
      entry: "resources/app.cjs",
      supportedSchemas: "resources/supported-schemas.car",
    }),
  );

  // Rejecting App for P1-56 rejection vs explicit kill distinction
  const rejectingDir = join(work, "rejecting-dir");
  await mkdir(join(rejectingDir, "resources"), { recursive: true });
  await writeFile(
    join(rejectingDir, "resources", "app.cjs"),
    `
(async () => {
  ipab.onShutdownRequest(() => ({
    accepted: false,
    code: "USER_BUSY",
    reason: "Busy editing, refusing graceful shutdown.",
  }));
  const ch = await ipab.openChannel("ipab.mcp");
  ch.onMessage((msg) => {
    if (!msg || typeof msg !== "object" || !("id" in msg)) return;
    if (msg.method === "initialize") {
      void ch.send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "rejecting", version: "1.0.0" } } });
    } else if (msg.method === "tools/list") {
      void ch.send({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } });
    } else if (msg.method === "resources/list") {
      void ch.send({ jsonrpc: "2.0", id: msg.id, result: { resources: [] } });
    }
  });
})();
`,
  );
  await writeFile(
    join(rejectingDir, ".bundle-type.yaml"),
    JSON.stringify(appSchema),
  );
  await writeFile(
    join(rejectingDir, ".bundle.yaml"),
    "title: Rejecting\ndescription: Rejects shutdown\nentry: app.json\ntype: .bundle-type.yaml\n",
  );
  await writeFile(
    join(rejectingDir, "app.json"),
    JSON.stringify({
      name: "rejecting",
      version: "0.1.0",
      entry: "resources/app.cjs",
    }),
  );

  const buildEnv: NodeJS.ProcessEnv = {
    ...process.env,
    IPAB_NO_OPEN_BROWSER: "1",
  };
  const editorCar = join(work, "editor.car");
  const rejectingCar = join(work, "rejecting.car");
  const b1 = await runCli(
    [
      "bundle",
      "build",
      editorDir,
      "--output",
      editorCar,
      "--no-import",
      "--json",
    ],
    buildEnv,
    work,
  );
  expect(b1.code, b1.stderr).toBe(0);
  const b2 = await runCli(
    [
      "bundle",
      "build",
      rejectingDir,
      "--output",
      rejectingCar,
      "--no-import",
      "--json",
    ],
    buildEnv,
    work,
  );
  expect(b2.code, b2.stderr).toBe(0);

  return { editorCar, rejectingCar, docADir, docABytes };
}

function makeClientEnv(root: string): {
  readonly env: NodeJS.ProcessEnv;
  readonly stateDir: string;
  readonly storeDir: string;
} {
  const home = join(root, "home");
  const stateDir = join(root, "state");
  const storeDir = join(root, "store");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    IPAB_STATE_DIR: stateDir,
    IPAB_STORE_DIR: storeDir,
    IPAB_NO_OPEN_BROWSER: "1",
    IPAB_DAEMON_AUTOSTART: "1",
  };
  delete env.VITEST;
  delete env.TASK_CONTENT_CONFIG;
  delete env.NODE_V8_COVERAGE;
  return {
    stateDir,
    storeDir,
    env,
  };
}

describe(
  "BUG-016: Hot Exit shared-state sequence (URI -> bare CID -> local dir), fresh control, dirty idle, and rejection vs kill",
  { tags: ["release-e2e"] },
  () => {
    it(
      "completes dirty Hot Exit gracefully across URI, bare CID, and local dir in a single shared State/Store with restart, store gc, and loopback Hub unchanged",
      { timeout: 120_000 },
      async () => {
        const work = await mkdtemp(
          join(await realpath(tmpdir()), "ipab-bug016-e2e-"),
        );
        const fixture = await buildEditorFixture(work);

        // Start a real loopback Hub to verify remote HEAD never changes during local Hot Exit
        const sharedRoot = join(work, "shared-client");
        await mkdir(join(sharedRoot, "home"), { recursive: true });
        const shared = makeClientEnv(sharedRoot);
        const ownerIdentity = await accountIdentity(shared.env, true);
        const hubDir = join(work, "hub-data");
        const hubInit = await initHub({
          hubDir,
          name: "Hot Exit Control Hub",
          ownerIdentity,
        });
        const hubServer = await startHubServer({
          hubDir,
          host: "127.0.0.1",
          port: 0,
        });
        cleanups.push(async () => {
          await hubServer.close();
        });

        cleanups.push(async () => {
          await runCli(
            ["daemon", "stop", "--force", "--json"],
            shared.env,
            work,
          ).catch(() => {});
          await rm(work, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        });

        // Connect shared client to the loopback Hub as "work" and record remote HEAD
        const hubUrl = hubServer.url;
        const connectRes = await runCli(
          [
            "swarm",
            "connect",
            hubUrl,
            "--owner-key",
            hubInit.owner,
            "--alias",
            "work",
            "--json",
          ],
          shared.env,
          work,
        );
        expect(connectRes.code, connectRes.stderr).toBe(0);
        const hubStatusBefore = await runCli(
          ["swarm", "status", "--swarm", "work", "--json"],
          shared.env,
          work,
        );
        expect(hubStatusBefore.code, hubStatusBefore.stderr).toBe(0);
        const remoteHeadBefore = hubStatusBefore.json?.headCid;

        // Seed notes/a and editor App into local Swarm
        const seedDoc = await runCli(
          [
            "fs",
            "set",
            "notes/a",
            "--source",
            fixture.docADir,
            "--replace",
            "--json",
          ],
          shared.env,
          work,
        );
        expect(seedDoc.code, seedDoc.stderr).toBe(0);
        const docACid = String(seedDoc.json?.cid);

        const seedEditor = await runCli(
          ["app", "set", "editor", fixture.editorCar, "--json"],
          shared.env,
          work,
        );
        expect(seedEditor.code, seedEditor.stderr).toBe(0);

        // Shared-State sequence: URI -> bare CID -> local directory (all using SAME State/Store)
        const legs: ReadonlyArray<{
          readonly label: string;
          readonly target: string;
          readonly marker: string;
        }> = [
          {
            label: "uri",
            target: "ipab://local/notes/a",
            marker: "draft-uri-only",
          },
          {
            label: "cid",
            target: docACid,
            marker: "draft-cid-only",
          },
          {
            label: "local-dir",
            target: fixture.docADir,
            marker: "draft-dir-only",
          },
        ];

        for (const leg of legs) {
          const opened = await runCli(
            ["open", leg.target, "--app", "editor", "--no-browser", "--json"],
            shared.env,
            work,
          );
          expect(opened.code, opened.stderr).toBe(0);
          const sid = String(opened.json?.sessionId);

          const updated = await runCli(
            [
              "session",
              "call",
              sid,
              "update_document",
              "--args",
              JSON.stringify({ title: `Draft ${leg.label}`, text: leg.marker }),
              "--json",
            ],
            shared.env,
            work,
          );
          expect(updated.code, updated.stderr).toBe(0);

          // Graceful non-force daemon stop MUST succeed within the 4s negotiation + 2s exit budget
          const stopped = await runCli(
            ["daemon", "stop", "--json"],
            shared.env,
            work,
          );
          expect(stopped.code, stopped.stderr || stopped.stdout).toBe(0);

          // Restart daemon implicitly via store gc; verify draft survives GC and original doc + remote HEAD are untouched
          const gcRes = await runCli(
            ["store", "gc", "--json"],
            shared.env,
            work,
          );
          expect(gcRes.code, gcRes.stderr).toBe(0);

          const statLocal = await runCli(
            ["fs", "stat", "notes/a", "--json"],
            shared.env,
            work,
          );
          expect(statLocal.code).toBe(0);
          expect(statLocal.json?.cid).toBe(docACid);
          expect(
            await readFile(join(fixture.docADir, "document.json"), "utf8"),
          ).toBe(fixture.docABytes);

          const hubStatusNow = await runCli(
            ["swarm", "status", "--swarm", "work", "--json"],
            shared.env,
            work,
          );
          expect(hubStatusNow.json?.headCid).toBe(remoteHeadBefore);

          // Reopen target -> pendingDraft MUST be present; discard & close cleanly
          const reopened = await runCli(
            ["open", leg.target, "--app", "editor", "--no-browser", "--json"],
            shared.env,
            work,
          );
          expect(reopened.code, reopened.stderr).toBe(0);
          const reSid = String(reopened.json?.sessionId);

          const listed = await runCli(
            ["session", "list", "--all", "--json"],
            shared.env,
            work,
          );
          const sessions = (listed.json?.sessions ?? []) as Array<
            Record<string, unknown>
          >;
          const snap = sessions.find((s) => s.sessionId === reSid);
          const pendingDraft = snap?.pendingDraft as
            | { readonly draftCid?: string; readonly baseCid?: string }
            | undefined;
          expect(pendingDraft?.draftCid).toMatch(/^b/);
          expect(pendingDraft?.baseCid).toBe(docACid);

          // Verify actual readable draft content survived restart + store gc
          const draftContent = await runCli(
            ["fs", "cat", `ipfs://${pendingDraft!.draftCid!}/document.json`],
            shared.env,
            work,
          );
          expect(draftContent.code, draftContent.stderr).toBe(0);
          expect(draftContent.stdout).toContain(leg.marker);

          // Close cleanly so next leg starts from clean active state
          const closed = await runCli(
            ["session", "close", reSid, "--json"],
            shared.env,
            work,
          );
          expect(closed.code, closed.stderr).toBe(0);
        }

        // Preserved P1-56 rejection vs explicit kill distinction
        const seedRej = await runCli(
          ["app", "set", "rejecting", fixture.rejectingCar, "--json"],
          shared.env,
          work,
        );
        expect(seedRej.code, seedRej.stderr).toBe(0);
        const rejExec = await runCli(
          ["exec", "--no-browser", "--json", "rejecting"],
          shared.env,
          work,
        );
        expect(rejExec.code, rejExec.stderr).toBe(0);
        const rejSid = String(rejExec.json?.sessionId);

        const refusedStop = await runCli(
          ["daemon", "stop", "--json"],
          shared.env,
          work,
        );
        expect(refusedStop.code).toBe(1);
        expect(refusedStop.json?.code).toBe("DAEMON_SHUTDOWN_REJECTED");

        const killed = await runCli(
          ["session", "kill", rejSid, "--json"],
          shared.env,
          work,
        );
        expect(killed.code, killed.stderr).toBe(0);

        const cleanStop = await runCli(
          ["daemon", "stop", "--json"],
          shared.env,
          work,
        );
        expect(cleanStop.code, cleanStop.stderr).toBe(0);
      },
    );

    it(
      "passes independent fresh-client CID control and dirty detached idle Hot Exit preserving a readable draft after GC",
      { timeout: 120_000 },
      async () => {
        const work = await mkdtemp(
          join(await realpath(tmpdir()), "ipab-bug016-idle-e2e-"),
        );
        const fixture = await buildEditorFixture(work);

        const freshRoot = join(work, "fresh-client");
        await mkdir(join(freshRoot, "home"), { recursive: true });
        const fresh = makeClientEnv(freshRoot);
        cleanups.push(async () => {
          await runCli(
            ["daemon", "stop", "--force", "--json"],
            fresh.env,
            work,
          ).catch(() => {});
          await rm(work, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        });

        const seedDoc = await runCli(
          [
            "fs",
            "set",
            "notes/a",
            "--source",
            fixture.docADir,
            "--replace",
            "--json",
          ],
          fresh.env,
          work,
        );
        expect(seedDoc.code, seedDoc.stderr).toBe(0);
        const docACid = String(seedDoc.json?.cid);
        expect(
          (
            await runCli(
              ["app", "set", "editor", fixture.editorCar, "--json"],
              fresh.env,
              work,
            )
          ).code,
        ).toBe(0);

        // Fresh CID control
        const cidOpen = await runCli(
          ["open", docACid, "--app", "editor", "--no-browser", "--json"],
          fresh.env,
          work,
        );
        expect(cidOpen.code, cidOpen.stderr || cidOpen.stdout).toBe(0);
        const cidSid = String(cidOpen.json?.sessionId);
        const cidUpd = await runCli(
          [
            "session",
            "call",
            cidSid,
            "update_document",
            "--args",
            JSON.stringify({ title: "Fresh CID", text: "fresh-cid-marker" }),
            "--json",
          ],
          fresh.env,
          work,
        );
        expect(cidUpd.code, cidUpd.stderr || cidUpd.stdout).toBe(0);
        const cidStop = await runCli(
          ["daemon", "stop", "--json"],
          fresh.env,
          work,
        );
        expect(cidStop.code, cidStop.stderr || cidStop.stdout).toBe(0);
        expect(
          (await runCli(["store", "gc", "--json"], fresh.env, work)).code,
        ).toBe(0);

        // Dirty detached idle Hot Exit control:
        // Attach a real Browser Host SSE client so the session stays active during update_document,
        // set idleTimeoutMs=1200, then detach SSE so active->detached triggers deterministic Hot Exit.
        const idleOpen = await runCli(
          [
            "open",
            "ipab://local/notes/a",
            "--app",
            "editor",
            "--no-browser",
            "--json",
          ],
          fresh.env,
          work,
        );
        expect(idleOpen.code, idleOpen.stderr || idleOpen.stdout).toBe(0);
        const idleSid = String(idleOpen.json?.sessionId);
        const rawWebUrl = idleOpen.json?.webUrl;
        const webUrl = typeof rawWebUrl === "string" ? rawWebUrl : "";
        expect(webUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/ui\/sessions\//);

        const pageRes = await fetch(webUrl, { redirect: "manual" });
        const setCookie = pageRes.headers.get("set-cookie") ?? "";
        const cookieMatch = /ipab_ui_session=[^;]+/.exec(setCookie);
        expect(cookieMatch).toBeTruthy();
        const parsedWebUrl = new URL(webUrl);
        const sseController = new AbortController();
        const sseRes = await fetch(
          `${parsedWebUrl.origin}/ui/sessions/${idleSid}/events`,
          {
            headers: { cookie: cookieMatch![0] },
            signal: sseController.signal,
          },
        );
        expect(sseRes.status).toBe(200);

        const idleUpd = await runCli(
          [
            "session",
            "call",
            idleSid,
            "update_document",
            "--args",
            JSON.stringify({
              title: "Idle Draft",
              text: "idle-draft-survives-gc",
            }),
            "--json",
          ],
          fresh.env,
          work,
        );
        expect(idleUpd.code, idleUpd.stderr || idleUpd.stdout).toBe(0);
        expect(
          (
            await runCli(
              ["config", "set", "session.idleTimeoutMs", "1200", "--json"],
              fresh.env,
              work,
            )
          ).code,
        ).toBe(0);

        // Detach the Browser Host SSE client -> triggers deterministic 1200ms idle Hot Exit
        sseController.abort();
        await sseRes.body?.cancel().catch(() => {});

        // Wait for idle Hot Exit reclamation to finish cleanly
        const deadline = Date.now() + 25_000;
        let idleStatus = "active";
        while (Date.now() < deadline) {
          const shown = await runCli(
            ["session", "show", idleSid, "--json"],
            fresh.env,
            work,
          );
          const sessionObj = shown.json?.session as
            Record<string, unknown> | undefined;
          const rawStatus = sessionObj?.status ?? shown.json?.status;
          idleStatus = typeof rawStatus === "string" ? rawStatus : "";
          if (idleStatus === "finished") break;
          await new Promise((r) => setTimeout(r, 300));
        }
        expect(idleStatus).toBe("finished");

        // GC and verify actual readable draft persisted and notes/a remained unchanged
        expect(
          (await runCli(["store", "gc", "--json"], fresh.env, work)).code,
        ).toBe(0);
        const statLocal = await runCli(
          ["fs", "stat", "notes/a", "--json"],
          fresh.env,
          work,
        );
        expect(statLocal.json?.cid).toBe(docACid);

        const verifyOpen = await runCli(
          [
            "open",
            "ipab://local/notes/a",
            "--app",
            "editor",
            "--no-browser",
            "--json",
          ],
          fresh.env,
          work,
        );
        expect(verifyOpen.code).toBe(0);
        const vSid = String(verifyOpen.json?.sessionId);
        const vListed = await runCli(
          ["session", "list", "--all", "--json"],
          fresh.env,
          work,
        );
        const vSessions = (vListed.json?.sessions ?? []) as Array<
          Record<string, unknown>
        >;
        const vSnap = vSessions.find((s) => s.sessionId === vSid);
        const vPending = vSnap?.pendingDraft as
          { readonly draftCid?: string; readonly baseCid?: string } | undefined;
        expect(vPending?.draftCid).toMatch(/^b/);
        const vDraftCat = await runCli(
          ["fs", "cat", `ipfs://${vPending!.draftCid!}/document.json`],
          fresh.env,
          work,
        );
        expect(vDraftCat.code, vDraftCat.stderr).toBe(0);
        expect(vDraftCat.stdout).toContain("idle-draft-survives-gc");
        expect(
          (await runCli(["session", "close", vSid, "--json"], fresh.env, work))
            .code,
        ).toBe(0);
        expect(
          (await runCli(["daemon", "stop", "--json"], fresh.env, work)).code,
        ).toBe(0);
      },
    );
  },
);
