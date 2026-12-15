// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_EMPTY_LABEL,
  DEFAULT_SNAPSHOTS_TAG_NAME,
  IpabBundleSnapshotsElement,
  registerBundleSnapshotsElement,
} from "../src/index.js";
import type {
  SnapshotDisplayItem,
  SnapshotSelectEventDetail,
  SnapshotThumbnailItem,
} from "../src/index.js";

const THREE_SNAPSHOTS: readonly SnapshotDisplayItem[] = [
  {
    id: "state-order",
    title: "Order State Machine",
    src: "/ui/preview/snapshot/bafytest/state-order",
    alt: "Order lifecycle state diagram",
    width: 1200,
    height: 800,
    mimeType: "image/svg+xml",
  },
  {
    id: "seq-payment",
    title: "Payment Callback Sequence",
    src: "/ui/preview/snapshot/bafytest/seq-payment",
    alt: "Payment gateway callback sequence",
    width: 1440,
    height: 900,
    mimeType: "image/png",
  },
  {
    id: "slide-summary",
    title: "Executive Summary",
    src: "/ui/preview/snapshot/bafytest/slide-summary",
    width: 1920,
    height: 1080,
    mimeType: "image/webp",
  },
];

const TEN_SNAPSHOTS: readonly SnapshotDisplayItem[] = Array.from(
  { length: 10 },
  (_, index) => ({
    id: `slide-${String(index + 1).padStart(2, "0")}`,
    title: `Slide ${String(index + 1)}`,
    src: `/ui/preview/snapshot/bafydeck/slide-${String(index + 1).padStart(2, "0")}`,
    width: 1920,
    height: 1080,
    mimeType: index % 2 === 0 ? "image/webp" : "image/svg+xml",
  }),
);

const THUMBNAIL: SnapshotThumbnailItem = {
  src: "/ui/preview/thumb/bafytest",
  alt: "Order architecture thumbnail",
  width: 640,
  height: 360,
};

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function createElement(): IpabBundleSnapshotsElement {
  registerBundleSnapshotsElement();
  const el = document.createElement(
    DEFAULT_SNAPSHOTS_TAG_NAME,
  ) as IpabBundleSnapshotsElement;
  document.body.appendChild(el);
  return el;
}

function getShadow(el: IpabBundleSnapshotsElement): ShadowRoot {
  const shadow = el.shadowRoot;
  if (!shadow) {
    throw new Error("Expected open shadow root");
  }
  return shadow;
}

function assertStrictImgOnly(shadow: ShadowRoot): void {
  expect(shadow.querySelector("svg")).toBeNull();
  expect(shadow.querySelector("object")).toBeNull();
  expect(shadow.querySelector("embed")).toBeNull();
  expect(shadow.querySelector("iframe")).toBeNull();
}

