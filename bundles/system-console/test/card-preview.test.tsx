// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArtifactCard } from "../src/shared/ArtifactCard.js";
import { ConsoleApp } from "../src/shared/ConsoleApp.js";
import { FileInspector } from "../src/shared/FileInspector.js";
import type {
  ConsoleCardPreview,
  ConsoleClientPort,
  ConsoleFsEntry,
  ConsoleFsListResponse,
  InitialConsoleBootstrap,
  SwarmCatalogEntry,
  SwarmsResponse,
} from "../src/shared/model.js";

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

function makeLocalSwarm(): SwarmCatalogEntry {
  return {
    identityKey: "local:builtin",
    transport: "local",
    alias: "local",
    displayName: "local",
    disambiguator: "本机空间",
    url: null,
    owner: null,
    swarmId: "local",
    availability: "available",
    reachability: "not-applicable",
    trust: "not-applicable",
    read: "ok",
    write: "ok",
    lastSeq: null,
    lastHeadCid: null,
    observedAt: "2026-12-14T00:00:00.000Z",
    lastSuccessAt: "2026-12-14T00:00:00.000Z",
    lastFailureAt: null,
    stale: false,
    errorCode: null,
    errorMessage: null,
  };
}

function makeSwarmsResponse(): SwarmsResponse {
  return {
    snapshotVersion: 1,
    sampledAt: "2026-12-14T00:00:00.000Z",
    observedAt: "2026-12-14T00:00:00.000Z",
    items: [makeLocalSwarm()],
    defaultResolution: {
      status: "resolved",
      source: "config",
      rawValue: "local",
      identityKey: "local:builtin",
      reason: null,
    },
  };
}

function makeFilesBootstrap(): InitialConsoleBootstrap {
  return {
    config: {
      schemaVersion: 1,
      title: "IPAB System Console",
      defaultTab: "files",
    },
    overview: null,
    swarms: makeSwarmsResponse(),
    profile: {
      snapshotVersion: 1,
      sampledAt: "2026-12-14T00:00:00.000Z",
      displayName: "Wei",
    },
    error: null,
  };
}

function makeEntry(
  overrides: Partial<ConsoleFsEntry> & {
    readonly name: string;
    readonly path: string;
    readonly kind: ConsoleFsEntry["kind"];
  },
): ConsoleFsEntry {
  const cid =
    overrides.cid !== undefined
      ? overrides.cid
      : `bafy${overrides.name.replace(/[^a-z0-9]/gi, "").toLowerCase() || "item"}`;
  return {
    cid,
    contentLink: cid ? `ipfs://${cid}` : null,
    title: null,
    description: null,
    schemaCid: overrides.kind === "bundle" ? "bafyschema1" : null,
    size: overrides.kind === "file" ? 1024 : null,
    entryCount:
      overrides.kind === "dir" || overrides.kind === "bundle" ? 3 : null,
    available: true,
    unavailableReason: null,
    ...overrides,
  };
}

function makeLsResponse(
  path: string,
  entries: readonly ConsoleFsEntry[],
): ConsoleFsListResponse {
  return {
    snapshotVersion: 1,
    sampledAt: "2026-12-14T00:00:00.000Z",
    identityKey: "local:builtin",
    path,
    cid: "bafyroot",
    parentPath: path ? "" : null,
    isInsideBundle: false,
    entries,
    total: entries.length,
    truncated: false,
    nextCursor: null,
    source: "cache",
  };
}

function makePreview(
  overrides: Partial<ConsoleCardPreview> = {},
): ConsoleCardPreview {
  return {
    title: "Card Title",
    description: "Card summary description",
    layout: "compact",
    thumbnail: null,
    source: "preview-file",
    degradedReason: null,
    ...overrides,
  };
}

function makeClient(
  entriesByPath: Readonly<Record<string, readonly ConsoleFsEntry[]>>,
): ConsoleClientPort {
  const allEntries = Object.values(entriesByPath).flat();
  const byPath = new Map(allEntries.map((entry) => [entry.path, entry]));
  return {
    overview: vi.fn(() => Promise.reject(new Error("unused"))),
    swarms: vi.fn(() => Promise.resolve(makeSwarmsResponse())),
    profile: vi.fn(() =>
      Promise.resolve({
        snapshotVersion: 1,
        sampledAt: "2026-12-14T00:00:00.000Z",
        displayName: "Wei",
      }),
    ),
    fsLs: vi.fn<ConsoleClientPort["fsLs"]>(({ path = "" }) =>
      Promise.resolve(makeLsResponse(path, entriesByPath[path] ?? [])),
    ),
    fsStat: vi.fn<ConsoleClientPort["fsStat"]>(({ path }) => {
      const entry = byPath.get(path);
      if (!entry) {
        return Promise.reject(new Error(`Missing entry: ${path}`));
      }
      return Promise.resolve({
        snapshotVersion: 1,
        sampledAt: "2026-12-14T00:00:00.000Z",
        identityKey: "local:builtin",
        entry,
        source: "cache" as const,
      });
    }),
    fsSearch: vi.fn(),
    runs: vi.fn(),
    session: vi.fn(),
    setSessionNote: vi.fn(),
    sessionNoteHistory: vi.fn(),
    connections: vi.fn(),
    storage: vi.fn(),
    diagnostics: vi.fn(),
    log: vi.fn(),
    refresh: vi.fn(),
    closePreview: vi.fn(),
    closeCommit: vi.fn(),
    closeStatus: vi.fn(),
  };
}

