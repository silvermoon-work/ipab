import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";

interface BuiltinArtifact {
  readonly id: string;
  readonly kind: "app" | "skill";
  readonly target: string;
  readonly reserved?: boolean;
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
  readonly cid: string;
}

interface BuiltinsLockModule {
  resolveArtifactSource(
    artifact: BuiltinArtifact,
    env?: NodeJS.ProcessEnv,
  ):
    | { localOverride: true; filePath: string }
    | { localOverride: false; url: string };
  ensureBuiltinArtifact(
    artifact: BuiltinArtifact,
    options: {
      destDir: string;
      cacheDir: string;
      env?: NodeJS.ProcessEnv;
      fetchImpl?: typeof fetch;
    },
  ): Promise<{
    artifact: BuiltinArtifact;
    targetPath: string;
    sourcePath: string;
    localOverride: boolean;
    cacheHit: boolean;
  }>;
  syncLockedBuiltins(options: {
    lockPath: string;
    destDir: string;
    repoRoot: string;
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
  }): Promise<{
    lock: { schemaVersion: number; artifacts: readonly BuiltinArtifact[] };
    results: Map<
      string,
      {
        artifact: BuiltinArtifact;
        targetPath: string;
        sourcePath: string;
        localOverride: boolean;
        cacheHit: boolean;
      }
    >;
    cacheDir: string;
  }>;
}

const lockModuleUrl = new URL(
  "../scripts/lib/builtins-lock.mjs",
  import.meta.url,
).href;

async function loadLockModule(): Promise<BuiltinsLockModule> {
  return (await import(lockModuleUrl)) as BuiltinsLockModule;
}

function makeArtifact(bytes: Uint8Array, id = "console"): BuiltinArtifact {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return {
    id,
    kind: "app",
    target: `app.${id}.car`,
    reserved: true,
    version: "0.1.0-rc.1",
    url: `https://github.com/silvermoon-work/ipab-apps/releases/download/system-console%400.1.0-rc.1/app.${id}.car`,
    sha256,
    cid: "bafybeigw4cqy237dk2fk4ke2v3kaywvbr2vd7c7vc564ynrgskkvu2xoui",
  };
}

describe("builtins-lock helper", { tags: ["unit"] }, () => {
  it("resolves default URL, IPAB_BUILTIN_BASE_URL, and IPAB_BUILTIN_URLS with proper precedence", async () => {
    const mod = await loadLockModule();
    const artifact = makeArtifact(new TextEncoder().encode("sample-car"));

    expect(mod.resolveArtifactSource(artifact, {})).toEqual({
      localOverride: false,
      url: artifact.url,
    });

    expect(
      mod.resolveArtifactSource(artifact, {
        IPAB_BUILTIN_BASE_URL: "https://cdn.example.test/ipab-apps/",
      }),
    ).toEqual({
      localOverride: false,
      url: "https://cdn.example.test/ipab-apps/system-console%400.1.0-rc.1/app.console.car",
    });

    expect(
      mod.resolveArtifactSource(artifact, {
        IPAB_BUILTIN_BASE_URL: "https://cdn.example.test/ipab-apps",
        IPAB_BUILTIN_URLS: JSON.stringify({
          console: "https://mirror.example.test/custom.car",
        }),
      }),
    ).toEqual({
      localOverride: false,
      url: "https://mirror.example.test/custom.car",
    });
  });

  it("downloads, caches atomically, and serves subsequent calls from cache without fetching", async () => {
    const mod = await loadLockModule();
    const work = await mkdtemp(join(tmpdir(), "ipab-builtins-lock-"));
    try {
      const payload = new TextEncoder().encode("verified-car-bytes");
      const artifact = makeArtifact(payload);
      const cacheDir = join(work, "cache");
      const destDir = join(work, "dist-builtins");

      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(payload, { status: 200 }));

      const first = await mod.ensureBuiltinArtifact(artifact, {
        destDir,
        cacheDir,
        env: {},
        fetchImpl: fetchMock,
      });
      expect(first.cacheHit).toBe(false);
      expect(first.localOverride).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(await readFile(first.targetPath)).toEqual(Buffer.from(payload));

      fetchMock.mockClear();
      const second = await mod.ensureBuiltinArtifact(artifact, {
        destDir,
        cacheDir,
        env: {},
        fetchImpl: fetchMock,
      });
      expect(second.cacheHit).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await readFile(second.targetPath)).toEqual(Buffer.from(payload));
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it("rejects SHA-256 mismatch on downloaded bytes and tampered cache files", async () => {
    const mod = await loadLockModule();
    const work = await mkdtemp(join(tmpdir(), "ipab-builtins-lock-sha-"));
    try {
      const expected = new TextEncoder().encode("good-car-bytes");
      const bad = new TextEncoder().encode("tampered-car-bytes");
      const artifact = makeArtifact(expected);
      const cacheDir = join(work, "cache");
      const destDir = join(work, "dist-builtins");

      const badFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(bad, { status: 200 }));
      await expect(
        mod.ensureBuiltinArtifact(artifact, {
          destDir,
          cacheDir,
          env: {},
          fetchImpl: badFetch,
        }),
      ).rejects.toThrow(/SHA-256 mismatch/);

      // Populate cache with tampered bytes and verify cached reads also reject
      const goodFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(expected, { status: 200 }));
      const ok = await mod.ensureBuiltinArtifact(artifact, {
        destDir,
        cacheDir,
        env: {},
        fetchImpl: goodFetch,
      });
      await writeFile(ok.sourcePath, bad);

      await expect(
        mod.ensureBuiltinArtifact(artifact, {
          destDir,
          cacheDir,
          env: {},
          fetchImpl: goodFetch,
        }),
      ).rejects.toThrow(/SHA-256 mismatch/);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it("supports IPAB_BUILTIN_LOCAL_OVERRIDES locally and rejects it when CI=true", async () => {
    const mod = await loadLockModule();
    const work = await mkdtemp(join(tmpdir(), "ipab-builtins-lock-local-"));
    try {
      const localBytes = new TextEncoder().encode("local-dev-car");
      const localCar = join(work, "local-console.car");
      await writeFile(localCar, localBytes);
      const artifact = makeArtifact(new TextEncoder().encode("published-car"));
      const cacheDir = join(work, "cache");
      const destDir = join(work, "dist-builtins");
      const envWithOverride = {
        IPAB_BUILTIN_LOCAL_OVERRIDES: JSON.stringify({ console: localCar }),
      };

      await expect(
        mod.ensureBuiltinArtifact(artifact, {
          destDir,
          cacheDir,
          env: { ...envWithOverride, CI: "true" },
        }),
      ).rejects.toThrow(/CI=true/);

      const fetchMock = vi.fn<typeof fetch>();
      const localResult = await mod.ensureBuiltinArtifact(artifact, {
        destDir,
        cacheDir,
        env: envWithOverride,
        fetchImpl: fetchMock,
      });
      expect(localResult.localOverride).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await readFile(localResult.targetPath)).toEqual(
        Buffer.from(localBytes),
      );
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });
});
