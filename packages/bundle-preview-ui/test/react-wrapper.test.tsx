// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SNAPSHOTS_TAG_NAME } from "../src/index.js";
import type {
  IpabBundleSnapshotsElement,
  SnapshotDisplayItem,
} from "../src/index.js";
import { BundleSnapshotsView } from "../src/react.js";

const SNAPSHOTS: readonly SnapshotDisplayItem[] = [
  {
    id: "state-order",
    title: "Order State Machine",
    mimeType: "image/svg+xml",
    width: 1200,
    height: 800,
  },
  {
    id: "seq-payment",
    title: "Payment Sequence",
    mimeType: "image/png",
    width: 1440,
    height: 900,
  },
];

describe(
  "BundleSnapshotsView React wrapper (TC-07)",
  { tags: ["unit"] },
  () => {
    let host: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
      (
        globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
      ).IS_REACT_ACT_ENVIRONMENT = true;
      host = document.createElement("div");
      document.body.appendChild(host);
      root = createRoot(host);
    });

    afterEach(() => {
      act(() => {
        root.unmount();
      });
      host.remove();
    });

    it("mounts <ipab-bundle-snapshots>, forwards className/style, and lazy-resolves only active snapshot", () => {
      const resolver = vi.fn<(item: SnapshotDisplayItem) => string>(
        (item) => `/react-src/${item.id}`,
      );
      const onSelect = vi.fn<(snapshotId: string) => void>();

      act(() => {
        root.render(
          <BundleSnapshotsView
            mode="gallery"
            snapshots={SNAPSHOTS}
            resolveSnapshotSrc={resolver}
            onSelect={onSelect}
            className="custom-preview"
            style={{ maxWidth: 480 }}
          />,
        );
      });

      const el = host.querySelector<IpabBundleSnapshotsElement>(
        DEFAULT_SNAPSHOTS_TAG_NAME,
      );
      expect(el).not.toBeNull();
      expect(el?.className).toBe("custom-preview");
      expect(el?.style.maxWidth).toBe("480px");

      const shadow = el?.shadowRoot;
      expect(shadow).not.toBeNull();
      expect(resolver).toHaveBeenCalledTimes(1);
      expect(resolver).toHaveBeenCalledWith(SNAPSHOTS[0]);
      expect(
        shadow?.querySelector<HTMLImageElement>("img")?.getAttribute("src"),
      ).toBe("/react-src/state-order");

      // Click Next inside Shadow DOM -> resolves second item on demand
      act(() => {
        shadow
          ?.querySelector<HTMLButtonElement>('[data-action="next"]')
          ?.click();
      });

      expect(onSelect).toHaveBeenCalledWith("seq-payment");
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(resolver).toHaveBeenLastCalledWith(SNAPSHOTS[1]);
      expect(
        shadow?.querySelector<HTMLImageElement>("img")?.getAttribute("src"),
      ).toBe("/react-src/seq-payment");
    });

    it("supports controlled activeId state updates and thumbnail/empty fallbacks", () => {
      function ControlledHarness() {
        const [activeId, setActiveId] = useState("state-order");
        return (
          <BundleSnapshotsView
            mode="gallery"
            snapshots={SNAPSHOTS.map((item) => ({
              ...item,
              src: `/img/${item.id}.png`,
            }))}
            activeId={activeId}
            onSelect={setActiveId}
            showCaption
          />
        );
      }

      act(() => {
        root.render(<ControlledHarness />);
      });

      const el = host.querySelector<IpabBundleSnapshotsElement>(
        DEFAULT_SNAPSHOTS_TAG_NAME,
      );
      const shadow = el?.shadowRoot;
      expect(shadow?.querySelector('[data-part="counter"]')?.textContent).toBe(
        "1 / 2",
      );

      act(() => {
        shadow
          ?.querySelector<HTMLButtonElement>('[data-action="next"]')
          ?.click();
      });

      expect(shadow?.querySelector('[data-part="counter"]')?.textContent).toBe(
        "2 / 2",
      );
      expect(shadow?.querySelector('[data-part="caption"]')?.textContent).toBe(
        "Payment Sequence",
      );

      // Re-render with empty snapshots + thumbnail
      act(() => {
        root.render(
          <BundleSnapshotsView
            snapshots={[]}
            thumbnail={{ src: "/thumb.png", alt: "Cover" }}
          />,
        );
      });
      const thumbShadow = host.querySelector<IpabBundleSnapshotsElement>(
        DEFAULT_SNAPSHOTS_TAG_NAME,
      )?.shadowRoot;
      expect(thumbShadow?.querySelector('[data-part="nav"]')).toBeNull();
      expect(
        thumbShadow
          ?.querySelector<HTMLImageElement>("img")
          ?.getAttribute("src"),
      ).toBe("/thumb.png");

      // Re-render with empty snapshots + no thumbnail
      act(() => {
        root.render(
          <BundleSnapshotsView
            snapshots={[]}
            thumbnail={null}
            emptyLabel="Empty preview"
          />,
        );
      });
      expect(thumbShadow?.querySelector("img")).toBeNull();
      expect(
        thumbShadow?.querySelector('[data-part="empty"]')?.textContent,
      ).toBe("Empty preview");
    });
  },
);