describe(
  "System Console declarative card preview UI (TC-C23 & TC-C24)",
  { tags: ["mock"] },
  () => {
    beforeEach(() => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    });

    afterEach(() => {
      document.body.replaceChildren();
      vi.unstubAllGlobals();
    });

    it("toggles list/cards views, renders 40+ declarative cards with zero iframes, enforces explicit thumbnail.url, and falls back cleanly on img error (TC-C23)", async () => {
      const entries: ConsoleFsEntry[] = [];

      // 20 large cards with explicit thumbnail URLs
      for (let i = 0; i < 20; i++) {
        const cid = `bafylarge${String(i).padStart(2, "0")}`;
        entries.push(
          makeEntry({
            name: `large-${i}`,
            path: `large-${i}`,
            kind: "bundle",
            cid,
            title: `Large Bundle ${i}`,
            description: `Manifest description ${i}`,
            cardPreview: makePreview({
              title: `Large Card ${i}`,
              description: `Preview summary for large card ${i}`,
              layout: "large",
              thumbnail: {
                mimeType: "image/png",
                bytes: 2048,
                alt: i === 0 ? "" : `Cover ${i}`,
                width: i === 1 ? null : 1200,
                height: i === 1 ? null : 630,
                url: `http://127.0.0.1:43210/ui/preview/thumbnail/${cid}`,
              },
            }),
          }),
        );
      }

      // 10 compact cards: 5 with small thumbnails, 5 without thumbnails
      for (let i = 0; i < 10; i++) {
        const cid = `bafycompact${String(i).padStart(2, "0")}`;
        entries.push(
          makeEntry({
            name: `compact-${i}`,
            path: `compact-${i}`,
            kind: "bundle",
            cid,
            title: `Compact Bundle ${i}`,
            description: `Compact summary ${i}`,
            cardPreview: makePreview({
              title: `Compact Card ${i}`,
              description: `Compact card desc ${i}`,
              layout: "compact",
              thumbnail:
                i < 5
                  ? {
                      mimeType: "image/webp",
                      bytes: 1024,
                      alt: `Compact icon ${i}`,
                      width: 256,
                      height: 256,
                      url: `http://127.0.0.1:43210/ui/preview/thumbnail/${cid}`,
                    }
                  : null,
            }),
          }),
        );
      }

      // 8 legacy fallback bundles (4 manifest-fallback + 4 without cardPreview, including duplicate titles & blank URL)
      for (let i = 0; i < 8; i++) {
        const cid = `bafylegacy${String(i).padStart(2, "0")}`;
        entries.push(
          makeEntry({
            name: `legacy-${i}`,
            path: `legacy-${i}`,
            kind: "bundle",
            cid,
            title: i < 2 ? "Duplicate Note" : `Legacy Bundle ${i}`,
            description: i === 7 ? null : `Legacy description ${i}`,
            ...(i < 4
              ? {
                  cardPreview: makePreview({
                    title: i < 2 ? "Duplicate Note" : `Legacy Bundle ${i}`,
                    description: `Legacy description ${i}`,
                    layout: "compact",
                    thumbnail:
                      i === 3
                        ? {
                            mimeType: "image/png",
                            bytes: 512,
                            alt: "blank url",
                            width: 64,
                            height: 64,
                            url: "   ",
                          }
                        : null,
                    source: "manifest-fallback",
                    degradedReason: null,
                  }),
                }
              : {}),
          }),
        );
      }

      // 2 degraded bundles
      entries.push(
        makeEntry({
          name: "degraded-0",
          path: "degraded-0",
          kind: "bundle",
          cid: "bafydegraded0",
          title: "Degraded 0",
          description: "Degraded desc 0",
          cardPreview: makePreview({
            title: "Degraded 0",
            description: "Degraded desc 0",
            layout: "compact",
            thumbnail: null,
            source: "preview-file",
            degradedReason: "THUMBNAIL_MISSING",
          }),
        }),
        makeEntry({
          name: "degraded-1",
          path: "degraded-1",
          kind: "bundle",
          cid: null,
          title: "Unavailable Bundle",
          available: false,
          unavailableReason: "Missing block",
          cardPreview: makePreview({
            title: "Unavailable Bundle",
            description: "",
            layout: "compact",
            thumbnail: null,
            source: "manifest-fallback",
            degradedReason: "PREVIEW_UNAVAILABLE",
          }),
        }),
      );

      // 1 dir + 1 file + 1 special custom-endpoint thumbnail bundle
      entries.push(
        makeEntry({ name: "docs", path: "docs", kind: "dir" }),
        makeEntry({ name: "notes.txt", path: "notes.txt", kind: "file" }),
        makeEntry({
          name: "custom-endpoint-bundle",
          path: "custom-endpoint-bundle",
          kind: "bundle",
          cid: "bafycustomcid999",
          title: "Custom Endpoint Card",
          cardPreview: makePreview({
            title: "Custom Endpoint Card",
            description: "Verifies explicit thumbnail.url invariant",
            layout: "large",
            thumbnail: {
              mimeType: "image/jpeg",
              bytes: 3000,
              alt: "Custom cover",
              width: 800,
              height: 450,
              url: "http://127.0.0.1:43210/custom-endpoint/img",
            },
          }),
        }),
      );

      const client = makeClient({ "": entries });
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);

      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: makeFilesBootstrap(),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        // 1. Default list view has zero regression and renders all 43 items
        expect(
          container.querySelector('[data-testid="finder-list"]'),
        ).not.toBeNull();
        expect(
          container.querySelectorAll(
            '[data-testid="finder-list"] [role="option"]',
          ).length,
        ).toBe(43);
        expect(
          container.querySelector('[data-testid="artifact-card-grid"]'),
        ).toBeNull();

        // 2. Toggle to cards mode
        const cardsBtn = container.querySelector<HTMLButtonElement>(
          '[data-view-mode="cards"]',
        )!;
        await act(async () => {
          cardsBtn.click();
          await flush();
        });

        const grid = container.querySelector(
          '[data-testid="artifact-card-grid"]',
        )!;
        expect(grid).not.toBeNull();
        const cards = grid.querySelectorAll('[data-testid="artifact-card"]');
        expect(cards.length).toBe(43);
        expect(grid.querySelectorAll('[data-card-layout="large"]').length).toBe(
          21,
        );
        expect(
          grid.querySelectorAll('[data-card-layout="compact"]').length,
        ).toBe(22);

        // 3. Zero <iframe> elements anywhere, zero session tool calls
        expect(container.querySelectorAll("iframe").length).toBe(0);
        expect(client.session).not.toHaveBeenCalled();

        // 4. Verify <img> count (20 large + 5 compact + 1 custom = 26; blank-url entry must NOT fabricate URL)
        const images = [...grid.querySelectorAll<HTMLImageElement>("img")];
        expect(images.length).toBe(26);
        for (const img of images) {
          expect(img.getAttribute("loading")).toBe("lazy");
          expect(img.getAttribute("decoding")).toBe("async");
          expect(img.getAttribute("alt")?.length).toBeGreaterThan(0);
        }

        // Alt fallback to title when alt === ""
        const firstCardImg = grid.querySelector<HTMLImageElement>(
          '[data-entry-path="large-0"] img',
        )!;
        expect(firstCardImg.getAttribute("alt")).toBe("Large Card 0");
        expect(firstCardImg.getAttribute("width")).toBe("1200");
        expect(firstCardImg.getAttribute("height")).toBe("630");

        // Explicit custom URL invariant
        const customImg = grid.querySelector<HTMLImageElement>(
          '[data-entry-path="custom-endpoint-bundle"] img',
        )!;
        expect(customImg.getAttribute("src")).toBe(
          "http://127.0.0.1:43210/custom-endpoint/img",
        );

        // Blank thumbnail.url & legacy bundles never fabricate /ui/preview/thumbnail/
        expect(
          grid.querySelector('[data-entry-path="legacy-3"] img'),
        ).toBeNull();
        expect(
          grid.querySelector('[data-entry-path="legacy-4"] img'),
        ).toBeNull();

        // Duplicate name shows path hint, unavailable shows badge
        expect(
          grid.querySelector('[data-entry-path="legacy-0"] .artifact-card-path')
            ?.textContent,
        ).toBe("legacy-0");
        expect(
          grid.querySelector('[data-entry-path="degraded-1"]')?.textContent,
        ).toContain("不可用");

        // 5. Trigger onError on one card's <img> -> graceful fallback to EntryKindIcon, sibling cards unaffected
        await act(async () => {
          firstCardImg.dispatchEvent(new Event("error"));
          await flush();
        });
        expect(
          grid.querySelector('[data-entry-path="large-0"] img'),
        ).toBeNull();
        expect(
          grid.querySelector(
            '[data-entry-path="large-0"] .artifact-card-cover svg',
          ),
        ).not.toBeNull();
        expect(
          grid.querySelector('[data-entry-path="large-0"]')?.textContent,
        ).toContain("Large Card 0");
        expect(
          grid.querySelector('[data-entry-path="large-1"] img'),
        ).not.toBeNull();

        // Select a card and switch back to list view -> selection persists cleanly
        await act(async () => {
          (
            grid.querySelector('[data-entry-path="large-0"]') as HTMLElement
          ).click();
          await flush();
        });
        const listBtn = container.querySelector<HTMLButtonElement>(
          '[data-view-mode="list"]',
        )!;
        await act(async () => {
          listBtn.click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="finder-list"]'),
        ).not.toBeNull();
        expect(
          container
            .querySelector('[data-entry-path="large-0"]')
            ?.getAttribute("aria-selected"),
        ).toBe("true");
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("resets image error state when thumbnail.url changes on ArtifactCard", async () => {
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);

      const entryV1 = makeEntry({
        name: "note",
        path: "note",
        kind: "bundle",
        cid: "bafynote1",
        cardPreview: makePreview({
          title: "Note V1",
          description: "Version 1",
          layout: "large",
          thumbnail: {
            mimeType: "image/png",
            bytes: 100,
            alt: "v1",
            width: 100,
            height: 100,
            url: "http://127.0.0.1:43210/img-v1",
          },
        }),
      });

      const entryV2 = makeEntry({
        ...entryV1,
        cid: "bafynote2",
        cardPreview: makePreview({
          title: "Note V2",
          description: "Version 2",
          layout: "large",
          thumbnail: {
            mimeType: "image/png",
            bytes: 100,
            alt: "v2",
            width: 100,
            height: 100,
            url: "http://127.0.0.1:43210/img-v2",
          },
        }),
      });

      try {
        await act(async () => {
          root.render(
            createElement(ArtifactCard, {
              entry: entryV1,
              selected: false,
              onSelect: vi.fn(),
              onActivate: vi.fn(),
            }),
          );
          await flush();
        });

        const imgV1 = container.querySelector<HTMLImageElement>("img")!;
        expect(imgV1.getAttribute("src")).toBe("http://127.0.0.1:43210/img-v1");

        await act(async () => {
          imgV1.dispatchEvent(new Event("error"));
          await flush();
        });
        expect(container.querySelector("img")).toBeNull();

        await act(async () => {
          root.render(
            createElement(ArtifactCard, {
              entry: entryV2,
              selected: true,
              onSelect: vi.fn(),
              onActivate: vi.fn(),
            }),
          );
          await flush();
        });

        const imgV2 = container.querySelector<HTMLImageElement>("img")!;
        expect(imgV2).not.toBeNull();
        expect(imgV2.getAttribute("src")).toBe("http://127.0.0.1:43210/img-v2");
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("updates FileInspector thumbnail & degradation notice on single click, invokes onOpenEmbeddedBundle on double-click/Enter, and falls back safely without callback (TC-C24)", async () => {
      const bundleWithThumb = makeEntry({
        name: "deck",
        path: "deck",
        kind: "bundle",
        cid: "bafydeck1",
        title: "Q4 Architecture Deck",
        description: "Quarterly architecture review slides",
        cardPreview: makePreview({
          title: "Q4 Architecture Deck",
          description: "Quarterly architecture review slides",
          layout: "large",
          thumbnail: {
            mimeType: "image/png",
            bytes: 4096,
            alt: "Deck cover",
            width: 1280,
            height: 720,
            url: "http://127.0.0.1:43210/ui/preview/thumbnail/bafydeck1",
          },
          source: "preview-file",
          degradedReason: null,
        }),
      });

      const bundleDegraded = makeEntry({
        name: "legacy-svg",
        path: "legacy-svg",
        kind: "bundle",
        cid: "bafysvg1",
        title: "Legacy Diagram",
        description: "SVG thumbnail rejected safely",
        cardPreview: makePreview({
          title: "Legacy Diagram",
          description: "SVG thumbnail rejected safely",
          layout: "compact",
          thumbnail: null,
          source: "preview-file",
          degradedReason: "THUMBNAIL_MIME_UNSUPPORTED",
        }),
      });

      const subDir = makeEntry({
        name: "docs",
        path: "docs",
        kind: "dir",
        cid: "bafydocs1",
      });

      const plainFile = makeEntry({
        name: "readme.md",
        path: "readme.md",
        kind: "file",
        cid: "bafyreadme1",
      });

      const docsChild = makeEntry({
        name: "spec.md",
        path: "docs/spec.md",
        kind: "file",
        cid: "bafyspec1",
      });

      const client = makeClient({
        "": [bundleWithThumb, bundleDegraded, subDir, plainFile],
        docs: [docsChild],
      });

      const onOpenEmbeddedBundle = vi.fn();
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);

      try {
        // Part A: With onOpenEmbeddedBundle provided
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: makeFilesBootstrap(),
              client,
              pollIntervalMs: 60_000,
              onOpenEmbeddedBundle,
            }),
          );
          await flush();
        });

        await act(async () => {
          container
            .querySelector<HTMLButtonElement>('[data-view-mode="cards"]')!
            .click();
          await flush();
        });

        // 1. Single-click bundleWithThumb -> never spawns embedded session; shows inspector thumbnail
        const deckCard = container.querySelector<HTMLElement>(
          '[data-entry-path="deck"]',
        )!;
        await act(async () => {
          deckCard.click();
          await flush();
        });
        expect(onOpenEmbeddedBundle).toHaveBeenCalledTimes(0);

        const inspector = container.querySelector(
          '[data-testid="file-inspector"]',
        )!;
        const snapshotsEl = inspector.querySelector("ipab-bundle-snapshots")!;
        expect(snapshotsEl).not.toBeNull();
        const inspectorImg =
          snapshotsEl.shadowRoot?.querySelector<HTMLImageElement>("img") ??
          null;
        expect(inspectorImg).not.toBeNull();
        expect(inspectorImg!.getAttribute("src")).toBe(
          "http://127.0.0.1:43210/ui/preview/thumbnail/bafydeck1",
        );
        expect(inspectorImg!.getAttribute("alt")).toBe("Deck cover");
        expect(
          inspector.querySelector('[data-testid="inspector-preview-degraded"]'),
        ).toBeNull();

        // Trigger inspector action button -> invokes onOpenEmbeddedBundle
        await act(async () => {
          inspector
            .querySelector<HTMLButtonElement>(
              '[data-testid="open-embedded-bundle-btn"]',
            )!
            .click();
          await flush();
        });
        expect(onOpenEmbeddedBundle).toHaveBeenCalledTimes(1);
        expect(onOpenEmbeddedBundle).toHaveBeenLastCalledWith(bundleWithThumb);

        // Trigger inspector <img> onError -> cleanly removes broken image and renders retry placeholder
        await act(async () => {
          inspectorImg!.dispatchEvent(new Event("error"));
          await flush();
        });
        expect(snapshotsEl.shadowRoot?.querySelector("img")).toBeNull();
        expect(
          snapshotsEl.shadowRoot?.querySelector(
            '[data-part="error-placeholder"]',
          ),
        ).not.toBeNull();

        // 2. Single-click bundleDegraded -> shows title, description, CID & subtle degradedReason notice
        const degradedCard = container.querySelector<HTMLElement>(
          '[data-entry-path="legacy-svg"]',
        )!;
        await act(async () => {
          degradedCard.click();
          await flush();
        });
        expect(onOpenEmbeddedBundle).toHaveBeenCalledTimes(1);
        expect(inspector.textContent).toContain("Legacy Diagram");
        expect(inspector.textContent).toContain("bafysvg1");
        const degradedNotice = inspector.querySelector(
          '[data-testid="inspector-preview-degraded"]',
        )!;
        expect(degradedNotice).not.toBeNull();
        expect(degradedNotice.textContent).toContain(
          "THUMBNAIL_MIME_UNSUPPORTED",
        );

        // 3. Double-click bundleWithThumb -> calls onOpenEmbeddedBundle(bundleWithThumb)
        await act(async () => {
          deckCard.dispatchEvent(
            new MouseEvent("dblclick", { bubbles: true, cancelable: true }),
          );
          await flush();
        });
        expect(onOpenEmbeddedBundle).toHaveBeenCalledTimes(2);
        expect(onOpenEmbeddedBundle).toHaveBeenLastCalledWith(bundleWithThumb);

        // 4. Non-Enter key does not activate; Enter key on bundleDegraded calls onOpenEmbeddedBundle(bundleDegraded)
        await act(async () => {
          degradedCard.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
          );
          await flush();
        });
        expect(onOpenEmbeddedBundle).toHaveBeenCalledTimes(2);

        await act(async () => {
          degradedCard.focus();
          degradedCard.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "Enter",
              bubbles: true,
              cancelable: true,
            }),
          );
          await flush();
        });
        expect(onOpenEmbeddedBundle).toHaveBeenCalledTimes(3);
        expect(onOpenEmbeddedBundle).toHaveBeenLastCalledWith(bundleDegraded);

        // 5. Double-click plainFile -> selects it, never calls onOpenEmbeddedBundle
        const fileCard = container.querySelector<HTMLElement>(
          '[data-entry-path="readme.md"]',
        )!;
        await act(async () => {
          fileCard.dispatchEvent(
            new MouseEvent("dblclick", { bubbles: true, cancelable: true }),
          );
          await flush();
        });
        expect(onOpenEmbeddedBundle).toHaveBeenCalledTimes(3);
        expect(inspector.textContent).toContain("readme.md");

        // 6. Double-click subDir -> enters directory via fsLs, never calls onOpenEmbeddedBundle
        const dirCard = container.querySelector<HTMLElement>(
          '[data-entry-path="docs"]',
        )!;
        await act(async () => {
          dirCard.dispatchEvent(
            new MouseEvent("dblclick", { bubbles: true, cancelable: true }),
          );
          await flush();
        });
        expect(onOpenEmbeddedBundle).toHaveBeenCalledTimes(3);
        expect(client.fsLs).toHaveBeenCalledWith(
          expect.objectContaining({
            identityKey: "local:builtin",
            path: "docs",
          }),
          expect.any(AbortSignal),
        );
        expect(
          container.querySelector('[data-entry-path="docs/spec.md"]'),
        ).not.toBeNull();

        // Part B: Without onOpenEmbeddedBundle (decoupled fallback)
        await act(async () => {
          root.unmount();
          await flush();
        });

        const fallbackRoot = createRoot(container);
        try {
          await act(async () => {
            fallbackRoot.render(
              createElement(ConsoleApp, {
                initial: makeFilesBootstrap(),
                client,
                pollIntervalMs: 60_000,
              }),
            );
            await flush();
          });
          await act(async () => {
            container
              .querySelector<HTMLButtonElement>('[data-view-mode="cards"]')!
              .click();
            await flush();
          });

          const fallbackDeckCard = container.querySelector<HTMLElement>(
            '[data-entry-path="deck"]',
          )!;
          await act(async () => {
            fallbackDeckCard.dispatchEvent(
              new MouseEvent("dblclick", { bubbles: true, cancelable: true }),
            );
            fallbackDeckCard.dispatchEvent(
              new KeyboardEvent("keydown", {
                key: "Enter",
                bubbles: true,
                cancelable: true,
              }),
            );
            await flush();
          });

          const fallbackInspector = container.querySelector(
            '[data-testid="file-inspector"]',
          )!;
          expect(fallbackInspector.textContent).toContain(
            "Q4 Architecture Deck",
          );
          expect(
            fallbackInspector.querySelector(
              '[data-testid="open-embedded-bundle-btn"]',
            ),
          ).toBeNull();
        } finally {
          await act(async () => {
            fallbackRoot.unmount();
            await flush();
          });
        }
      } finally {
        container.remove();
      }
    });

    it("keeps DOM focus, roving tabIndex, and selectedPath synchronized across consecutive ArrowDown/ArrowUp/Home/End keys in both list and card views", async () => {
      const entries = [
        makeEntry({ name: "item-a", path: "item-a", kind: "file" }),
        makeEntry({ name: "item-b", path: "item-b", kind: "file" }),
        makeEntry({ name: "item-c", path: "item-c", kind: "file" }),
        makeEntry({ name: "item-d", path: "item-d", kind: "file" }),
      ];

      const client = makeClient({ "": entries });
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);

      const pressKeyOnActive = async (key: string) => {
        const active = document.activeElement as HTMLElement | null;
        expect(active).not.toBeNull();
        await act(async () => {
          active!.dispatchEvent(
            new KeyboardEvent("keydown", {
              key,
              bubbles: true,
              cancelable: true,
            }),
          );
          await flush();
        });
      };

      const expectActiveAndSelected = (
        listSelector: string,
        expectedPath: string,
      ) => {
        const options = [
          ...container.querySelectorAll<HTMLElement>(
            `${listSelector} [role="option"]`,
          ),
        ];
        expect(options.length).toBe(4);
        const expectedEl = options.find(
          (el) => el.getAttribute("data-entry-path") === expectedPath,
        );
        expect(expectedEl).toBeDefined();
        expect(document.activeElement).toBe(expectedEl);
        for (const el of options) {
          const isTarget = el === expectedEl;
          expect(el.getAttribute("aria-selected")).toBe(
            isTarget ? "true" : "false",
          );
          expect(el.getAttribute("tabindex")).toBe(isTarget ? "0" : "-1");
        }
      };

      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: makeFilesBootstrap(),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        // Initial roving tabIndex before selection: first item is 0, rest -1
        const initialRows = [
          ...container.querySelectorAll<HTMLElement>(
            '[data-testid="finder-list"] [role="option"]',
          ),
        ];
        expect(initialRows.map((el) => el.getAttribute("tabindex"))).toEqual([
          "0",
          "-1",
          "-1",
          "-1",
        ]);

        // List view: select and focus item-b, then ArrowDown -> ArrowUp returns to item-b (not item-a)
        const rowB = container.querySelector<HTMLElement>(
          '[data-testid="finder-list"] [data-entry-path="item-b"]',
        )!;
        await act(async () => {
          rowB.focus();
          rowB.click();
          await flush();
        });
        expectActiveAndSelected('[data-testid="finder-list"]', "item-b");

        await pressKeyOnActive("ArrowDown");
        expectActiveAndSelected('[data-testid="finder-list"]', "item-c");

        await pressKeyOnActive("ArrowUp");
        expectActiveAndSelected('[data-testid="finder-list"]', "item-b");

        // Consecutive ArrowDown moves item-b -> item-c -> item-d and clamps at item-d
        await pressKeyOnActive("ArrowDown");
        expectActiveAndSelected('[data-testid="finder-list"]', "item-c");

        await pressKeyOnActive("ArrowDown");
        expectActiveAndSelected('[data-testid="finder-list"]', "item-d");

        await pressKeyOnActive("ArrowDown");
        expectActiveAndSelected('[data-testid="finder-list"]', "item-d");

        // Home -> item-a, End -> item-d
        await pressKeyOnActive("Home");
        expectActiveAndSelected('[data-testid="finder-list"]', "item-a");

        await pressKeyOnActive("End");
        expectActiveAndSelected('[data-testid="finder-list"]', "item-d");

        // Card view: switch to cards mode and verify consistent keyboard navigation & focus sync
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>('[data-view-mode="cards"]')!
            .click();
          await flush();
        });

        const cardB = container.querySelector<HTMLElement>(
          '[data-testid="artifact-card-grid"] [data-entry-path="item-b"]',
        )!;
        await act(async () => {
          cardB.focus();
          cardB.click();
          await flush();
        });
        expectActiveAndSelected('[data-testid="artifact-card-grid"]', "item-b");

        await pressKeyOnActive("ArrowDown");
        expectActiveAndSelected('[data-testid="artifact-card-grid"]', "item-c");

        await pressKeyOnActive("ArrowDown");
        expectActiveAndSelected('[data-testid="artifact-card-grid"]', "item-d");

        await pressKeyOnActive("ArrowUp");
        expectActiveAndSelected('[data-testid="artifact-card-grid"]', "item-c");

        await pressKeyOnActive("ArrowLeft");
        expectActiveAndSelected('[data-testid="artifact-card-grid"]', "item-b");

        await pressKeyOnActive("ArrowRight");
        expectActiveAndSelected('[data-testid="artifact-card-grid"]', "item-c");

        await pressKeyOnActive("Home");
        expectActiveAndSelected('[data-testid="artifact-card-grid"]', "item-a");

        await pressKeyOnActive("End");
        expectActiveAndSelected('[data-testid="artifact-card-grid"]', "item-d");
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("keeps ArtifactCard strictly thumbnail-only and never renders snapshots or <ipab-bundle-snapshots> (TC-08.1)", async () => {
      const multiSnapshotEntry = makeEntry({
        name: "order-uml",
        path: "order-uml",
        kind: "bundle",
        cid: "bafyuml1",
        title: "Order Domain Architecture",
        cardPreview: makePreview({
          title: "Order Domain Architecture",
          description: "State machine and payment sequence",
          layout: "large",
          thumbnail: {
            mimeType: "image/png",
            bytes: 2048,
            alt: "Order UML thumb",
            width: 640,
            height: 360,
            url: "/ui/preview/thumbnail/bafyuml1",
          },
          snapshots: [
            {
              id: "state-order",
              title: "Order State Machine",
              alt: "Order state flow",
              width: 1200,
              height: 800,
              mimeType: "image/svg+xml",
              url: "/ui/preview/snapshot/bafyuml1/state-order",
            },
            {
              id: "seq-payment",
              title: "Payment Sequence",
              alt: "Payment sequence flow",
              width: 1440,
              height: 900,
              mimeType: "image/png",
              url: "/ui/preview/snapshot/bafyuml1/seq-payment",
            },
          ],
        }),
      });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ArtifactCard, {
              entry: multiSnapshotEntry,
              selected: false,
              onSelect: vi.fn(),
              onActivate: vi.fn(),
            }),
          );
          await flush();
        });

        expect(container.querySelector("ipab-bundle-snapshots")).toBeNull();
        const imgs = [...container.querySelectorAll<HTMLImageElement>("img")];
        expect(imgs.length).toBe(1);
        expect(imgs[0]!.getAttribute("src")).toBe(
          "/ui/preview/thumbnail/bafyuml1",
        );
        expect(
          imgs.some((img) =>
            (img.getAttribute("src") ?? "").includes("/ui/preview/snapshot/"),
          ),
        ).toBe(false);
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("renders <BundleSnapshotsView mode='gallery' /> in FileInspector for multi-snapshot switching and falls back to thumbnail for legacy bundles (TC-08.2)", async () => {
      const multiSnapshotEntry = makeEntry({
        name: "order-uml",
        path: "order-uml",
        kind: "bundle",
        cid: "bafyuml1",
        title: "Order Domain Architecture",
        cardPreview: makePreview({
          title: "Order Domain Architecture",
          description: "State machine and payment sequence",
          layout: "large",
          thumbnail: {
            mimeType: "image/png",
            bytes: 2048,
            alt: "Order UML thumb",
            width: 640,
            height: 360,
            url: "/ui/preview/thumbnail/bafyuml1",
          },
          snapshots: [
            {
              id: "state-order",
              title: "Order State Machine",
              alt: "Order state flow",
              width: 1200,
              height: 800,
              mimeType: "image/svg+xml",
              url: "/ui/preview/snapshot/bafyuml1/state-order",
            },
            {
              id: "seq-payment",
              title: "Payment Sequence",
              alt: "Payment sequence flow",
              width: 1440,
              height: 900,
              mimeType: "image/png",
              url: "/ui/preview/snapshot/bafyuml1/seq-payment",
            },
          ],
        }),
      });

      const legacyEntry = makeEntry({
        name: "legacy-deck",
        path: "legacy-deck",
        kind: "bundle",
        cid: "bafylegacydeck",
        title: "Legacy Deck",
        cardPreview: makePreview({
          title: "Legacy Deck",
          description: "Thumbnail only",
          layout: "large",
          thumbnail: {
            mimeType: "image/png",
            bytes: 1024,
            alt: "Legacy cover",
            width: 800,
            height: 450,
            url: "/ui/preview/thumbnail/bafylegacydeck",
          },
          snapshots: [],
        }),
      });

      const onOpenEmbeddedBundle = vi.fn();
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);

      try {
        // 1. Multi-snapshot bundle in FileInspector
        await act(async () => {
          root.render(
            createElement(FileInspector, {
              swarmName: "local",
              entry: multiSnapshotEntry,
              statResponse: null,
              statLoading: false,
              statError: null,
              onRetryStat: vi.fn(),
              onEnterBundle: vi.fn(),
              onOpenEmbeddedBundle,
              isNarrow: false,
            }),
          );
          await flush();
        });

        const snapshotsEl = container.querySelector("ipab-bundle-snapshots")!;
        expect(snapshotsEl).not.toBeNull();
        const shadow = snapshotsEl.shadowRoot!;
        expect(shadow).not.toBeNull();

        const firstImg = shadow.querySelector<HTMLImageElement>("img")!;
        expect(firstImg).not.toBeNull();
        expect(firstImg.getAttribute("src")).toBe(
          "/ui/preview/snapshot/bafyuml1/state-order",
        );
        expect(firstImg.getAttribute("alt")).toBe("Order state flow");
        expect(shadow.querySelector('[data-part="nav"]')).not.toBeNull();

        // Click Next to switch to second snapshot
        const nextBtn = shadow.querySelector<HTMLButtonElement>(
          '[data-action="next"]',
        )!;
        expect(nextBtn).not.toBeNull();
        await act(async () => {
          nextBtn.click();
          await flush();
        });

        const secondImg = shadow.querySelector<HTMLImageElement>("img")!;
        expect(secondImg.getAttribute("src")).toBe(
          "/ui/preview/snapshot/bafyuml1/seq-payment",
        );
        expect(secondImg.getAttribute("alt")).toBe("Payment sequence flow");

        // Existing "Open App" action button remains functional
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="open-embedded-bundle-btn"]',
            )!
            .click();
          await flush();
        });
        expect(onOpenEmbeddedBundle).toHaveBeenCalledTimes(1);
        expect(onOpenEmbeddedBundle).toHaveBeenCalledWith(multiSnapshotEntry);

        // 2. Legacy bundle without snapshots -> falls back gracefully to thumbnail without pager
        await act(async () => {
          root.render(
            createElement(FileInspector, {
              swarmName: "local",
              entry: legacyEntry,
              statResponse: null,
              statLoading: false,
              statError: null,
              onRetryStat: vi.fn(),
              onEnterBundle: vi.fn(),
              onOpenEmbeddedBundle,
              isNarrow: false,
            }),
          );
          await flush();
        });

        const legacySnapshotsEl = container.querySelector(
          "ipab-bundle-snapshots",
        )!;
        expect(legacySnapshotsEl).not.toBeNull();
        const legacyShadow = legacySnapshotsEl.shadowRoot!;
        const legacyImg = legacyShadow.querySelector<HTMLImageElement>("img")!;
        expect(legacyImg).not.toBeNull();
        expect(legacyImg.getAttribute("src")).toBe(
          "/ui/preview/thumbnail/bafylegacydeck",
        );
        expect(legacyImg.getAttribute("alt")).toBe("Legacy cover");
        expect(legacyShadow.querySelector('[data-part="nav"]')).toBeNull();
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });
  },
);
