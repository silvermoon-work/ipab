import type {
  BundleSnapshotsMode,
  BundleSnapshotsViewProps,
  SnapshotDisplayItem,
  SnapshotMissingPolicy,
  SnapshotSelectEventDetail,
  SnapshotThumbnailItem,
} from "./types.js";

export const DEFAULT_SNAPSHOTS_TAG_NAME = "ipab-bundle-snapshots";
export const DEFAULT_EMPTY_LABEL = "No preview available";

const MAX_INLINE_TABS = 6;

const BaseHTMLElement: typeof HTMLElement =
  typeof HTMLElement === "function"
    ? HTMLElement
    : (class {} as unknown as typeof HTMLElement);

const STYLES = `
:host {
  display: block;
  box-sizing: border-box;
  color: var(--ipab-snapshot-fg, #18181b);
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: 13px;
  line-height: 1.4;
}

*, *::before, *::after {
  box-sizing: border-box;
}

.root {
  display: flex;
  flex-direction: column;
  gap: 8px;
  background: var(--ipab-snapshot-bg, transparent);
  border-radius: var(--ipab-snapshot-radius, 8px);
  outline: none;
}

.root:focus-visible {
  box-shadow: 0 0 0 2px var(--ipab-snapshot-accent, #2563eb);
}

.stage {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  min-height: 120px;
  overflow: hidden;
  background: var(--ipab-snapshot-surface, #f4f4f5);
  border: 1px solid var(--ipab-snapshot-border, #e4e4e7);
  border-radius: var(--ipab-snapshot-radius, 8px);
}

.stage[data-svg="true"] {
  background: var(--ipab-snapshot-svg-bg, #ffffff);
}

.stage-img {
  display: block;
  width: 100%;
  height: 100%;
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
}

.caption {
  padding: 2px 4px;
  color: var(--ipab-snapshot-muted, #52525b);
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.nav {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  justify-content: space-between;
}

.nav-controls {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.nav-btn,
.tab-btn,
.retry-btn {
  appearance: none;
  border: 1px solid var(--ipab-snapshot-border, #e4e4e7);
  background: var(--ipab-snapshot-surface, #f4f4f5);
  color: var(--ipab-snapshot-fg, #18181b);
  border-radius: calc(var(--ipab-snapshot-radius, 8px) * 0.75);
  padding: 4px 10px;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.nav-btn:hover:not(:disabled),
.tab-btn:hover:not([aria-selected="true"]),
.retry-btn:hover {
  border-color: var(--ipab-snapshot-accent, #2563eb);
}

.nav-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.counter {
  color: var(--ipab-snapshot-muted, #52525b);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  min-width: 36px;
  text-align: center;
}

.tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  flex: 1 1 auto;
  justify-content: flex-end;
}

.tab-btn[aria-selected="true"] {
  background: var(--ipab-snapshot-accent, #2563eb);
  border-color: var(--ipab-snapshot-accent, #2563eb);
  color: #ffffff;
}

.select {
  border: 1px solid var(--ipab-snapshot-border, #e4e4e7);
  background: var(--ipab-snapshot-surface, #f4f4f5);
  color: var(--ipab-snapshot-fg, #18181b);
  border-radius: calc(var(--ipab-snapshot-radius, 8px) * 0.75);
  padding: 4px 8px;
  font: inherit;
  font-size: 12px;
  max-width: 240px;
}

.placeholder {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px 16px;
  text-align: center;
  color: var(--ipab-snapshot-muted, #52525b);
  background: var(--ipab-snapshot-surface, #f4f4f5);
  border: 1px dashed var(--ipab-snapshot-border, #e4e4e7);
  border-radius: var(--ipab-snapshot-radius, 8px);
  width: 100%;
  min-height: 120px;
}

.strip {
  display: flex;
  flex-direction: row;
  gap: 8px;
  overflow-x: auto;
  padding: 2px;
}

.strip-item {
  appearance: none;
  flex: 0 0 auto;
  width: 148px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 4px;
  border: 1px solid var(--ipab-snapshot-border, #e4e4e7);
  background: var(--ipab-snapshot-surface, #f4f4f5);
  color: var(--ipab-snapshot-fg, #18181b);
  border-radius: var(--ipab-snapshot-radius, 8px);
  cursor: pointer;
  text-align: left;
  font: inherit;
}

.strip-item[aria-current="true"] {
  border-color: var(--ipab-snapshot-accent, #2563eb);
  box-shadow: 0 0 0 1px var(--ipab-snapshot-accent, #2563eb);
}

.strip-thumb {
  width: 100%;
  aspect-ratio: 16 / 10;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  border-radius: calc(var(--ipab-snapshot-radius, 8px) * 0.6);
  background: var(--ipab-snapshot-bg, transparent);
}

.strip-thumb[data-svg="true"] {
  background: var(--ipab-snapshot-svg-bg, #ffffff);
}

.strip-img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
}

.strip-label {
  font-size: 11px;
  color: var(--ipab-snapshot-muted, #52525b);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
`;

