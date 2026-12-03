import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assetName,
  compatibleVersion,
  compareKuboVersions,
  enumeratedRelease,
  KUBO_VERSION,
  latestKuboRelease,
  officialDownloadUrl,
  sameVersionKuboArchive,
  releaseDigests,
} from "../src/kubo-release.js";

function release(version: string) {
  const name = assetName(version);
  return {
    tag_name: `v${version}`,
    draft: false,
    prerelease: false,
    assets: [
      {
        name,
        digest: `sha256:${version === KUBO_VERSION ? releaseDigests[name] : "a".repeat(64)}`,
        size: 123,
        browser_download_url: officialDownloadUrl(version, name),
      },
    ],
  };
}
describe(
  "official compatible Kubo release selection",
  { tags: ["mock"] },
  () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });
    it("uses standard zero-major caret bounds and excludes noncanonical/prerelease versions", () => {
      for (const version of [
        "0.43.2",
        "0.43.3",
        "0.43.10",
        "0.43.2+001",
        "0.43.3+linux.000",
      ])
        expect(compatibleVersion(version)).toBe(true);
      for (const version of [
        "0.43.1",
        "0.44.0",
        "1.43.2",
        "0.43.02",
        "0.43.3-rc.0",
        "0.43.3+",
        "0.43.3+build..meta",
        "0.43.3-rc.0+build",
        "0.43.999999999999999999",
      ])
        expect(compatibleVersion(version)).toBe(false);
    });
    it("ignores build metadata in precedence, accepts canonical encoded official assets and breaks equivalent-release ties deterministically", async () => {
      expect(compareKuboVersions("0.43.3+build.1", "0.43.3+build.999")).toBe(0);
      expect(compareKuboVersions("0.43.10+build.1", "0.43.9+build.999")).toBe(
        1,
      );
      for (const versions of [
        ["0.43.3+z", "0.43.3+a"],
        ["0.43.3+a", "0.43.3+z"],
      ]) {
        vi.stubGlobal(
          "fetch",
          vi
            .fn<typeof fetch>()
            .mockResolvedValue(Response.json(versions.map(release))),
        );
        const selected = await latestKuboRelease();
        expect(selected.version).toBe("0.43.3+a");
        expect(selected.url).toContain("v0.43.3%2Ba");
        expect(selected.url).toContain("kubo_v0.43.3%2Ba_");
      }
      vi.stubGlobal(
        "fetch",
        vi
          .fn<typeof fetch>()
          .mockResolvedValue(
            Response.json([release("0.43.3+build"), release("0.43.3")]),
          ),
      );
      expect((await latestKuboRelease()).version).toBe("0.43.3");
    });
    it("uses reviewed baseline evidence without claiming latest and requests exact-version metadata rather than substituting a newer archive", async () => {
      const network = vi
        .fn<typeof fetch>()
        .mockRejectedValue(new Error("metadata offline"));
      vi.stubGlobal("fetch", network);
      const baseline = await sameVersionKuboArchive(KUBO_VERSION);
      expect(baseline?.version).toBe(KUBO_VERSION);
      expect(baseline?.url).toBe(
        officialDownloadUrl(KUBO_VERSION, assetName(KUBO_VERSION)),
      );
      expect(network).not.toHaveBeenCalled();
      network.mockResolvedValueOnce(Response.json(release("0.43.3")));
      const newer = {
        version: "0.43.4",
        filename: assetName("0.43.4"),
        digest: "a".repeat(64),
        size: 123,
        url: officialDownloadUrl("0.43.4", assetName("0.43.4")),
      };
      expect((await sameVersionKuboArchive("0.43.3", newer))?.version).toBe(
        "0.43.3",
      );
      expect(network).toHaveBeenCalledWith(
        "https://api.github.com/repos/ipfs/kubo/releases/tags/v0.43.3",
        expect.objectContaining({ redirect: "error" }),
      );
      network.mockResolvedValueOnce(new Response("", { status: 404 }));
      expect(await sameVersionKuboArchive("0.43.3", newer)).toBeUndefined();
    });
    it("enumerates beyond the first page and orders versions numerically, not publication order", async () => {
      const first = Array.from({ length: 100 }, (_, index) => ({
        ...release("0.42.1"),
        tag_name: `v0.42.${index}`,
      }));
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(first))
        .mockResolvedValueOnce(
          Response.json([
            release("0.43.9"),
            { ...release("0.43.20"), prerelease: true },
            release("0.43.10"),
            { ...release("0.43.21"), draft: true },
            release("0.44.0"),
            release("0.43.2"),
          ]),
        );
      vi.stubGlobal("fetch", fetcher);
      const selected = await latestKuboRelease();
      expect(selected.version).toBe("0.43.10");
      expect(enumeratedRelease(selected, "0.43.9")?.version).toBe("0.43.9");
      expect(fetcher.mock.calls.map((call) => call[0])).toEqual([
        "https://api.github.com/repos/ipfs/kubo/releases?per_page=100&page=1",
        "https://api.github.com/repos/ipfs/kubo/releases?per_page=100&page=2",
      ]);
      expect(fetcher.mock.calls[0]?.[1]?.redirect).toBe("error");
    });
    it.each(["url", "digest", "size", "baseline"] as const)(
      "refuses inconsistent trusted metadata (%s), rather than falling back to an older release",
      async (kind) => {
        const candidate = release(kind === "baseline" ? "0.43.2" : "0.43.3");
        const asset = candidate.assets[0]!;
        if (kind === "url")
          asset.browser_download_url = "https://untrusted.example/kubo.zip";
        if (kind === "digest") asset.digest = "sha256:not-a-digest";
        if (kind === "size") asset.size = 0;
        if (kind === "baseline") asset.digest = `sha256:${"b".repeat(64)}`;
        vi.stubGlobal(
          "fetch",
          vi.fn<typeof fetch>().mockResolvedValue(Response.json([candidate])),
        );
        await expect(latestKuboRelease()).rejects.toThrow(/metadata|digest/i);
      },
    );
    it("skips a candidate with no asset for this platform but refuses duplicate platform assets", async () => {
      vi.stubGlobal(
        "fetch",
        vi
          .fn<typeof fetch>()
          .mockResolvedValue(
            Response.json([
              { ...release("0.43.3"), assets: [] },
              release("0.43.2"),
            ]),
          ),
      );
      expect((await latestKuboRelease()).version).toBe("0.43.2");
      const duplicate = release("0.43.3");
      duplicate.assets.push(duplicate.assets[0]!);
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>().mockResolvedValue(Response.json([duplicate])),
      );
      await expect(latestKuboRelease()).rejects.toThrow("No verified");
    });
    it("does not assert latest when pagination/network/enumeration is incomplete", async () => {
      vi.stubGlobal(
        "fetch",
        vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(
            Response.json(
              Array.from({ length: 100 }, (_, index) => ({
                ...release("0.42.1"),
                tag_name: `v0.42.${index}`,
              })),
            ),
          )
          .mockResolvedValueOnce(new Response("", { status: 503 })),
      );
      await expect(latestKuboRelease()).rejects.toThrow("unavailable");
      vi.stubGlobal(
        "fetch",
        vi
          .fn<typeof fetch>()
          .mockResolvedValue(Response.json({ releases: [] })),
      );
      await expect(latestKuboRelease()).rejects.toThrow("enumeration");

      expect(() => compareKuboVersions("0.41.0", "0.43.2")).toThrow(
        "Unsupported Kubo version",
      );
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null)),
      );
      await expect(sameVersionKuboArchive("0.43.3")).rejects.toThrow(
        "Missing release metadata",
      );
      vi.stubGlobal(
        "fetch",
        vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(Response.json(release("0.43.4"))),
      );
      await expect(sameVersionKuboArchive("0.43.3")).rejects.toThrow(
        "Trusted same-version",
      );
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json([null])),
      );
      await expect(latestKuboRelease()).rejects.toThrow(
        "Invalid release metadata",
      );
      vi.stubGlobal(
        "fetch",
        vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(Response.json([{ tag_name: 123 }])),
      );
      await expect(latestKuboRelease()).rejects.toThrow(
        "Invalid release metadata",
      );
    });
  },
);
