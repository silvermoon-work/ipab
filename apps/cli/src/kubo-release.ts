// Reviewed from https://api.github.com/repos/ipfs/kubo/releases/tags/v0.43.2.
// The full asset name binds each SHA-256 to a version, OS, architecture and format.
export const KUBO_VERSION = "0.43.2";
// Reviewed against the official v0.43.2 version.go. Caret updates must not
// require migration of the managed repos created by this release.
export const KUBO_REPO_VERSION = "18";
export const KUBO_RANGE = "^0.43.2";
export interface KuboArchive {
  version: string;
  filename: string;
  digest: string;
  url: string;
  size?: number;
}
export interface KuboRelease extends KuboArchive {
  size: number;
}
const enumerations = new WeakMap<
  KuboRelease,
  ReadonlyMap<string, KuboRelease>
>();
export function enumeratedRelease(
  selected: KuboRelease | undefined,
  version: string,
): KuboRelease | undefined {
  return selected?.version === version
    ? selected
    : selected
      ? enumerations.get(selected)?.get(version)
      : undefined;
}
export function compatibleVersion(version: string): boolean {
  return (
    /^0\.43\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(
      version,
    ) &&
    patchVersion(version) >= 2 &&
    Number.isSafeInteger(patchVersion(version))
  );
}
function patchVersion(version: string): number {
  return Number(version.split("+")[0]!.split(".")[2]);
}
export function compareKuboVersions(left: string, right: string): number {
  if (!compatibleVersion(left) || !compatibleVersion(right))
    throw new Error("Unsupported Kubo version comparison.");
  return Math.sign(patchVersion(left) - patchVersion(right));
}
export function officialDownloadUrl(version: string, filename: string): string {
  return `https://github.com/ipfs/kubo/releases/download/${encodeURIComponent(`v${version}`)}/${encodeURIComponent(filename)}`;
}
export function assetName(version: string): string {
  const platform = process.platform === "win32" ? "windows" : process.platform;
  if (
    !["windows", "darwin", "linux"].includes(platform) ||
    !["x64", "arm64"].includes(process.arch)
  )
    throw new Error("Unsupported Kubo platform.");
  return `kubo_v${version}_${platform}-${process.arch === "x64" ? "amd64" : "arm64"}.${platform === "windows" ? "zip" : "tar.gz"}`;
}
function releaseAsset(value: unknown): KuboRelease | undefined {
  if (!value || typeof value !== "object")
    throw new Error("Invalid release metadata.");
  const data = value as Record<string, unknown>;
  if (
    typeof data.tag_name !== "string" ||
    typeof data.draft !== "boolean" ||
    typeof data.prerelease !== "boolean"
  )
    throw new Error("Invalid release metadata.");
  const version = data.tag_name.slice(1);
  if (
    data.draft ||
    data.prerelease ||
    data.tag_name !== `v${version}` ||
    !compatibleVersion(version)
  )
    return;
  if (!Array.isArray(data.assets)) throw new Error("Invalid release assets.");
  const filename = assetName(version);
  const assets = data.assets.filter(
    (asset: unknown) =>
      asset &&
      typeof asset === "object" &&
      (asset as Record<string, unknown>).name === filename,
  ) as Record<string, unknown>[];
  if (assets.length !== 1) return;
  const asset = assets[0]!;
  const url = officialDownloadUrl(version, filename);
  const rawUrl = `https://github.com/ipfs/kubo/releases/download/v${version}/${filename}`;
  if (
    typeof asset.digest !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(asset.digest) ||
    (asset.browser_download_url !== url &&
      asset.browser_download_url !== rawUrl) ||
    !Number.isSafeInteger(asset.size) ||
    typeof asset.size !== "number" ||
    asset.size <= 0 ||
    asset.size > 150 * 1024 * 1024
  )
    throw new Error("Official Kubo asset metadata is inconsistent.");
  const digest = asset.digest.slice(7);
  if (version === KUBO_VERSION && releaseDigests[filename] !== digest)
    throw new Error(
      "Official Kubo digest conflicts with the reviewed baseline.",
    );
  return { version, filename, digest, url, size: asset.size };
}
export async function sameVersionKuboArchive(
  version: string,
  selected?: KuboRelease,
  signal?: AbortSignal,
): Promise<KuboArchive | undefined> {
  signal?.throwIfAborted();
  if (!compatibleVersion(version))
    throw new Error("Unsupported Kubo verification version.");
  const known = enumeratedRelease(selected, version);
  if (known) return known;
  const filename = assetName(version);
  if (version === KUBO_VERSION) {
    const digest = releaseDigests[filename];
    if (!digest)
      throw new Error(
        "No reviewed official baseline digest for this platform.",
      );
    return {
      version,
      filename,
      digest,
      url: officialDownloadUrl(version, filename),
    };
  }
  const response = await fetch(
    `https://api.github.com/repos/ipfs/kubo/releases/tags/${encodeURIComponent(`v${version}`)}`,
    {
      redirect: "error",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000),
      headers: { accept: "application/vnd.github+json" },
    },
  );
  if (!response.ok) {
    await response.body?.cancel();
    return;
  }
  const archive = releaseAsset(await officialMetadata(response));
  if (!archive || archive.version !== version)
    throw new Error(
      "Trusted same-version official archive metadata is unavailable.",
    );
  return archive;
}
async function officialMetadata(response: Response): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (!response.body) throw new Error("Missing release metadata.");
  for await (const chunk of response.body as ReadableStream<Uint8Array>) {
    size += chunk.byteLength;
    if (size > 16 * 1024 * 1024)
      throw new Error("Release metadata exceeds limit.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}
export async function latestKuboRelease(
  signal?: AbortSignal,
): Promise<KuboRelease> {
  let latest: KuboRelease | undefined;
  const candidates = new Map<string, KuboRelease>();
  // Enumerate all pages: GitHub release ordering is publication order, not SemVer.
  for (let page = 1; page <= 100; page++) {
    const response = await fetch(
      `https://api.github.com/repos/ipfs/kubo/releases?per_page=100&page=${page}`,
      {
        redirect: "error",
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
          : AbortSignal.timeout(30_000),
        headers: { accept: "application/vnd.github+json" },
      },
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Official Kubo release metadata unavailable.");
    }
    const releases = await officialMetadata(response);
    if (!Array.isArray(releases))
      throw new Error("Invalid official release enumeration.");
    for (const value of releases) {
      const candidate = releaseAsset(value);
      if (candidate) {
        if (candidates.has(candidate.version))
          throw new Error("Duplicate official Kubo release version.");
        candidates.set(candidate.version, candidate);
      }
      if (
        candidate &&
        (!latest ||
          compareKuboVersions(candidate.version, latest.version) > 0 ||
          (compareKuboVersions(candidate.version, latest.version) === 0 &&
            candidate.version < latest.version))
      )
        latest = candidate;
    }
    if (releases.length < 100) {
      if (!latest)
        throw new Error("No verified compatible stable Kubo release.");
      enumerations.set(latest, candidates);
      return latest;
    }
  }
  throw new Error(
    "Official release pagination limit reached; latest version is unconfirmed.",
  );
}
export const releaseDigests: Readonly<Record<string, string>> = {
  "kubo_v0.43.2_darwin-amd64.tar.gz":
    "134fd3c2923936ff0b725986a86123d7d735fc6847cfc0f9a14881207f03a169",
  "kubo_v0.43.2_darwin-arm64.tar.gz":
    "62a0d2cdfdc831bb9e21b89d8d6c7cd1f3187ab42efc8a359482e7d9be75679a",
  "kubo_v0.43.2_linux-amd64.tar.gz":
    "94b3199660350530438be8bebf51e1e995d0bfae57184294c2f35b9a128378ca",
  "kubo_v0.43.2_linux-arm64.tar.gz":
    "5a9115f2d2ce64c60c3a9d0743c3e47d723bcd9b0fff76af730eab0b49c0be62",
  "kubo_v0.43.2_windows-amd64.zip":
    "cca66dedb6bd80d5d6c7ca6b08e574f3a9c74a0f7057f8ddf18f2bb7b073f59f",
  "kubo_v0.43.2_windows-arm64.zip":
    "7607e6f884fe4d4a4e2ebf8c76b58ca8ddb9c3b1cb84dddc29a799f7b99c4266",
};