function isPositiveDimension(
  value: number | null | undefined,
): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isSvgSnapshot(item: SnapshotDisplayItem, src?: string): boolean {
  if (item.mimeType === "image/svg+xml") return true;
  const candidate = src ?? item.src;
  if (!candidate) return false;
  return /\.svg(?:[?#].*)?$/i.test(candidate);
}

function getSnapshotAlt(item: SnapshotDisplayItem): string {
  if (item.alt !== undefined && item.alt.trim().length > 0) {
    return item.alt;
  }
  if (
    item.title !== undefined &&
    item.title !== null &&
    item.title.trim().length > 0
  ) {
    return item.title;
  }
  return item.id;
}

function getSnapshotTitle(item: SnapshotDisplayItem): string | null {
  if (
    item.title !== undefined &&
    item.title !== null &&
    item.title.trim().length > 0
  ) {
    return item.title;
  }
  return null;
}

function normalizeMode(value: string | null | undefined): BundleSnapshotsMode {
  if (value === "single" || value === "strip") return value;
  return "gallery";
}

function normalizeMissingPolicy(
  value: string | null | undefined,
): SnapshotMissingPolicy {
  if (value === "fallback-first") return "fallback-first";
  return "placeholder";
}

export class IpabBundleSnapshotsElement extends BaseHTMLElement {
  static get observedAttributes(): readonly string[] {
    return [
      "mode",
      "active-id",
      "default-active-id",
      "missing-policy",
      "show-caption",
      "empty-label",
    ];
  }

  private _mode: BundleSnapshotsMode = "gallery";
  private _snapshots: readonly SnapshotDisplayItem[] = [];
  private _activeId: string | undefined = undefined;
  private _defaultActiveId: string | undefined = undefined;
  private _uncontrolledActiveId: string | undefined = undefined;
  private _thumbnail: SnapshotThumbnailItem | null = null;
  private _resolveSnapshotSrc:
    ((item: SnapshotDisplayItem) => string | Promise<string>) | undefined =
    undefined;
  private _missingPolicy: SnapshotMissingPolicy = "placeholder";
  private _showCaption = false;
  private _emptyLabel = DEFAULT_EMPTY_LABEL;
  private _onSelect: ((snapshotId: string) => void) | undefined = undefined;
  private _onOpenApp: (() => void) | undefined = undefined;

  private readonly _root: ShadowRoot | null = null;
  private readonly _container: HTMLDivElement | null = null;
  private readonly _resolvedSrcCache = new Map<string, string>();
  private readonly _failedIds = new Set<string>();
  private readonly _retryCounts = new Map<string, number>();
  private _thumbnailFailed = false;
  private _renderVersion = 0;

  constructor() {
    super();
    if (
      typeof this.attachShadow === "function" &&
      typeof document !== "undefined"
    ) {
      const shadow = this.attachShadow({ mode: "open" });
      const styleEl = document.createElement("style");
      styleEl.textContent = STYLES;
      const container = document.createElement("div");
      container.className = "root";
      shadow.appendChild(styleEl);
      shadow.appendChild(container);
      this._root = shadow;
      this._container = container;
    }
  }

  connectedCallback(): void {
    this.render();
  }

  attributeChangedCallback(
    name: string,
    _oldValue: string | null,
    newValue: string | null,
  ): void {
    switch (name) {
      case "mode":
        this._mode = normalizeMode(newValue);
        break;
      case "active-id":
        this._activeId = newValue ?? undefined;
        break;
      case "default-active-id":
        this._defaultActiveId = newValue ?? undefined;
        break;
      case "missing-policy":
        this._missingPolicy = normalizeMissingPolicy(newValue);
        break;
      case "show-caption":
        this._showCaption = newValue !== null && newValue !== "false";
        break;
      case "empty-label":
        this._emptyLabel =
          newValue !== null && newValue.length > 0
            ? newValue
            : DEFAULT_EMPTY_LABEL;
        break;
    }
    this.render();
  }

  get mode(): BundleSnapshotsMode {
    return this._mode;
  }

  set mode(value: BundleSnapshotsMode) {
    this._mode = normalizeMode(value);
    this.render();
  }

  get snapshots(): readonly SnapshotDisplayItem[] {
    return this._snapshots;
  }

  set snapshots(value: readonly SnapshotDisplayItem[]) {
    this._snapshots = value;
    this._resolvedSrcCache.clear();
    this._failedIds.clear();
    this.render();
  }

  get activeId(): string | undefined {
    return this._activeId;
  }

  set activeId(value: string | undefined) {
    this._activeId = value;
    this.render();
  }

  get defaultActiveId(): string | undefined {
    return this._defaultActiveId;
  }

  set defaultActiveId(value: string | undefined) {
    this._defaultActiveId = value;
    this.render();
  }

  get thumbnail(): SnapshotThumbnailItem | null {
    return this._thumbnail;
  }

  set thumbnail(value: SnapshotThumbnailItem | null) {
    this._thumbnail = value;
    this._thumbnailFailed = false;
    this.render();
  }

  get resolveSnapshotSrc():
    ((item: SnapshotDisplayItem) => string | Promise<string>) | undefined {
    return this._resolveSnapshotSrc;
  }

  set resolveSnapshotSrc(
    value:
      ((item: SnapshotDisplayItem) => string | Promise<string>) | undefined,
  ) {
    this._resolveSnapshotSrc = value;
    this._resolvedSrcCache.clear();
    this._failedIds.clear();
    this.render();
  }

  get missingPolicy(): SnapshotMissingPolicy {
    return this._missingPolicy;
  }

  set missingPolicy(value: SnapshotMissingPolicy) {
    this._missingPolicy = normalizeMissingPolicy(value);
    this.render();
  }

  get showCaption(): boolean {
    return this._showCaption;
  }

  set showCaption(value: boolean) {
    this._showCaption = Boolean(value);
    this.render();
  }

  get emptyLabel(): string {
    return this._emptyLabel;
  }

  set emptyLabel(value: string) {
    this._emptyLabel = value.length > 0 ? value : DEFAULT_EMPTY_LABEL;
    this.render();
  }

  get onSelect(): ((snapshotId: string) => void) | undefined {
    return this._onSelect;
  }

  set onSelect(value: ((snapshotId: string) => void) | undefined) {
    this._onSelect = value;
  }

  get onOpenApp(): (() => void) | undefined {
    return this._onOpenApp;
  }

  set onOpenApp(value: (() => void) | undefined) {
    this._onOpenApp = value;
  }

  updateProps(props: BundleSnapshotsViewProps): void {
    const snapshotsChanged = props.snapshots !== this._snapshots;
    const resolverChanged =
      props.resolveSnapshotSrc !== this._resolveSnapshotSrc;
    const thumbnailChanged = (props.thumbnail ?? null) !== this._thumbnail;

    this._mode = normalizeMode(props.mode);
    this._snapshots = props.snapshots;
    this._activeId = props.activeId;
    this._defaultActiveId = props.defaultActiveId;
    this._thumbnail = props.thumbnail ?? null;
    this._resolveSnapshotSrc = props.resolveSnapshotSrc;
    this._missingPolicy = normalizeMissingPolicy(props.missingPolicy);
    this._showCaption = props.showCaption ?? false;
    this._emptyLabel =
      props.emptyLabel !== undefined && props.emptyLabel.length > 0
        ? props.emptyLabel
        : DEFAULT_EMPTY_LABEL;
    this._onSelect = props.onSelect;
    this._onOpenApp = props.onOpenApp;

    if (snapshotsChanged || resolverChanged) {
      this._resolvedSrcCache.clear();
      this._failedIds.clear();
    }
    if (thumbnailChanged) {
      this._thumbnailFailed = false;
    }

    this.render();
  }

  private getEffectiveActiveId(): string | undefined {
    if (this._activeId !== undefined && this._activeId.length > 0) {
      return this._activeId;
    }
    if (
      this._uncontrolledActiveId !== undefined &&
      this._snapshots.some((item) => item.id === this._uncontrolledActiveId)
    ) {
      return this._uncontrolledActiveId;
    }
    if (
      this._defaultActiveId !== undefined &&
      this._snapshots.some((item) => item.id === this._defaultActiveId)
    ) {
      return this._defaultActiveId;
    }
    return this._snapshots[0]?.id;
  }

  private selectSnapshot(snapshotId: string): void {
    if (this._activeId === undefined) {
      this._uncontrolledActiveId = snapshotId;
      this.render();
    }
    this.dispatchEvent(
      new CustomEvent<SnapshotSelectEventDetail>("snapshot-select", {
        detail: { snapshotId },
        bubbles: true,
        composed: true,
      }),
    );
    if (this._onSelect) {
      this._onSelect(snapshotId);
    }
  }

  private triggerOpenApp(): void {
    this.dispatchEvent(
      new CustomEvent("open-app", {
        bubbles: true,
        composed: true,
      }),
    );
    if (this._onOpenApp) {
      this._onOpenApp();
    }
  }

  private retrySnapshot(snapshotId: string): void {
    this._failedIds.delete(snapshotId);
    this._resolvedSrcCache.delete(snapshotId);
    this._retryCounts.set(
      snapshotId,
      (this._retryCounts.get(snapshotId) ?? 0) + 1,
    );
    this.render();
  }

  private resolveSrcForItem(
    item: SnapshotDisplayItem,
    version: number,
    onResolved: (src: string) => void,
    onError: () => void,
  ): void {
    if (item.src !== undefined && item.src.length > 0) {
      onResolved(item.src);
      return;
    }

    const cached = this._resolvedSrcCache.get(item.id);
    if (cached !== undefined) {
      onResolved(cached);
      return;
    }

    const resolver = this._resolveSnapshotSrc;
    if (!resolver) {
      onError();
      return;
    }

    let result: string | Promise<string>;
    try {
      result = resolver(item);
    } catch {
      onError();
      return;
    }

    if (typeof result === "string") {
      if (result.length > 0) {
        this._resolvedSrcCache.set(item.id, result);
        onResolved(result);
      } else {
        onError();
      }
      return;
    }

    void result.then(
      (resolved) => {
        if (this._renderVersion !== version) return;
        if (resolved.length > 0) {
          this._resolvedSrcCache.set(item.id, resolved);
          onResolved(resolved);
        } else {
          onError();
        }
      },
      () => {
        if (this._renderVersion !== version) return;
        onError();
      },
    );
  }

  private createSafeImg(
    src: string,
    alt: string,
    className: string,
    retryCount: number,
    onError: () => void,
  ): HTMLImageElement {
    const img = document.createElement("img");
    img.className = className;
    img.setAttribute("loading", "lazy");
    img.setAttribute("decoding", "async");
    img.setAttribute("alt", alt);
    img.setAttribute("data-retry-count", String(retryCount));
    img.setAttribute("src", src);
    img.addEventListener("error", onError, { once: true });
    return img;
  }

  private createErrorPlaceholder(
    message: string,
    onRetry: () => void,
  ): HTMLDivElement {
    const box = document.createElement("div");
    box.className = "placeholder";
    box.setAttribute("role", "alert");
    box.setAttribute("data-part", "error-placeholder");

    const text = document.createElement("span");
    text.textContent = message;
    box.appendChild(text);

    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "retry-btn";
    retryBtn.setAttribute("data-action", "retry");
    retryBtn.textContent = "Retry";
    retryBtn.addEventListener("click", onRetry);
    box.appendChild(retryBtn);

    return box;
  }

  private createThumbnailStage(thumbnail: SnapshotThumbnailItem): HTMLElement {
    const stage = document.createElement("div");
    stage.className = "stage";
    stage.setAttribute("data-part", "thumbnail-fallback");
    if (
      isPositiveDimension(thumbnail.width) &&
      isPositiveDimension(thumbnail.height)
    ) {
      stage.style.aspectRatio = `${String(thumbnail.width)} / ${String(thumbnail.height)}`;
    }

    if (this._thumbnailFailed) {
      stage.appendChild(
        this.createErrorPlaceholder("Failed to load preview thumbnail.", () => {
          this._thumbnailFailed = false;
          this.render();
        }),
      );
      return stage;
    }

    const img = this.createSafeImg(
      thumbnail.src,
      thumbnail.alt ?? "Bundle preview thumbnail",
      "stage-img",
      0,
      () => {
        this._thumbnailFailed = true;
        this.render();
      },
    );
    if (this._onOpenApp) {
      img.addEventListener("dblclick", () => {
        this.triggerOpenApp();
      });
    }
    stage.appendChild(img);
    return stage;
  }

  private createEmptyState(): HTMLDivElement {
    const box = document.createElement("div");
    box.className = "placeholder";
    box.setAttribute("data-part", "empty");
    box.textContent = this._emptyLabel;
    return box;
  }

  private createMissingPlaceholder(missingId: string): HTMLDivElement {
    const box = document.createElement("div");
    box.className = "placeholder";
    box.setAttribute("data-part", "missing-placeholder");
    box.textContent = `Snapshot "${missingId}" is not available.`;
    return box;
  }

  private createSnapshotStage(
    item: SnapshotDisplayItem,
    version: number,
  ): HTMLElement {
    const stage = document.createElement("div");
    stage.className = "stage";
    stage.setAttribute("data-part", "stage");
    stage.setAttribute("data-snapshot-id", item.id);

    if (isPositiveDimension(item.width) && isPositiveDimension(item.height)) {
      stage.style.aspectRatio = `${String(item.width)} / ${String(item.height)}`;
    }

    if (isSvgSnapshot(item)) {
      stage.setAttribute("data-svg", "true");
    }

    if (this._failedIds.has(item.id)) {
      stage.appendChild(
        this.createErrorPlaceholder(
          `Failed to load snapshot "${getSnapshotTitle(item) ?? item.id}".`,
          () => {
            this.retrySnapshot(item.id);
          },
        ),
      );
      return stage;
    }

    const retryCount = this._retryCounts.get(item.id) ?? 0;

    this.resolveSrcForItem(
      item,
      version,
      (src) => {
        if (isSvgSnapshot(item, src)) {
          stage.setAttribute("data-svg", "true");
        }
        const img = this.createSafeImg(
          src,
          getSnapshotAlt(item),
          "stage-img",
          retryCount,
          () => {
            this._failedIds.add(item.id);
            this.render();
          },
        );
        if (this._onOpenApp) {
          img.addEventListener("dblclick", () => {
            this.triggerOpenApp();
          });
        }
        stage.replaceChildren(img);
      },
      () => {
        this._failedIds.add(item.id);
        this.render();
      },
    );

    return stage;
  }

  private createCaption(item: SnapshotDisplayItem): HTMLDivElement {
    const caption = document.createElement("div");
    caption.className = "caption";
    caption.setAttribute("data-part", "caption");
    caption.textContent = getSnapshotTitle(item) ?? item.id;
    return caption;
  }

  private createGalleryNav(
    activeIndex: number,
    activeItem: SnapshotDisplayItem,
  ): HTMLElement {
    const nav = document.createElement("div");
    nav.className = "nav";
    nav.setAttribute("data-part", "nav");

    const controls = document.createElement("div");
    controls.className = "nav-controls";

    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "nav-btn";
    prevBtn.setAttribute("data-action", "prev");
    prevBtn.setAttribute("aria-label", "Previous snapshot");
    prevBtn.textContent = "Prev";
    prevBtn.disabled = activeIndex <= 0;
    prevBtn.addEventListener("click", () => {
      const target = this._snapshots[activeIndex - 1];
      if (target) {
        this.selectSnapshot(target.id);
      }
    });
    controls.appendChild(prevBtn);

    const counter = document.createElement("span");
    counter.className = "counter";
    counter.setAttribute("data-part", "counter");
    counter.textContent = `${String(activeIndex + 1)} / ${String(this._snapshots.length)}`;
    controls.appendChild(counter);

    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "nav-btn";
    nextBtn.setAttribute("data-action", "next");
    nextBtn.setAttribute("aria-label", "Next snapshot");
    nextBtn.textContent = "Next";
    nextBtn.disabled = activeIndex >= this._snapshots.length - 1;
    nextBtn.addEventListener("click", () => {
      const target = this._snapshots[activeIndex + 1];
      if (target) {
        this.selectSnapshot(target.id);
      }
    });
    controls.appendChild(nextBtn);

    nav.appendChild(controls);

    const hasAnyTitle = this._snapshots.some(
      (item) => getSnapshotTitle(item) !== null,
    );

    if (this._snapshots.length <= MAX_INLINE_TABS && hasAnyTitle) {
      const tabs = document.createElement("div");
      tabs.className = "tabs";
      tabs.setAttribute("data-part", "tabs");
      tabs.setAttribute("role", "tablist");

      for (const item of this._snapshots) {
        const tabBtn = document.createElement("button");
        tabBtn.type = "button";
        tabBtn.className = "tab-btn";
        tabBtn.setAttribute("role", "tab");
        tabBtn.setAttribute("data-snapshot-id", item.id);
        tabBtn.setAttribute(
          "aria-selected",
          item.id === activeItem.id ? "true" : "false",
        );
        tabBtn.textContent = getSnapshotTitle(item) ?? item.id;
        tabBtn.addEventListener("click", () => {
          this.selectSnapshot(item.id);
        });
        tabs.appendChild(tabBtn);
      }

      nav.appendChild(tabs);
    } else if (this._snapshots.length > MAX_INLINE_TABS) {
      const select = document.createElement("select");
      select.className = "select";
      select.setAttribute("data-part", "select");
      select.setAttribute("aria-label", "Select snapshot");

      for (const [i, item] of this._snapshots.entries()) {
        const option = document.createElement("option");
        option.value = item.id;
        option.textContent = `${String(i + 1)}. ${getSnapshotTitle(item) ?? item.id}`;
        if (item.id === activeItem.id) {
          option.selected = true;
        }
        select.appendChild(option);
      }

      select.addEventListener("change", () => {
        this.selectSnapshot(select.value);
      });

      nav.appendChild(select);
    }

    return nav;
  }

  private renderGallery(
    container: HTMLDivElement,
    version: number,
    firstSnapshot: SnapshotDisplayItem,
  ): void {
    const activeId = this.getEffectiveActiveId();
    const resolvedIndex = this._snapshots.findIndex(
      (item) => item.id === activeId,
    );
    const activeIndex = resolvedIndex >= 0 ? resolvedIndex : 0;
    const activeItem = this._snapshots[activeIndex] ?? firstSnapshot;

    container.tabIndex = 0;
    container.onkeydown = (event: KeyboardEvent) => {
      if (this._snapshots.length <= 1) return;
      if (event.target instanceof HTMLSelectElement) return;
      if (event.key === "ArrowRight") {
        const next = this._snapshots[activeIndex + 1];
        if (next) {
          event.preventDefault();
          this.selectSnapshot(next.id);
        }
      } else if (event.key === "ArrowLeft") {
        const prev = this._snapshots[activeIndex - 1];
        if (prev) {
          event.preventDefault();
          this.selectSnapshot(prev.id);
        }
      }
    };

    container.appendChild(this.createSnapshotStage(activeItem, version));
    if (this._showCaption) {
      container.appendChild(this.createCaption(activeItem));
    }
    if (this._snapshots.length > 1) {
      container.appendChild(this.createGalleryNav(activeIndex, activeItem));
    }
  }

  private renderSingle(
    container: HTMLDivElement,
    version: number,
    firstSnapshot: SnapshotDisplayItem,
  ): void {
    container.removeAttribute("tabindex");
    container.onkeydown = null;

    const requestedId = this._activeId;
    let target: SnapshotDisplayItem;

    if (requestedId !== undefined && requestedId.length > 0) {
      const matched = this._snapshots.find((item) => item.id === requestedId);
      if (!matched) {
        if (this._missingPolicy === "fallback-first") {
          target = firstSnapshot;
        } else {
          container.appendChild(this.createMissingPlaceholder(requestedId));
          return;
        }
      } else {
        target = matched;
      }
    } else {
      const effectiveId = this.getEffectiveActiveId();
      target =
        this._snapshots.find((item) => item.id === effectiveId) ??
        firstSnapshot;
    }

    container.appendChild(this.createSnapshotStage(target, version));
    if (this._showCaption) {
      container.appendChild(this.createCaption(target));
    }
  }

  private renderStrip(container: HTMLDivElement, version: number): void {
    container.removeAttribute("tabindex");
    container.onkeydown = null;

    const activeId = this.getEffectiveActiveId();
    const strip = document.createElement("div");
    strip.className = "strip";
    strip.setAttribute("data-part", "strip");
    strip.setAttribute("role", "list");

    for (const [i, item] of this._snapshots.entries()) {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "strip-item";
      card.setAttribute("data-part", "strip-item");
      card.setAttribute("data-snapshot-id", item.id);
      card.setAttribute("role", "listitem");
      card.setAttribute(
        "aria-current",
        item.id === activeId ? "true" : "false",
      );
      card.addEventListener("click", () => {
        this.selectSnapshot(item.id);
      });

      const thumbFrame = document.createElement("div");
      thumbFrame.className = "strip-thumb";
      if (isSvgSnapshot(item)) {
        thumbFrame.setAttribute("data-svg", "true");
      }

      if (this._failedIds.has(item.id)) {
        const errLabel = document.createElement("span");
        errLabel.className = "strip-label";
        errLabel.setAttribute("data-part", "strip-error");
        errLabel.textContent = "Load failed";
        thumbFrame.appendChild(errLabel);
      } else {
        const retryCount = this._retryCounts.get(item.id) ?? 0;
        this.resolveSrcForItem(
          item,
          version,
          (src) => {
            if (isSvgSnapshot(item, src)) {
              thumbFrame.setAttribute("data-svg", "true");
            }
            const img = this.createSafeImg(
              src,
              getSnapshotAlt(item),
              "strip-img",
              retryCount,
              () => {
                this._failedIds.add(item.id);
                this.render();
              },
            );
            thumbFrame.replaceChildren(img);
          },
          () => {
            this._failedIds.add(item.id);
            this.render();
          },
        );
      }

      const label = document.createElement("span");
      label.className = "strip-label";
      label.textContent = getSnapshotTitle(item) ?? String(i + 1);

      card.appendChild(thumbFrame);
      card.appendChild(label);
      strip.appendChild(card);
    }

    container.appendChild(strip);
  }

  private render(): void {
    const container = this._container;
    if (!container || !this._root) return;

    this._renderVersion += 1;
    const version = this._renderVersion;

    container.setAttribute("data-mode", this._mode);
    container.replaceChildren();

    const firstSnapshot = this._snapshots[0];
    if (!firstSnapshot) {
      container.removeAttribute("tabindex");
      container.onkeydown = null;

      if (
        this._mode === "single" &&
        this._activeId !== undefined &&
        this._activeId.length > 0 &&
        this._missingPolicy === "placeholder"
      ) {
        container.appendChild(this.createMissingPlaceholder(this._activeId));
        return;
      }

      if (this._thumbnail && this._thumbnail.src.length > 0) {
        container.appendChild(this.createThumbnailStage(this._thumbnail));
        return;
      }

      container.appendChild(this.createEmptyState());
      return;
    }

    if (this._mode === "single") {
      this.renderSingle(container, version, firstSnapshot);
      return;
    }

    if (this._mode === "strip") {
      this.renderStrip(container, version);
      return;
    }

    this.renderGallery(container, version, firstSnapshot);
  }
}

export function registerBundleSnapshotsElement(
  tagName: string = DEFAULT_SNAPSHOTS_TAG_NAME,
): boolean {
  if (typeof customElements === "undefined") {
    return false;
  }
  if (!customElements.get(tagName)) {
    customElements.define(tagName, IpabBundleSnapshotsElement);
  }
  return true;
}