describe("IpabBundleSnapshotsElement (TC-07)", { tags: ["unit"] }, () => {
  beforeEach(() => {
    document.body.replaceChildren();
    registerBundleSnapshotsElement();
  });

  afterEach(() => {
    document.body.replaceChildren();
  });

  it("registers custom element idempotently", () => {
    expect(registerBundleSnapshotsElement()).toBe(true);
    expect(customElements.get(DEFAULT_SNAPSHOTS_TAG_NAME)).toBe(
      IpabBundleSnapshotsElement,
    );
  });

  it("TC-07.1: gallery mode supports Prev/Next, keyboard ArrowLeft/ArrowRight, tabs, and uncontrolled events", () => {
    const el = createElement();
    const selectedFromEvent: string[] = [];
    const onSelect = vi.fn<(id: string) => void>();

    el.addEventListener("snapshot-select", (event) => {
      const detail = (event as CustomEvent<SnapshotSelectEventDetail>).detail;
      selectedFromEvent.push(detail.snapshotId);
    });

    el.mode = "gallery";
    el.defaultActiveId = "state-order";
    el.showCaption = true;
    el.onSelect = onSelect;
    el.snapshots = THREE_SNAPSHOTS;

    const shadow = getShadow(el);
    expect(el.mode).toBe("gallery");
    expect(el.snapshots).toBe(THREE_SNAPSHOTS);
    expect(el.defaultActiveId).toBe("state-order");
    expect(el.showCaption).toBe(true);

    // Initial state: 1 / 3, SVG backdrop set, caption visible, Prev disabled
    expect(shadow.querySelector('[data-part="counter"]')?.textContent).toBe(
      "1 / 3",
    );
    expect(
      shadow.querySelector('[data-part="stage"]')?.getAttribute("data-svg"),
    ).toBe("true");
    expect(shadow.querySelector('[data-part="caption"]')?.textContent).toBe(
      "Order State Machine",
    );
    expect(
      shadow.querySelector<HTMLButtonElement>('[data-action="prev"]')?.disabled,
    ).toBe(true);
    expect(
      shadow.querySelector<HTMLButtonElement>('[data-action="next"]')?.disabled,
    ).toBe(false);

    // Inline tabs for <= 6 snapshots with titles
    const tabs = shadow.querySelectorAll<HTMLButtonElement>(
      '[data-part="tabs"] [role="tab"]',
    );
    expect(tabs.length).toBe(3);
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");

    // Click Next -> 2 / 3
    shadow.querySelector<HTMLButtonElement>('[data-action="next"]')?.click();
    expect(shadow.querySelector('[data-part="counter"]')?.textContent).toBe(
      "2 / 3",
    );
    expect(
      shadow.querySelector<HTMLImageElement>("img")?.getAttribute("src"),
    ).toBe("/ui/preview/snapshot/bafytest/seq-payment");

    // Keyboard ArrowRight -> 3 / 3
    const rootDiv = shadow.querySelector<HTMLDivElement>(".root");
    rootDiv?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    expect(shadow.querySelector('[data-part="counter"]')?.textContent).toBe(
      "3 / 3",
    );
    expect(
      shadow.querySelector<HTMLButtonElement>('[data-action="next"]')?.disabled,
    ).toBe(true);

    // Keyboard ArrowLeft -> 2 / 3
    rootDiv?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
    );
    expect(shadow.querySelector('[data-part="counter"]')?.textContent).toBe(
      "2 / 3",
    );

    // Click Prev -> 1 / 3
    shadow.querySelector<HTMLButtonElement>('[data-action="prev"]')?.click();
    expect(shadow.querySelector('[data-part="counter"]')?.textContent).toBe(
      "1 / 3",
    );

    // Click tab directly -> slide-summary
    shadow
      .querySelector<HTMLButtonElement>(
        '[data-part="tabs"] [data-snapshot-id="slide-summary"]',
      )
      ?.click();
    expect(shadow.querySelector('[data-part="counter"]')?.textContent).toBe(
      "3 / 3",
    );

    expect(selectedFromEvent).toEqual([
      "seq-payment",
      "slide-summary",
      "seq-payment",
      "state-order",
      "slide-summary",
    ]);
    expect(onSelect).toHaveBeenCalledTimes(5);
  });

  it("TC-07.1: gallery mode switches to select dropdown when snapshots.length > 6 and supports controlled activeId", () => {
    const el = createElement();
    const onSelect = vi.fn<(id: string) => void>();
    el.mode = "gallery";
    el.snapshots = TEN_SNAPSHOTS;
    el.activeId = "slide-02";
    el.onSelect = onSelect;

    const shadow = getShadow(el);
    expect(shadow.querySelector('[data-part="tabs"]')).toBeNull();

    const select = shadow.querySelector<HTMLSelectElement>(
      '[data-part="select"]',
    );
    expect(select).not.toBeNull();
    expect(select?.options.length).toBe(10);
    expect(select?.value).toBe("slide-02");
    expect(shadow.querySelector('[data-part="counter"]')?.textContent).toBe(
      "2 / 10",
    );

    // Controlled mode: selecting emits onSelect but does not mutate view until activeId prop updates
    if (select) {
      select.value = "slide-07";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }
    expect(onSelect).toHaveBeenCalledWith("slide-07");
    expect(shadow.querySelector('[data-part="counter"]')?.textContent).toBe(
      "2 / 10",
    );

    // Host updates activeId
    el.activeId = "slide-07";
    expect(shadow.querySelector('[data-part="counter"]')?.textContent).toBe(
      "7 / 10",
    );
    expect(
      shadow.querySelector<HTMLImageElement>("img")?.getAttribute("src"),
    ).toBe("/ui/preview/snapshot/bafydeck/slide-07");
  });

  it("TC-07.1: gallery hides navigation bar when only 1 snapshot exists", () => {
    const el = createElement();
    el.mode = "gallery";
    el.snapshots = [THREE_SNAPSHOTS[0]!];

    const shadow = getShadow(el);
    expect(shadow.querySelector('[data-part="nav"]')).toBeNull();
    expect(shadow.querySelectorAll("img").length).toBe(1);
  });

  it("TC-07.1: single mode renders target snapshot without pager and supports optional showCaption", () => {
    const el = createElement();
    el.mode = "single";
    el.snapshots = THREE_SNAPSHOTS;
    el.activeId = "seq-payment";
    el.showCaption = true;

    const shadow = getShadow(el);
    expect(shadow.querySelector('[data-part="nav"]')).toBeNull();
    expect(shadow.querySelectorAll("img").length).toBe(1);
    expect(
      shadow.querySelector<HTMLImageElement>("img")?.getAttribute("src"),
    ).toBe("/ui/preview/snapshot/bafytest/seq-payment");
    expect(shadow.querySelector('[data-part="caption"]')?.textContent).toBe(
      "Payment Callback Sequence",
    );

    el.showCaption = false;
    expect(shadow.querySelector('[data-part="caption"]')).toBeNull();
  });

  it("TC-07.1: strip mode renders ordered filmstrip cards and emits snapshot-select on click", () => {
    const el = createElement();
    const events: string[] = [];
    const onSelect = vi.fn<(id: string) => void>();
    el.addEventListener("snapshot-select", (event) => {
      events.push(
        (event as CustomEvent<SnapshotSelectEventDetail>).detail.snapshotId,
      );
    });

    el.mode = "strip";
    el.snapshots = THREE_SNAPSHOTS;
    el.onSelect = onSelect;

    const shadow = getShadow(el);
    const items = shadow.querySelectorAll<HTMLButtonElement>(
      '[data-part="strip-item"]',
    );
    expect(items.length).toBe(3);
    expect(items[0]?.getAttribute("data-snapshot-id")).toBe("state-order");
    expect(items[0]?.getAttribute("aria-current")).toBe("true");
    expect(items[1]?.getAttribute("data-snapshot-id")).toBe("seq-payment");

    const imgs = shadow.querySelectorAll<HTMLImageElement>("img");
    expect(imgs.length).toBe(3);
    for (const img of imgs) {
      expect(img.getAttribute("loading")).toBe("lazy");
      expect(img.getAttribute("decoding")).toBe("async");
    }

    items[2]?.click();
    expect(events).toEqual(["slide-summary"]);
    expect(onSelect).toHaveBeenCalledWith("slide-summary");
    expect(
      shadow
        .querySelector('[data-snapshot-id="slide-summary"]')
        ?.getAttribute("aria-current"),
    ).toBe("true");
    assertStrictImgOnly(shadow);
  });

  it("TC-07.2: gallery lazy-loads only the active snapshot via resolveSnapshotSrc and strictly uses <img>", async () => {
    const el = createElement();
    const resolver = vi.fn<(item: SnapshotDisplayItem) => Promise<string>>(
      async (item) => Promise.resolve(`/resolved/${item.id}.svg`),
    );

    const lazySnapshots: readonly SnapshotDisplayItem[] = [
      { id: "v1", title: "View 1", mimeType: "image/svg+xml" },
      { id: "v2", title: "View 2", mimeType: "image/png" },
      { id: "v3", title: "View 3", mimeType: "image/webp" },
    ];

    el.updateProps({
      mode: "gallery",
      snapshots: lazySnapshots,
      resolveSnapshotSrc: resolver,
    });

    await flushMicrotasks();

    const shadow = getShadow(el);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(resolver).toHaveBeenCalledWith(lazySnapshots[0]);

    const imgs1 = shadow.querySelectorAll<HTMLImageElement>("img");
    expect(imgs1.length).toBe(1);
    expect(imgs1[0]?.getAttribute("src")).toBe("/resolved/v1.svg");
    expect(imgs1[0]?.getAttribute("loading")).toBe("lazy");
    expect(imgs1[0]?.getAttribute("decoding")).toBe("async");
    assertStrictImgOnly(shadow);

    // Switch to item 2 -> resolver called on demand for v2 only
    shadow.querySelector<HTMLButtonElement>('[data-action="next"]')?.click();
    await flushMicrotasks();

    expect(resolver).toHaveBeenCalledTimes(2);
    expect(resolver).toHaveBeenLastCalledWith(lazySnapshots[1]);

    const imgs2 = shadow.querySelectorAll<HTMLImageElement>("img");
    expect(imgs2.length).toBe(1);
    expect(imgs2[0]?.getAttribute("src")).toBe("/resolved/v2.svg");
    assertStrictImgOnly(shadow);

    // Returning to v1 uses cached src without redundant resolver call
    shadow.querySelector<HTMLButtonElement>('[data-action="prev"]')?.click();
    await flushMicrotasks();
    expect(resolver).toHaveBeenCalledTimes(2);
  });

  it("TC-07.3: falls back to thumbnail without pager when snapshots is empty, and shows neutral empty state when both are empty", () => {
    const el = createElement();
    el.updateProps({
      mode: "gallery",
      snapshots: [],
      thumbnail: THUMBNAIL,
    });

    const shadow = getShadow(el);
    expect(shadow.querySelector('[data-part="nav"]')).toBeNull();
    const thumbStage = shadow.querySelector<HTMLDivElement>(
      '[data-part="thumbnail-fallback"]',
    );
    expect(thumbStage).not.toBeNull();
    expect(thumbStage?.style.aspectRatio).toBe("640 / 360");
    const thumbImg = shadow.querySelector<HTMLImageElement>("img");
    expect(thumbImg?.getAttribute("src")).toBe(THUMBNAIL.src);
    expect(thumbImg?.getAttribute("loading")).toBe("lazy");
    assertStrictImgOnly(shadow);

    // Thumbnail error + retry
    thumbImg?.dispatchEvent(new Event("error"));
    expect(
      shadow.querySelector('[data-part="error-placeholder"]'),
    ).not.toBeNull();
    shadow.querySelector<HTMLButtonElement>('[data-action="retry"]')?.click();
    expect(
      shadow.querySelector<HTMLImageElement>("img")?.getAttribute("src"),
    ).toBe(THUMBNAIL.src);

    // Both snapshots and thumbnail empty -> neutral empty state, no <img>
    el.updateProps({
      mode: "gallery",
      snapshots: [],
      thumbnail: null,
      emptyLabel: "Nothing to preview",
    });
    expect(shadow.querySelector("img")).toBeNull();
    expect(shadow.querySelector('[data-part="empty"]')?.textContent).toBe(
      "Nothing to preview",
    );
  });

  it("TC-07.3: single mode honors missingPolicy placeholder vs fallback-first", () => {
    const el = createElement();
    el.updateProps({
      mode: "single",
      snapshots: THREE_SNAPSHOTS,
      activeId: "non-existent",
      missingPolicy: "placeholder",
      thumbnail: THUMBNAIL,
    });

    const shadow = getShadow(el);
    expect(shadow.querySelector("img")).toBeNull();
    expect(
      shadow.querySelector('[data-part="missing-placeholder"]')?.textContent,
    ).toContain("non-existent");

    // fallback-first with snapshots -> snapshots[0]
    el.missingPolicy = "fallback-first";
    expect(el.missingPolicy).toBe("fallback-first");
    expect(
      shadow.querySelector<HTMLImageElement>("img")?.getAttribute("src"),
    ).toBe(THREE_SNAPSHOTS[0]!.src);

    // fallback-first with empty snapshots + thumbnail -> thumbnail
    el.updateProps({
      mode: "single",
      snapshots: [],
      activeId: "non-existent",
      missingPolicy: "fallback-first",
      thumbnail: THUMBNAIL,
    });
    expect(
      shadow.querySelector<HTMLImageElement>("img")?.getAttribute("src"),
    ).toBe(THUMBNAIL.src);

    // placeholder with empty snapshots + activeId -> missing placeholder
    el.missingPolicy = "placeholder";
    expect(shadow.querySelector("img")).toBeNull();
    expect(
      shadow.querySelector('[data-part="missing-placeholder"]'),
    ).not.toBeNull();
  });

  it("TC-07.3: image error shows Retry placeholder and does not block switching to other snapshots", () => {
    const el = createElement();
    const syncResolver = vi.fn<(item: SnapshotDisplayItem) => string>(
      (item) => `/sync/${item.id}.png`,
    );

    el.updateProps({
      mode: "gallery",
      snapshots: [
        { id: "s1", title: "First" },
        { id: "s2", title: "Second" },
      ],
      resolveSnapshotSrc: syncResolver,
    });

    const shadow = getShadow(el);
    const img1 = shadow.querySelector<HTMLImageElement>("img");
    expect(img1?.getAttribute("src")).toBe("/sync/s1.png");

    // Trigger load failure on first snapshot
    img1?.dispatchEvent(new Event("error"));
    const errorBox = shadow.querySelector('[data-part="error-placeholder"]');
    expect(errorBox).not.toBeNull();
    expect(errorBox?.getAttribute("role")).toBe("alert");

    // Can still switch to second snapshot while first is failed
    shadow.querySelector<HTMLButtonElement>('[data-action="next"]')?.click();
    expect(shadow.querySelector('[data-part="counter"]')?.textContent).toBe(
      "2 / 2",
    );
    expect(
      shadow.querySelector<HTMLImageElement>("img")?.getAttribute("src"),
    ).toBe("/sync/s2.png");

    // Switch back to first -> still shows error placeholder until Retry clicked
    shadow.querySelector<HTMLButtonElement>('[data-action="prev"]')?.click();
    expect(
      shadow.querySelector('[data-part="error-placeholder"]'),
    ).not.toBeNull();

    // Click Retry -> re-resolves and remounts img
    shadow.querySelector<HTMLButtonElement>('[data-action="retry"]')?.click();
    expect(shadow.querySelector('[data-part="error-placeholder"]')).toBeNull();
    const retriedImg = shadow.querySelector<HTMLImageElement>("img");
    expect(retriedImg?.getAttribute("src")).toBe("/sync/s1.png");
    expect(retriedImg?.getAttribute("data-retry-count")).toBe("1");
    expect(syncResolver).toHaveBeenCalledTimes(3);
  });

  it("handles resolver rejection, double-click onOpenApp, and attribute updates", async () => {
    const el = createElement();
    const onOpenApp = vi.fn<() => void>();
    const openEvents: number[] = [];
    el.addEventListener("open-app", () => {
      openEvents.push(1);
    });

    el.setAttribute("mode", "single");
    el.setAttribute("active-id", "state-order");
    el.setAttribute("default-active-id", "state-order");
    el.setAttribute("missing-policy", "placeholder");
    el.setAttribute("show-caption", "");
    el.setAttribute("empty-label", "Custom Empty");
    el.onOpenApp = onOpenApp;
    el.snapshots = THREE_SNAPSHOTS;

    expect(el.emptyLabel).toBe("Custom Empty");
    expect(el.activeId).toBe("state-order");

    const shadow = getShadow(el);
    shadow
      .querySelector<HTMLImageElement>("img")
      ?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(onOpenApp).toHaveBeenCalledTimes(1);
    expect(openEvents.length).toBe(1);

    // Rejecting async resolver -> error placeholder
    el.updateProps({
      mode: "single",
      snapshots: [{ id: "broken" }],
      resolveSnapshotSrc: async () => Promise.reject(new Error("network")),
    });
    await flushMicrotasks();
    expect(
      shadow.querySelector('[data-part="error-placeholder"]'),
    ).not.toBeNull();

    // Empty label resets to default when cleared
    el.emptyLabel = "";
    expect(el.emptyLabel).toBe(DEFAULT_EMPTY_LABEL);

    // Property getters round-trip cleanly
    const dummyResolver = (item: SnapshotDisplayItem) => item.id;
    const dummySelect = vi.fn<(id: string) => void>();
    el.thumbnail = THUMBNAIL;
    el.resolveSnapshotSrc = dummyResolver;
    el.onSelect = dummySelect;
    el.onOpenApp = onOpenApp;
    expect(el.thumbnail).toBe(THUMBNAIL);
    expect(el.resolveSnapshotSrc).toBe(dummyResolver);
    expect(el.onSelect).toBe(dummySelect);
    expect(el.onOpenApp).toBe(onOpenApp);
  });

  it("covers resolver edge cases, strip item error, single without activeId, and thumbnail dblclick", async () => {
    const el = createElement();
    const onOpenApp = vi.fn<() => void>();

    // Synchronous throwing resolver & empty-string resolver
    el.updateProps({
      mode: "single",
      snapshots: [{ id: "throw-item" }],
      resolveSnapshotSrc: () => {
        throw new Error("sync boom");
      },
    });
    const shadow = getShadow(el);
    expect(
      shadow.querySelector('[data-part="error-placeholder"]'),
    ).not.toBeNull();

    el.updateProps({
      mode: "single",
      snapshots: [{ id: "empty-sync" }],
      resolveSnapshotSrc: () => "",
    });
    expect(
      shadow.querySelector('[data-part="error-placeholder"]'),
    ).not.toBeNull();

    el.updateProps({
      mode: "single",
      snapshots: [{ id: "empty-async" }],
      resolveSnapshotSrc: async () => Promise.resolve(""),
    });
    await flushMicrotasks();
    expect(
      shadow.querySelector('[data-part="error-placeholder"]'),
    ).not.toBeNull();

    // Missing both src and resolveSnapshotSrc -> error placeholder
    el.updateProps({
      mode: "single",
      snapshots: [{ id: "no-src" }],
    });
    expect(
      shadow.querySelector('[data-part="error-placeholder"]'),
    ).not.toBeNull();

    // Single mode without activeId falls back to first snapshot & detects .svg by URL
    el.updateProps({
      mode: "single",
      snapshots: [{ id: "svg-by-ext", src: "/assets/diagram.svg?v=1" }],
      showCaption: true,
    });
    expect(
      shadow.querySelector('[data-part="stage"]')?.getAttribute("data-svg"),
    ).toBe("true");
    expect(shadow.querySelector('[data-part="caption"]')?.textContent).toBe(
      "svg-by-ext",
    );

    // Strip mode: item image error renders inline strip-error label without breaking other items
    el.updateProps({
      mode: "strip",
      snapshots: [
        { id: "ok-svg", src: "/ok.svg" },
        { id: "bad-img", src: "/bad.png" },
      ],
    });
    const stripImgs = shadow.querySelectorAll<HTMLImageElement>("img");
    expect(stripImgs.length).toBe(2);
    stripImgs[1]?.dispatchEvent(new Event("error"));
    expect(shadow.querySelector('[data-part="strip-error"]')?.textContent).toBe(
      "Load failed",
    );

    // Thumbnail dblclick invokes onOpenApp
    el.updateProps({
      mode: "gallery",
      snapshots: [],
      thumbnail: THUMBNAIL,
      onOpenApp,
    });
    shadow
      .querySelector<HTMLImageElement>("img")
      ?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(onOpenApp).toHaveBeenCalledTimes(1);

    // Keyboard event originating on <select> is ignored by gallery keydown handler
    el.updateProps({
      mode: "gallery",
      snapshots: TEN_SNAPSHOTS,
    });
    const select = shadow.querySelector<HTMLSelectElement>(
      '[data-part="select"]',
    );
    select?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    expect(shadow.querySelector('[data-part="counter"]')?.textContent).toBe(
      "1 / 10",
    );

    // Attributes with cleared/false values
    el.removeAttribute("mode");
    el.removeAttribute("active-id");
    el.removeAttribute("default-active-id");
    el.removeAttribute("missing-policy");
    el.setAttribute("show-caption", "false");
    el.setAttribute("empty-label", "");
    expect(el.mode).toBe("gallery");
    expect(el.missingPolicy).toBe("placeholder");
    expect(el.showCaption).toBe(false);
    expect(el.emptyLabel).toBe(DEFAULT_EMPTY_LABEL);
  });

  it("ignores stale async resolutions, handles untitled gallery, boundary keys, and strip resolver failure", async () => {
    const el = createElement();
    const shadow = getShadow(el);

    // Gallery with <= 6 untitled snapshots renders pager without tabs or select
    el.updateProps({
      mode: "gallery",
      snapshots: [
        { id: "u1", src: "/u1.png" },
        { id: "u2", src: "/u2.png" },
      ],
    });
    expect(shadow.querySelector('[data-part="tabs"]')).toBeNull();
    expect(shadow.querySelector('[data-part="select"]')).toBeNull();

    // Boundary keyboard navigation at index 0 (ArrowLeft) and last index (ArrowRight) is a no-op
    const rootDiv = shadow.querySelector<HTMLDivElement>(".root");
    rootDiv?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
    );
    expect(shadow.querySelector('[data-part="counter"]')?.textContent).toBe(
      "1 / 2",
    );
    rootDiv?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    rootDiv?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    expect(shadow.querySelector('[data-part="counter"]')?.textContent).toBe(
      "2 / 2",
    );

    // Strip item with failing resolver renders strip-error
    el.updateProps({
      mode: "strip",
      snapshots: [{ id: "fail-strip" }],
      resolveSnapshotSrc: () => "",
    });
    expect(shadow.querySelector('[data-part="strip-error"]')?.textContent).toBe(
      "Load failed",
    );

    // Stale async resolver result is ignored after switching snapshots
    let resolveFirst: ((value: string) => void) | undefined;
    el.updateProps({
      mode: "gallery",
      snapshots: [{ id: "slow" }, { id: "fast", src: "/fast.png" }],
      resolveSnapshotSrc: () =>
        new Promise<string>((resolve) => {
          resolveFirst = resolve;
        }),
    });
    shadow.querySelector<HTMLButtonElement>('[data-action="next"]')?.click();
    resolveFirst?.("/stale-slow.png");
    await flushMicrotasks();
    expect(
      shadow.querySelector<HTMLImageElement>("img")?.getAttribute("src"),
    ).toBe("/fast.png");

    // Thumbnail without optional alt/width/height uses default alt
    el.updateProps({
      mode: "gallery",
      snapshots: [],
      thumbnail: { src: "/bare-thumb.png" },
    });
    expect(
      shadow.querySelector<HTMLImageElement>("img")?.getAttribute("alt"),
    ).toBe("Bundle preview thumbnail");
  });
});
