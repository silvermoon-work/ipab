// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HubOwnerUiSnapshot } from "../../src/hub-ui-html.js";
import { App } from "../../src/hub-ui-app/App.js";
import {
  HubApiError,
  cn,
  fetchHubSnapshot,
  fmtBytes,
  fmtRelativeRemaining,
  fmtShortTime,
  fmtTime,
  getInitials,
  isValidPubkeyShape,
  mutateHubMember,
  postHubApi,
  readBootstrapConfig,
  readCsrfToken,
  reviewJoinRequest,
  shortKey,
  updateHubAuthority,
} from "../../src/hub-ui-app/api.js";
import {
  ConfirmDialog,
  type ConfirmDialogRequest,
} from "../../src/hub-ui-app/components/ConfirmDialog.js";
import { ShortcutsDialog } from "../../src/hub-ui-app/components/ShortcutsDialog.js";
import { ToastStack } from "../../src/hub-ui-app/components/ToastStack.js";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CopyButton,
  DialogModal,
  Input,
  MonoValue,
  SelectField,
  Separator,
  Tooltip,
  TooltipProvider,
} from "../../src/hub-ui-app/components/ui/primitives.js";
import { AuthorityView } from "../../src/hub-ui-app/views/AuthorityView.js";
import { MembersView } from "../../src/hub-ui-app/views/MembersView.js";
import { OverviewView } from "../../src/hub-ui-app/views/OverviewView.js";
import { RequestsView } from "../../src/hub-ui-app/views/RequestsView.js";

const OWNER_KEY = "OwnerPubKey_0123456789abcdefghijklmnopqrstu";
const HUB_KEY_1 = "HubKeyOne___0123456789abcdefghijklmnopqrstu";
const HUB_KEY_2 = "HubKeyTwo___0123456789abcdefghijklmnopqrstu";
const HUB_KEY_3 = "HubKeyThree_0123456789abcdefghijklmnopqrstu";
const MEMBER_KEY_1 = "MemberOne___0123456789abcdefghijklmnopqrstu";
const MEMBER_KEY_2 = "MemberTwo___0123456789abcdefghijklmnopqrstu";
const APPLICANT_KEY_1 = "ApplicantOne0123456789abcdefghijklmnopqrstu";
const APPLICANT_KEY_2 = "ApplicantTwo0123456789abcdefghijklmnopqrstu";

function makeSnapshot(
  overrides: Partial<HubOwnerUiSnapshot> & {
    omitInfo?: boolean;
    omitPointers?: boolean;
    omitAuthority?: boolean;
  } = {},
): HubOwnerUiSnapshot {
  const { omitInfo, omitPointers, omitAuthority, ...rest } = overrides;
  const futureFar = new Date(Date.now() + 72 * 3_600_000).toISOString();
  const futureSoon = new Date(Date.now() + 3 * 3_600_000).toISOString();
  const base: HubOwnerUiSnapshot = {
    v: 1,
    fetchedAt: "2026-12-06T12:00:00.000Z",
    mode: "same-host-local",
    target: {
      hubUrl: "http://127.0.0.1:8787",
      expectedOwner: OWNER_KEY,
      source: "static",
      alias: "team-hub",
    },
    session: {
      localPublicKey: OWNER_KEY,
      isOwner: true,
      readOnlyFlag: false,
      writable: true,
      readOnlyReason: null,
    },
    trust: {
      verified: true,
      authoritySignatureValid: true,
      hubKeyAuthorized: true,
      headSignatureValid: true,
      signedAtFresh: true,
      verifiedAt: "2026-12-06T12:00:00.000Z",
    },
    info: {
      swarmId: "swarm-alpha",
      name: "Alpha Team",
      owner: OWNER_KEY,
      hubPublicKey: HUB_KEY_1,
      headCid: "bafyhead000000000000000000000000000000000001",
      seq: 7,
      signedAt: "2026-12-06T11:59:00.000Z",
      headSignature: "sig-head",
      limits: {
        maxBlockBytes: 4 * 1024 * 1024,
        maxBatchCids: 256,
        maxBatchBytes: 32 * 1024 * 1024,
        maxMutationOps: 256,
      },
    },
    pointers: {
      headCid: "bafyhead000000000000000000000000000000000001",
      snapshotCid: "bafysnap000000000000000000000000000000000001",
      fsRootCid: "bafyfsrt000000000000000000000000000000000001",
      membershipCid: "bafymemb000000000000000000000000000000000001",
      profilesCid: "bafyprof000000000000000000000000000000000001",
      authorityCid: "bafyauth000000000000000000000000000000000001",
      updatedAt: "2026-12-06T11:59:00.000Z",
    },
    authority: {
      authorityCid: "bafyauth000000000000000000000000000000000001",
      authorityEpoch: 2,
      updatedAt: "2026-12-06T11:00:00.000Z",
      authorizedHubKeys: [HUB_KEY_1, HUB_KEY_2],
      keys: [
        { publicKey: HUB_KEY_1, active: true },
        { publicKey: HUB_KEY_2, active: false },
      ],
    },
    requests: {
      available: true,
      pendingCount: 2,
      maxPendingRequests: 256,
      items: [
        {
          requestId: "req-1",
          publicKey: APPLICANT_KEY_1,
          name: "Alice Doe",
          note: "Workstation",
          createdAt: "2026-12-06T10:00:00.000Z",
          expiresAt: futureFar,
        },
        {
          requestId: "req-2",
          publicKey: APPLICANT_KEY_2,
          name: "Bob",
          createdAt: "2026-12-06T11:00:00.000Z",
          expiresAt: futureSoon,
        },
      ],
    },
    members: {
      available: true,
      totalCount: 3,
      rwCount: 2,
      roCount: 1,
      items: [
        {
          publicKey: OWNER_KEY,
          permissions: ["read", "write"],
          isOwner: true,
          immutable: true,
          profile: {
            name: "Swarm Owner",
            description: "Primary admin",
          },
        },
        {
          publicKey: MEMBER_KEY_1,
          permissions: ["read", "write"],
          isOwner: false,
          immutable: false,
          profile: {
            name: "Carol Engineer",
            description: "Build bot",
          },
        },
        {
          publicKey: MEMBER_KEY_2,
          permissions: ["read"],
          isOwner: false,
          immutable: false,
        },
      ],
    },
    history: [
      {
        seq: 7,
        snapshotCid: "bafysnap000000000000000000000000000000000007",
        fsRootCid: "bafyfsrt000000000000000000000000000000000007",
        membershipCid: "bafymemb000000000000000000000000000000000007",
        profilesCid: "bafyprof000000000000000000000000000000000007",
        authorityCid: "bafyauth000000000000000000000000000000000007",
        updatedAt: "2026-12-06T11:59:00.000Z",
        current: true,
        changes: ["fs", "membership", "profiles", "authority"],
      },
      {
        seq: 6,
        snapshotCid: "bafysnap000000000000000000000000000000000006",
        fsRootCid: "bafyfsrt000000000000000000000000000000000006",
        membershipCid: "bafymemb000000000000000000000000000000000006",
        profilesCid: "bafyprof000000000000000000000000000000000006",
        authorityCid: "bafyauth000000000000000000000000000000000006",
        updatedAt: "2026-12-06T11:30:00.000Z",
        current: false,
        changes: [],
      },
    ],
    historyWindow: {
      observedCount: 2,
      configuredMax: 64,
      defaultMax: 64,
      source: "same-host-local",
    },
    storage: {
      available: true,
      scope: "same-host-local",
      blockCount: 42,
      totalBytes: 20480,
      note: "Local block store scanned read-only.",
    },
    policy: {
      source: "default-baseline",
      maxPendingRequests: 256,
      requestTtlMs: 7 * 86_400_000,
      rateLimitMax: 20,
      rateLimitWindowMs: 60_000,
      maxJoinRequestBodyBytes: 8192,
      note: "Join policy is controlled by hub serve flags.",
    },
    invites: {
      joinCommand: `ipab swarm join http://127.0.0.1:8787 --owner ${OWNER_KEY}`,
      connectCommand: `ipab swarm connect http://127.0.0.1:8787 --owner ${OWNER_KEY}`,
    },
    ...rest,
  };
  if (omitInfo) delete base.info;
  if (omitPointers) delete base.pointers;
  if (omitAuthority) delete base.authority;
  return base;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const desc = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  ) as { set?: (this: HTMLInputElement, v: string) => void } | undefined;
  desc?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function findButton(label: string | RegExp): HTMLButtonElement {
  const buttons = Array.from(document.querySelectorAll("button"));
  const found = buttons.find((b) => {
    const aria = b.getAttribute("aria-label");
    const content = b.textContent.trim();
    const text = (aria ?? content).trim();
    return typeof label === "string"
      ? text === label || content === label
      : label.test(text) || label.test(content);
  });
  if (!found) {
    throw new Error(
      `Button not found: ${String(label)}. Available: ${buttons.map((b) => b.getAttribute("aria-label") ?? b.textContent.trim()).join(" | ")}`,
    );
  }
  return found;
}

async function selectRadixOption(
  triggerAriaLabel: string,
  optionLabel: string,
): Promise<void> {
  const trigger = document.querySelector<HTMLButtonElement>(
    `button[aria-label="${triggerAriaLabel}"]`,
  );
  if (!trigger) {
    throw new Error(`Select trigger not found: ${triggerAriaLabel}`);
  }
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await Promise.resolve();
  });
  const options = Array.from(
    document.querySelectorAll<HTMLElement>('[role="option"]'),
  );
  const target = options.find((opt) => opt.textContent.trim() === optionLabel);
  if (!target) {
    throw new Error(
      `Select option not found: ${optionLabel}. Available: ${options.map((o) => o.textContent.trim()).join(" | ")}`,
    );
  }
  await act(async () => {
    target.click();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe(
  "Hub Owner UI React application (hub-ui-app)",
  { tags: ["unit"] },
  () => {
    let root: Root | undefined;
    let container: HTMLDivElement | undefined;

    beforeEach(() => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      vi.stubGlobal(
        "ResizeObserver",
        class ResizeObserver {
          observe() {}
          unobserve() {}
          disconnect() {}
        },
      );
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: vi.fn().mockImplementation((query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      });
      Object.defineProperty(HTMLElement.prototype, "hasPointerCapture", {
        configurable: true,
        writable: true,
        value: () => false,
      });
      Object.defineProperty(HTMLElement.prototype, "setPointerCapture", {
        configurable: true,
        writable: true,
        value: () => {},
      });
      Object.defineProperty(HTMLElement.prototype, "releasePointerCapture", {
        configurable: true,
        writable: true,
        value: () => {},
      });
      Object.defineProperty(Element.prototype, "scrollIntoView", {
        configurable: true,
        writable: true,
        value: () => {},
      });
      document.head.innerHTML =
        '<meta name="ipab-csrf-token" content="csrf-token-123" />' +
        '<script id="ipab-hub-ui-bootstrap" type="application/json">{"mode":"same-host-local","writable":true}</script>';
      document.body.innerHTML = "";
      document.documentElement.classList.remove("dark");
      window.localStorage.clear();
    });

    afterEach(async () => {
      await act(async () => {
        root?.unmount();
        await Promise.resolve();
      });
      root = undefined;
      container = undefined;
      document.body.replaceChildren();
      document.head.replaceChildren();
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    async function renderNode(element: ReactElement): Promise<HTMLDivElement> {
      if (!container) {
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
      }
      await act(async () => {
        root!.render(element);
        await Promise.resolve();
      });
      return container;
    }

    it("covers api.ts formatting, config reading, and HTTP error handling", async () => {
      expect(readCsrfToken()).toBe("csrf-token-123");
      expect(readBootstrapConfig()).toEqual({
        mode: "same-host-local",
        writable: true,
      });

      document.head.innerHTML =
        '<script id="ipab-hub-ui-bootstrap" type="application/json">{"mode":"remote-proxy","writable":false}</script>';
      expect(readCsrfToken()).toBe("");
      expect(readBootstrapConfig()).toEqual({
        mode: "remote-proxy",
        writable: false,
      });

      document.head.innerHTML =
        '<script id="ipab-hub-ui-bootstrap" type="application/json">{bad-json</script>';
      expect(readBootstrapConfig()).toEqual({
        mode: "remote-proxy",
        writable: false,
      });

      document.head.innerHTML = "";
      expect(readBootstrapConfig()).toEqual({
        mode: "remote-proxy",
        writable: false,
      });

      expect(cn("a", false, null, undefined, "b")).toBe("a b");
      expect(shortKey(undefined)).toBe("—");
      expect(shortKey("short-key", 10, 6)).toBe("short-key");
      expect(shortKey(OWNER_KEY, 6, 4)).toBe(
        `${OWNER_KEY.slice(0, 6)}…${OWNER_KEY.slice(-4)}`,
      );
      expect(fmtTime(undefined)).toBe("—");
      expect(fmtTime("not-a-date")).toBe("not-a-date");
      expect(fmtTime("2026-12-06T12:00:00.000Z")).not.toBe("—");
      expect(fmtShortTime(undefined)).toBe("—");
      expect(fmtShortTime("not-a-date")).toBe("not-a-date");
      expect(fmtShortTime("2026-12-06T12:00:00.000Z")).not.toBe("—");
      expect(fmtBytes(undefined)).toBe("—");
      expect(fmtBytes(Number.NaN)).toBe("—");
      expect(fmtBytes(512)).toBe("512 B");
      expect(fmtBytes(2048)).toBe("2.00 KB");
      expect(fmtBytes(5 * 1024 * 1024)).toBe("5.00 MB");

      expect(fmtRelativeRemaining("invalid-iso")).toEqual({
        text: "—",
        urgent: false,
      });
      expect(
        fmtRelativeRemaining(new Date(Date.now() - 10_000).toISOString()),
      ).toEqual({ text: "Expired", urgent: true });
      const soon = fmtRelativeRemaining(
        new Date(Date.now() + 2 * 3_600_000 + 300_000).toISOString(),
      );
      expect(soon.urgent).toBe(true);
      expect(soon.text).toContain("h");
      const later = fmtRelativeRemaining(
        new Date(Date.now() + 50 * 3_600_000).toISOString(),
      );
      expect(later.urgent).toBe(false);
      expect(later.text).toContain("d");

      expect(isValidPubkeyShape(OWNER_KEY)).toBe(true);
      expect(isValidPubkeyShape("bad")).toBe(false);

      expect(getInitials("   ")).toBe("?");
      expect(getInitials("Alice Doe")).toBe("AD");
      expect(getInitials("Solo")).toBe("SO");
      expect(getInitials("...!!!")).toBe("..");

      const fetchMock = vi.fn<typeof fetch>();
      vi.stubGlobal("fetch", fetchMock);

      // fetchHubSnapshot success, JSON error, non-JSON error
      const snap = makeSnapshot();
      fetchMock.mockResolvedValueOnce(jsonResponse(snap));
      expect((await fetchHubSnapshot()).info?.swarmId).toBe("swarm-alpha");

      fetchMock.mockResolvedValueOnce(
        jsonResponse({ error: { code: "BAD_HUB", message: "Hub down" } }, 502),
      );
      await expect(fetchHubSnapshot()).rejects.toMatchObject({
        name: "HubApiError",
        status: 502,
        code: "BAD_HUB",
        message: "Hub down",
      });

      fetchMock.mockResolvedValueOnce(
        new Response("plain text", { status: 500 }),
      );
      await expect(fetchHubSnapshot()).rejects.toMatchObject({
        status: 500,
        code: "HTTP_ERROR",
        message: "Snapshot HTTP 500",
      });

      // postHubApi success, JSON error with details, non-JSON error
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ seq: 8, headCid: "bafy" }),
      );
      expect(await postHubApi("/api/test", { a: 1 }, "tok")).toEqual({
        seq: 8,
        headCid: "bafy",
      });

      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              code: "CONFLICT",
              message: "Epoch mismatch",
              details: { expected: 3 },
            },
          },
          409,
        ),
      );
      await expect(postHubApi("/api/test", {}, "tok")).rejects.toMatchObject({
        status: 409,
        code: "CONFLICT",
        message: "Epoch mismatch",
        details: { expected: 3 },
      });

      fetchMock.mockResolvedValueOnce(new Response("oops", { status: 503 }));
      await expect(postHubApi("/api/test", {}, "tok")).rejects.toBeInstanceOf(
        HubApiError,
      );

      // API helper wrappers
      fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));
      await reviewJoinRequest("tok", { requestId: "r1", decision: "reject" });
      fetchMock.mockResolvedValueOnce(jsonResponse({ seq: 9, headCid: "c1" }));
      await mutateHubMember("tok", { op: "remove", publicKey: MEMBER_KEY_1 });
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ seq: 10, headCid: "c2", authorityEpoch: 3 }),
      );
      await updateHubAuthority("tok", {
        authorizedHubKeys: [HUB_KEY_1],
        expectedAuthorityEpoch: 3,
      });
    });

    it("renders primitives, CopyButton, SelectField, DialogModal, ConfirmDialog, ShortcutsDialog, and ToastStack", async () => {
      vi.useFakeTimers();
      const onCopied = vi.fn();
      const onValueChange = vi.fn();
      const onOpenChange = vi.fn();
      const onDismiss = vi.fn();

      const writeText = vi
        .fn<(text: string) => Promise<void>>()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("denied"));
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });

      await renderNode(
        createElement(
          TooltipProvider,
          null,
          createElement(
            Card,
            null,
            createElement(
              CardHeader,
              null,
              createElement(CardTitle, null, "Primitives"),
            ),
            createElement(
              CardContent,
              null,
              createElement(
                Button,
                { variant: "primary", size: "md" },
                "Primary",
              ),
              createElement(
                Button,
                { variant: "secondary", size: "xs" },
                "Sec",
              ),
              createElement(Button, { variant: "ghost", size: "icon" }, "G"),
              createElement(Badge, { tone: "success", size: "xs" }, "Ok"),
              createElement(Badge, { tone: "danger", size: "sm" }, "Err"),
              createElement(Input, { placeholder: "input-ph" }),
              createElement(Separator, { orientation: "horizontal" }),
              createElement(Separator, { orientation: "vertical" }),
              createElement(Tooltip, {
                content: "Tip",
                children: createElement("span", null, "Hover"),
              }),
              createElement(SelectField, {
                ariaLabel: "Pick mode",
                value: "a",
                onValueChange,
                options: [
                  { value: "a", label: "Alpha", mono: true },
                  { value: "b", label: "Beta" },
                ],
              }),
              createElement(CopyButton, {
                text: "hello",
                label: "greeting",
                onCopied,
                compact: false,
              }),
              createElement(MonoValue, {
                value: OWNER_KEY,
                label: "owner",
                onCopied,
                pill: true,
              }),
              createElement(DialogModal, {
                open: true,
                onOpenChange,
                title: "Modal Title",
                description: "Modal Desc",
                footer: createElement(Button, null, "FooterBtn"),
                children: createElement("div", null, "Modal Body"),
              }),
              createElement(ShortcutsDialog, {
                open: true,
                onOpenChange,
              }),
              createElement(ToastStack, {
                toasts: [
                  { id: 1, message: "Saved", tone: "ok" },
                  { id: 2, message: "Failed", tone: "err" },
                  { id: 3, message: "Notice", tone: "info" },
                ],
                onDismiss,
              }),
            ),
          ),
        ),
      );

      // CopyButton success -> copied state resets after 1600ms
      const copyGreeting = findButton("Copy greeting");
      await act(async () => {
        copyGreeting.click();
        await Promise.resolve();
      });
      expect(onCopied).toHaveBeenCalledWith("greeting", true);
      expect(copyGreeting.textContent).toContain("Copied");
      act(() => {
        vi.advanceTimersByTime(1700);
      });
      expect(copyGreeting.textContent).toContain("Copy");

      // CopyButton clipboard rejection
      const copyOwner = findButton("Copy owner");
      await act(async () => {
        copyOwner.click();
        await Promise.resolve();
      });
      expect(onCopied).toHaveBeenCalledWith("owner", false);

      // ShortcutsDialog Done button + ToastStack dismiss
      act(() => {
        findButton("Done").click();
        findButton("Dismiss notification").click();
      });
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(onDismiss).toHaveBeenCalledWith(1);

      // ConfirmDialog with typed match + error recovery + success
      const onConfirmClose = vi.fn();
      const onConfirmError = vi.fn();
      const confirmAction = vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(new Error("boom"))
        .mockRejectedValueOnce("string-fail")
        .mockResolvedValueOnce(undefined);

      const req: ConfirmDialogRequest = {
        title: "Danger Op",
        description: "Careful",
        danger: true,
        confirmLabel: "Proceed",
        paragraphs: [
          { text: "Alert text", alert: true },
          { text: "Muted text", muted: true },
        ],
        codeText: "CODE-XYZ",
        requireTypedMatch: "CONFIRM1",
        onConfirm: confirmAction,
      };

      await renderNode(
        createElement(ConfirmDialog, {
          request: req,
          onClose: onConfirmClose,
          onError: onConfirmError,
        }),
      );

      const proceedBtn = findButton("Proceed");
      expect(proceedBtn.disabled).toBe(true);
      const matchInput = document.getElementById(
        "confirm-typed-match",
      ) as HTMLInputElement;
      act(() => {
        setInputValue(matchInput, "CONFIRM1");
      });
      expect(proceedBtn.disabled).toBe(false);

      // 1st click: rejects with Error
      await act(async () => {
        proceedBtn.click();
        await Promise.resolve();
      });
      expect(onConfirmError).toHaveBeenCalledWith("boom");
      expect(onConfirmClose).not.toHaveBeenCalled();

      // 2nd click: rejects with non-Error
      await act(async () => {
        proceedBtn.click();
        await Promise.resolve();
      });
      expect(onConfirmError).toHaveBeenCalledWith("string-fail");

      // 3rd click: resolves and closes
      await act(async () => {
        proceedBtn.click();
        await Promise.resolve();
      });
      expect(onConfirmClose).toHaveBeenCalledTimes(1);

      // Non-danger ConfirmDialog closed via Close dialog X button
      await renderNode(
        createElement(ConfirmDialog, {
          request: {
            title: "Simple Op",
            confirmLabel: "Go",
            paragraphs: [{ text: "Proceed?" }],
            onConfirm: vi
              .fn<() => Promise<void>>()
              .mockResolvedValue(undefined),
          },
          onClose: onConfirmClose,
          onError: onConfirmError,
        }),
      );
      act(() => {
        findButton("Close dialog").click();
      });
      expect(onConfirmClose).toHaveBeenCalledTimes(2);

      // Non-danger closed ConfirmDialog
      await renderNode(
        createElement(ConfirmDialog, {
          request: null,
          onClose: onConfirmClose,
          onError: onConfirmError,
        }),
      );
    });

    it("exercises OverviewView across full, warning/danger, and degraded states", async () => {
      const onNavigate = vi.fn();
      const onCopied = vi.fn();

      await renderNode(
        createElement(
          TooltipProvider,
          null,
          createElement(OverviewView, {
            snapshot: makeSnapshot(),
            onNavigate,
            onCopied,
          }),
        ),
      );

      // Fill invite code & alias inputs
      const codeInput = document.getElementById(
        "invite-code",
      ) as HTMLInputElement;
      const aliasInput = document.getElementById(
        "invite-alias",
      ) as HTMLInputElement;
      act(() => {
        setInputValue(codeInput, "secret-code");
        setInputValue(aliasInput, "work");
      });
      expect(document.body.textContent).toContain('--code "secret-code"');
      expect(document.body.textContent).toContain("--alias work");

      // Click interactive KPI cards
      act(() => {
        findButton(/Pending Requests/).click();
        findButton(/Members/).click();
        findButton(/Hub Authority/).click();
      });
      expect(onNavigate).toHaveBeenCalledWith("requests");
      expect(onNavigate).toHaveBeenCalledWith("members");
      expect(onNavigate).toHaveBeenCalledWith("authority");

      // High queue pressure (>=90%), unverified authority, degraded/unavailable fields
      const degraded = makeSnapshot({
        mode: "remote-proxy",
        session: {
          localPublicKey: MEMBER_KEY_1,
          isOwner: false,
          readOnlyFlag: false,
          writable: false,
          readOnlyReason: "not-owner",
          readOnlyMessage: "Not owner",
        },
        trust: {
          verified: false,
          authoritySignatureValid: false,
          hubKeyAuthorized: false,
          headSignatureValid: false,
          signedAtFresh: false,
          verifiedAt: "2026-12-06T12:00:00.000Z",
          errorCode: "INVALID_AUTHORITY_EPOCH",
          reason: "Bad epoch",
        },
        omitInfo: true,
        omitPointers: true,
        omitAuthority: true,
        requests: {
          available: false,
          pendingCount: 0,
          maxPendingRequests: 0,
          items: [],
        },
        members: {
          available: false,
          totalCount: 0,
          rwCount: 0,
          roCount: 0,
          items: [],
        },
        history: [],
        historyWindow: {
          observedCount: 0,
          configuredMax: null,
          defaultMax: 64,
          source: "default-baseline",
        },
        storage: {
          available: false,
          scope: "remote-only",
          note: "Unavailable remotely.",
        },
      });
      await renderNode(
        createElement(
          TooltipProvider,
          null,
          createElement(OverviewView, {
            snapshot: degraded,
            onNavigate,
            onCopied,
          }),
        ),
      );
      expect(document.body.textContent).toContain("No snapshots loaded.");
      expect(document.body.textContent).toContain("Local-only");

      // Queue warning (80%) and danger (95%) + active hub unauthorized
      await renderNode(
        createElement(
          TooltipProvider,
          null,
          createElement(OverviewView, {
            snapshot: makeSnapshot({
              trust: {
                verified: false,
                authoritySignatureValid: true,
                hubKeyAuthorized: false,
                headSignatureValid: false,
                signedAtFresh: true,
                verifiedAt: "2026-12-06T12:00:00.000Z",
                errorCode: "HUB_NOT_AUTHORIZED",
              },
              requests: {
                available: true,
                pendingCount: 240,
                maxPendingRequests: 256,
                items: [],
              },
            }),
            onNavigate,
            onCopied,
          }),
        ),
      );
      expect(document.body.textContent).toContain("Active hub not authorized");

      await renderNode(
        createElement(
          TooltipProvider,
          null,
          createElement(OverviewView, {
            snapshot: makeSnapshot({
              requests: {
                available: true,
                pendingCount: 200,
                maxPendingRequests: 256,
                items: [],
              },
            }),
            onNavigate,
            onCopied,
          }),
        ),
      );
      expect(document.body.textContent).toContain("78%");
    });

    it("exercises RequestsView approve, reject, search, errors, empty and read-only states", async () => {
      const fetchMock = vi.fn<typeof fetch>();
      vi.stubGlobal("fetch", fetchMock);
      const onFilterChange = vi.fn();
      const onNavigate = vi.fn();
      const onCopied = vi.fn();
      const onToast = vi.fn();
      const onRefresh = vi
        .fn<() => Promise<void>>()
        .mockResolvedValue(undefined);
      const onOverlayOpenChange = vi.fn();

      const snap = makeSnapshot();
      await renderNode(
        createElement(
          TooltipProvider,
          null,
          createElement(RequestsView, {
            snapshot: snap,
            csrfToken: "tok",
            filter: "",
            onFilterChange,
            onNavigate,
            onCopied,
            onToast,
            onRefresh,
            onOverlayOpenChange,
          }),
        ),
      );

      // Search input change
      const search = document.getElementById("view-search") as HTMLInputElement;
      act(() => {
        setInputValue(search, "Alice");
      });
      expect(onFilterChange).toHaveBeenCalledWith("Alice");

      // Approve first request (with seq receipt)
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ seq: 8, headCid: "bafynew" }),
      );
      await act(async () => {
        findButton("Approve").click();
        await Promise.resolve();
      });
      expect(onToast).toHaveBeenCalledWith(
        "Approved Alice Doe (seq #8).",
        "ok",
      );
      expect(onRefresh).toHaveBeenCalled();

      // Change permission dropdown to Read only and approve without seq receipt
      await selectRadixOption("Permission for Alice Doe", "Read only");
      fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));
      await act(async () => {
        findButton("Approve").click();
        await Promise.resolve();
      });
      expect(onToast).toHaveBeenCalledWith("Approved Alice Doe.", "ok");
      await selectRadixOption("Permission for Alice Doe", "Read + Write");

      // Approve with REQUEST_NOT_FOUND 404
      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          { error: { code: "REQUEST_NOT_FOUND", message: "gone" } },
          404,
        ),
      );
      await act(async () => {
        findButton("Approve").click();
        await Promise.resolve();
      });
      expect(onToast).toHaveBeenCalledWith(
        "Request was already handled or expired; refreshing queue.",
        "info",
      );

      // Approve with generic error
      fetchMock.mockRejectedValueOnce(new Error("network fail"));
      await act(async () => {
        findButton("Approve").click();
        await Promise.resolve();
      });
      expect(onToast).toHaveBeenCalledWith("network fail", "err");

      // Reject two-step: click Reject -> Cancel -> Reject -> Confirm Reject (ok, 404, generic err)
      act(() => {
        findButton("Reject").click();
      });
      act(() => {
        findButton("Cancel").click();
      });
      act(() => {
        findButton("Reject").click();
      });
      fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));
      await act(async () => {
        findButton("Confirm Reject").click();
        await Promise.resolve();
      });
      expect(onToast).toHaveBeenCalledWith(
        "Rejected join request from Alice Doe.",
        "info",
      );

      act(() => {
        findButton("Reject").click();
      });
      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          { error: { code: "REQUEST_NOT_FOUND", message: "gone" } },
          404,
        ),
      );
      await act(async () => {
        findButton("Confirm Reject").click();
        await Promise.resolve();
      });
      expect(onToast).toHaveBeenLastCalledWith(
        "Request was already handled or expired; refreshing queue.",
        "info",
      );

      act(() => {
        findButton("Reject").click();
      });
      fetchMock.mockRejectedValueOnce("reject-boom");
      await act(async () => {
        findButton("Confirm Reject").click();
        await Promise.resolve();
      });
      expect(onToast).toHaveBeenLastCalledWith("reject-boom", "err");

      // Filtered empty state
      await renderNode(
        createElement(
          TooltipProvider,
          null,
          createElement(RequestsView, {
            snapshot: snap,
            csrfToken: "tok",
            filter: "no-match-xyz",
            onFilterChange,
            onNavigate,
            onCopied,
            onToast,
            onRefresh,
            onOverlayOpenChange,
          }),
        ),
      );
      expect(document.body.textContent).toContain("No matching join requests");

      // Truly empty queue -> click CTA to Overview
      await renderNode(
        createElement(
          TooltipProvider,
          null,
          createElement(RequestsView, {
            snapshot: makeSnapshot({
              requests: {
                available: true,
                pendingCount: 0,
                maxPendingRequests: 256,
                items: [],
              },
            }),
            csrfToken: "tok",
            filter: "",
            onFilterChange,
            onNavigate,
            onCopied,
            onToast,
            onRefresh,
            onOverlayOpenChange,
          }),
        ),
      );
      act(() => {
        findButton("Copy invite command in Overview").click();
      });
      expect(onNavigate).toHaveBeenCalledWith("overview");

      // Read-only & high-water & unavailable states
      await renderNode(
        createElement(
          TooltipProvider,
          null,
          createElement(RequestsView, {
            snapshot: makeSnapshot({
              session: {
                localPublicKey: OWNER_KEY,
                isOwner: true,
                readOnlyFlag: true,
                writable: false,
                readOnlyReason: "read-only-flag",
              },
              requests: {
                ...snap.requests,
                pendingCount: 240,
              },
            }),
            csrfToken: "tok",
            filter: "",
            onFilterChange,
            onNavigate,
            onCopied,
            onToast,
            onRefresh,
            onOverlayOpenChange,
          }),
        ),
      );
      expect(document.body.textContent).toContain("Read-only");

      await renderNode(
        createElement(
          TooltipProvider,
          null,
          createElement(RequestsView, {
            snapshot: makeSnapshot({
              requests: {
                available: false,
                pendingCount: 0,
                maxPendingRequests: 256,
                items: [],
              },
            }),
            csrfToken: "tok",
            filter: "",
            onFilterChange,
            onNavigate,
            onCopied,
            onToast,
            onRefresh,
            onOverlayOpenChange,
          }),
        ),
      );
      expect(document.body.textContent).toContain(
        "Join requests require Swarm Owner identity.",
      );
    });

    it("exercises MembersView add, remove, search, read-only, and unavailable states", async () => {
      const fetchMock = vi.fn<typeof fetch>();
      vi.stubGlobal("fetch", fetchMock);
      const onFilterChange = vi.fn();
      const onCopied = vi.fn();
      const onToast = vi.fn();
      const onRefresh = vi
        .fn<() => Promise<void>>()
        .mockResolvedValue(undefined);
      const onConfirm = vi.fn<(req: ConfirmDialogRequest) => void>();
      const onOverlayOpenChange = vi.fn();

      const snap = makeSnapshot();
      await renderNode(
        createElement(
          TooltipProvider,
          null,
          createElement(MembersView, {
            snapshot: snap,
            csrfToken: "tok",
            filter: "",
            onFilterChange,
            onCopied,
            onToast,
            onRefresh,
            onConfirm,
            onOverlayOpenChange,
          }),
        ),
      );

      // Search filter input
      const search = document.getElementById("view-search") as HTMLInputElement;
      act(() => {
        setInputValue(search, "Carol");
      });
      expect(onFilterChange).toHaveBeenCalledWith("Carol");

      // Filter members by permission (Read only / Read + Write / All permissions)
      await selectRadixOption("Filter members by permission", "Read only");
      expect(document.body.textContent).not.toContain("Carol Engineer");
      await selectRadixOption("Filter members by permission", "Read + Write");
      expect(document.body.textContent).toContain("Carol Engineer");
      await selectRadixOption(
        "Filter members by permission",
        "All permissions",
      );

      // Change member permission inline (success + error)
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ seq: 8, headCid: "bafy8" }),
      );
      await selectRadixOption("Permissions for Carol Engineer", "Read only");
      expect(onToast).toHaveBeenCalledWith(
        "Updated member permissions (seq #8).",
        "ok",
      );

      fetchMock.mockRejectedValueOnce(new Error("perm-update-failed"));
      await selectRadixOption(
        `Permissions for ${MEMBER_KEY_2}`,
        "Read + Write",
      );
      expect(onToast).toHaveBeenCalledWith("perm-update-failed", "err");

      // Open Add Member dialog -> test invalid key, API error, RO permission, then success
      act(() => {
        findButton("Add Member").click();
      });
      expect(onOverlayOpenChange).toHaveBeenCalledWith(true);
      await selectRadixOption("New member permissions", "Read only");

      const pkInput = document.getElementById(
        "add-member-pubkey",
      ) as HTMLInputElement;
      const form = pkInput.closest("form")!;

      act(() => {
        setInputValue(pkInput, "invalid-short");
      });
      await act(async () => {
        form.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });
      expect(onToast).toHaveBeenCalledWith(
        "Enter a valid base64url Ed25519 public key.",
        "err",
      );

      act(() => {
        setInputValue(pkInput, APPLICANT_KEY_1);
      });
      fetchMock.mockRejectedValueOnce(new Error("add-failed"));
      await act(async () => {
        form.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });
      expect(onToast).toHaveBeenCalledWith("add-failed", "err");

      fetchMock.mockResolvedValueOnce(
        jsonResponse({ seq: 9, headCid: "bafy9" }),
      );
      await act(async () => {
        form.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });
      expect(onToast).toHaveBeenCalledWith("Added member (seq #9).", "ok");

      // Reopen and close Add Member modal via X button
      act(() => {
        findButton("Add Member").click();
      });
      act(() => {
        findButton("Close dialog").click();
      });

      // Click Remove on first removable member -> triggers onConfirm -> run its onConfirm
      act(() => {
        findButton("Remove").click();
      });
      expect(onConfirm).toHaveBeenCalledTimes(1);
      const confirmCall = onConfirm.mock.calls[0]![0];
      expect(confirmCall.title).toBe("Remove Swarm Member");
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ seq: 10, headCid: "bafy10" }),
      );
      await confirmCall.onConfirm();
      expect(onToast).toHaveBeenCalledWith("Removed member (seq #10).", "ok");

      // Filtered empty, read-only, and unavailable
      await renderNode(
        createElement(
          TooltipProvider,
          null,
          createElement(MembersView, {
            snapshot: snap,
            csrfToken: "tok",
            filter: "no-such-member",
            onFilterChange,
            onCopied,
            onToast,
            onRefresh,
            onConfirm,
            onOverlayOpenChange,
          }),
        ),
      );
      expect(document.body.textContent).toContain(
        "No members match the current filter.",
      );

      await renderNode(
        createElement(
          TooltipProvider,
          null,
          createElement(MembersView, {
            snapshot: makeSnapshot({
              session: {
                localPublicKey: OWNER_KEY,
                isOwner: true,
                readOnlyFlag: true,
                writable: false,
                readOnlyReason: "read-only-flag",
              },
            }),
            csrfToken: "tok",
            filter: "",
            onFilterChange,
            onCopied,
            onToast,
            onRefresh,
            onConfirm,
            onOverlayOpenChange,
          }),
        ),
      );
      expect(document.body.textContent).toContain("Read-only");

      await renderNode(
        createElement(
          TooltipProvider,
          null,
          createElement(MembersView, {
            snapshot: makeSnapshot({
              members: {
                available: false,
                totalCount: 0,
                rwCount: 0,
                roCount: 0,
                items: [],
              },
            }),
            csrfToken: "tok",
            filter: "",
            onFilterChange,
            onCopied,
            onToast,
            onRefresh,
            onConfirm,
            onOverlayOpenChange,
          }),
        ),
      );
      expect(document.body.textContent).toContain("Members unavailable.");
    });

    it("exercises AuthorityView authorize, atomic replace, revoke active/standby, conflicts, and single-key guard", async () => {
      const fetchMock = vi.fn<typeof fetch>();
      vi.stubGlobal("fetch", fetchMock);
      const onCopied = vi.fn();
      const onToast = vi.fn();
      const onRefresh = vi
        .fn<() => Promise<void>>()
        .mockResolvedValue(undefined);
      const onConfirm = vi.fn<(req: ConfirmDialogRequest) => void>();
      const onOverlayOpenChange = vi.fn();

      await renderNode(
        createElement(
          TooltipProvider,
          null,
          createElement(AuthorityView, {
            snapshot: makeSnapshot(),
            csrfToken: "tok",
            onCopied,
            onToast,
            onRefresh,
            onConfirm,
            onOverlayOpenChange,
          }),
        ),
      );

      // Authorize New Hub Key: invalid, duplicate, epoch conflict, generic err, success
      const authInput = document.querySelector(
        'input[placeholder*="New Hub Ed25519"]',
      ) as HTMLInputElement;
      const authForm = authInput.closest("form")!;

      act(() => {
        setInputValue(authInput, "short");
      });
      await act(async () => {
        authForm.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });
      expect(onToast).toHaveBeenCalledWith(
        "Enter a valid base64url Ed25519 public key.",
        "err",
      );

      act(() => {
        setInputValue(authInput, HUB_KEY_1);
      });
      await act(async () => {
        authForm.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });
      expect(onToast).toHaveBeenCalledWith(
        "That Hub key is already authorized.",
        "err",
      );

      act(() => {
        setInputValue(authInput, HUB_KEY_3);
      });
      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          { error: { code: "INVALID_AUTHORITY_EPOCH", message: "stale" } },
          409,
        ),
      );
      await act(async () => {
        authForm.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });
      expect(onToast).toHaveBeenCalledWith(
        "Authority list changed concurrently (revision mismatch). Refreshing…",
        "err",
      );

      fetchMock.mockRejectedValueOnce(new Error("auth-net-err"));
      await act(async () => {
        authForm.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });
      expect(onToast).toHaveBeenCalledWith("auth-net-err", "err");

      fetchMock.mockResolvedValueOnce(
        jsonResponse({ seq: 11, headCid: "bafy11", authorityEpoch: 3 }),
      );
      await act(async () => {
        authForm.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });
      expect(onToast).toHaveBeenCalledWith("Authorized new Hub key.", "ok");

      // Atomic Replace Key dialog: invalid, epoch conflict, generic err, success, cancel
      act(() => {
        findButton("Atomic Replace Key").click();
      });
      const repInput = document.getElementById(
        "replace-hub-key-input",
      ) as HTMLInputElement;
      const repForm = repInput.closest("form")!;

      act(() => {
        setInputValue(repInput, "bad");
      });
      await act(async () => {
        repForm.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });
      expect(onToast).toHaveBeenCalledWith(
        "Enter a valid replacement Ed25519 public key.",
        "err",
      );

      act(() => {
        setInputValue(repInput, HUB_KEY_3);
      });
      fetchMock.mockRejectedValueOnce(new Error("replace-err"));
      await act(async () => {
        repForm.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });
      expect(onToast).toHaveBeenCalledWith("replace-err", "err");

      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          { error: { code: "INVALID_AUTHORITY_EPOCH", message: "stale" } },
          409,
        ),
      );
      await act(async () => {
        repForm.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });
      expect(onToast).toHaveBeenCalledWith(
        "Authority list changed concurrently (revision mismatch). Refreshing…",
        "err",
      );

      // Open via row Replace button and succeed
      act(() => {
        findButton("Replace").click();
      });
      const repInput2 = document.getElementById(
        "replace-hub-key-input",
      ) as HTMLInputElement;
      act(() => {
        setInputValue(repInput2, HUB_KEY_3);
      });
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ seq: 12, headCid: "bafy12", authorityEpoch: 3 }),
      );
      await act(async () => {
        repInput2
          .closest("form")!
          .dispatchEvent(
            new Event("submit", { bubbles: true, cancelable: true }),
          );
        await Promise.resolve();
      });
      expect(onToast).toHaveBeenCalledWith(
        "Replaced Hub key atomically.",
        "ok",
      );

      // Open Replace, pick second key in dropdown, and close via X
      act(() => {
        findButton("Replace").click();
      });
      await selectRadixOption(
        "Hub key to replace",
        `${HUB_KEY_2.slice(0, 14)}…${HUB_KEY_2.slice(-8)}`,
      );
      act(() => {
        findButton("Close dialog").click();
      });

      // Revoke Active Hub key & Revoke Standby key
      const revokeBtns = Array.from(document.querySelectorAll("button")).filter(
        (b) => b.textContent.trim() === "Revoke",
      );
      expect(revokeBtns).toHaveLength(2);

      // Active key revoke (first row) -> requires typed match
      act(() => {
        revokeBtns[0]!.click();
      });
      const activeReq = onConfirm.mock.calls[0]![0];
      expect(activeReq.title).toBe("Revoke ACTIVE Hub Key");
      expect(activeReq.requireTypedMatch).toBe(HUB_KEY_1.slice(-8));

      // Confirm active revoke -> epoch conflict handled cleanly
      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          { error: { code: "INVALID_AUTHORITY_EPOCH", message: "stale" } },
          409,
        ),
      );
      await activeReq.onConfirm();
      expect(onToast).toHaveBeenLastCalledWith(
        "Authority list changed concurrently (revision mismatch). Refreshing…",
        "err",
      );

      // Standby key revoke (second row) -> success and non-conflict rethrow
      act(() => {
        revokeBtns[1]!.click();
      });
      const standbyReq = onConfirm.mock.calls[1]![0];
      expect(standbyReq.title).toBe("Revoke Authorized Hub Key");
      expect(standbyReq.requireTypedMatch).toBeUndefined();

      fetchMock.mockResolvedValueOnce(
        jsonResponse({ seq: 13, headCid: "bafy13", authorityEpoch: 3 }),
      );
      await standbyReq.onConfirm();
      expect(onToast).toHaveBeenLastCalledWith("Revoked Hub key.", "ok");

      fetchMock.mockRejectedValueOnce(new Error("revoke-fatal"));
      await expect(standbyReq.onConfirm()).rejects.toThrow("revoke-fatal");

      // Single-key self-lockout guard + read-only + null authority + unverified states
      await renderNode(
        createElement(
          TooltipProvider,
          null,
          createElement(AuthorityView, {
            snapshot: makeSnapshot({
              authority: {
                authorityCid: "bafyauth1",
                authorityEpoch: 1,
                updatedAt: "2026-12-06T11:00:00.000Z",
                authorizedHubKeys: [HUB_KEY_1],
                keys: [{ publicKey: HUB_KEY_1, active: true }],
              },
            }),
            csrfToken: "tok",
            onCopied,
            onToast,
            onRefresh,
            onConfirm,
            onOverlayOpenChange,
          }),
        ),
      );
      expect(document.body.textContent).toContain("Self-lockout guard active");

      await renderNode(
        createElement(
          TooltipProvider,
          null,
          createElement(AuthorityView, {
            snapshot: makeSnapshot({
              session: {
                localPublicKey: OWNER_KEY,
                isOwner: true,
                readOnlyFlag: true,
                writable: false,
                readOnlyReason: "read-only-flag",
              },
              trust: {
                verified: false,
                authoritySignatureValid: false,
                hubKeyAuthorized: false,
                headSignatureValid: false,
                signedAtFresh: false,
                verifiedAt: "2026-12-06T12:00:00.000Z",
              },
            }),
            csrfToken: "tok",
            onCopied,
            onToast,
            onRefresh,
            onConfirm,
            onOverlayOpenChange,
          }),
        ),
      );
      expect(document.body.textContent).toContain("Authority unverified");

      await renderNode(
        createElement(
          TooltipProvider,
          null,
          createElement(AuthorityView, {
            snapshot: makeSnapshot({ omitAuthority: true }),
            csrfToken: "tok",
            onCopied,
            onToast,
            onRefresh,
            onConfirm,
            onOverlayOpenChange,
          }),
        ),
      );
      expect(document.body.textContent).toContain(
        "Hub Authority data is currently unavailable.",
      );
    });

    it("exercises App shell: theme toggle, polling pause/resume, deferred updates, keyboard shortcuts, and error/read-only banners", async () => {
      vi.useFakeTimers();
      const snap1 = makeSnapshot();
      const snap2 = makeSnapshot({
        fetchedAt: "2026-12-06T12:00:05.000Z",
        info: { ...snap1.info!, seq: 8 },
      });

      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse(snap1))
        .mockResolvedValueOnce(jsonResponse(snap2))
        .mockRejectedValueOnce(new Error("poll failed"))
        .mockResolvedValue(jsonResponse(snap2));
      vi.stubGlobal("fetch", fetchMock);

      window.localStorage.setItem("ipab-hub-ui-theme", "dark");

      await renderNode(createElement(App));
      await flushMicrotasks();

      // Initial dark theme applied
      expect(document.documentElement.classList.contains("dark")).toBe(true);
      expect(document.body.textContent).toContain("Alpha Team");

      // Toggle theme dark -> light -> dark
      act(() => {
        findButton("Switch to light mode").click();
      });
      expect(document.documentElement.classList.contains("dark")).toBe(false);
      act(() => {
        findButton("Switch to dark mode").click();
      });
      expect(document.documentElement.classList.contains("dark")).toBe(true);

      // Keyboard shortcuts: 2 (requests), / (focus search), Escape (clear filter), 3 (members), 4 (authority), 1 (overview), ? (shortcuts)
      act(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "2" }));
      });
      expect(document.body.textContent).toContain("Join Requests");

      act(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "/" }));
      });
      const searchEl = document.getElementById(
        "view-search",
      ) as HTMLInputElement;
      expect(document.activeElement).toBe(searchEl);

      // While focused in search input, 5s polling defers snap2 into pendingSnapshot
      await act(async () => {
        vi.advanceTimersByTime(5000);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(document.body.textContent).toContain("Apply update");

      // Type in search input, verify shortcuts ignored while typing, then Escape clears filter
      act(() => {
        setInputValue(searchEl, "Alice");
        searchEl.dispatchEvent(
          new KeyboardEvent("keydown", { key: "3", bubbles: true }),
        );
      });
      expect(document.body.textContent).toContain("Join Requests");

      act(() => {
        findButton("Apply update").click();
      });
      expect(document.body.textContent).not.toContain("Apply update");

      act(() => {
        searchEl.blur();
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      });

      // Navigate via keyboard shortcuts & sidebar buttons
      act(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "3" }));
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "4" }));
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "1" }));
        document.dispatchEvent(
          new KeyboardEvent("keydown", { key: "2", ctrlKey: true }),
        );
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "p" }));
      });
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "r" }));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      // Refresh failure when snapshot already loaded shows error toast
      expect(document.body.textContent).toContain(
        "Refresh failed: poll failed",
      );

      // Open and close Shortcuts dialog via ? shortcut and button
      act(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "?" }));
      });
      expect(document.body.textContent).toContain("Keyboard Shortcuts");
      act(() => {
        // Shortcuts ignored while overlay open
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "4" }));
        findButton("Done").click();
        vi.advanceTimersByTime(10);
      });

      // Toggle polling button & refresh button & shortcuts button
      act(() => {
        findButton("Resume auto-polling").click();
      });
      act(() => {
        findButton("Pause auto-polling").click();
      });
      await act(async () => {
        findButton("Refresh snapshot").click();
        await Promise.resolve();
      });
      act(() => {
        findButton("Keyboard shortcuts").click();
      });
      act(() => {
        findButton("Done").click();
      });

      // Click sidebar nav items directly & trigger copy + ConfirmDialog + toast dismiss/auto-dismiss
      const writeText = vi
        .fn<(text: string) => Promise<void>>()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("no-clip"));
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });

      await act(async () => {
        findButton("Copy Owner public key").click();
        await Promise.resolve();
      });
      expect(document.body.textContent).toContain(
        "Copied Owner public key to clipboard.",
      );
      await act(async () => {
        findButton("Copy Local public key").click();
        await Promise.resolve();
      });
      expect(document.body.textContent).toContain(
        "Clipboard unavailable; select and copy manually.",
      );

      // Dismiss one toast manually and let remaining toasts auto-dismiss
      act(() => {
        findButton("Dismiss notification").click();
      });
      act(() => {
        vi.advanceTimersByTime(5000);
      });

      act(() => {
        findButton(/Members/).click();
      });
      // Trigger ConfirmDialog inside App and exercise both error callback and close callback
      act(() => {
        findButton("Remove").click();
      });
      fetchMock.mockRejectedValueOnce(new Error("remove-boom"));
      await act(async () => {
        findButton("Confirm Remove").click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(document.body.textContent).toContain("remove-boom");
      act(() => {
        findButton("Cancel").click();
        vi.advanceTimersByTime(10);
      });

      // Trigger in-flight queued force refresh & focusout deferred flush
      let resolveDeferredFetch: ((res: Response) => void) | undefined;
      fetchMock.mockImplementationOnce(
        () =>
          new Promise<Response>((resolveFn) => {
            resolveDeferredFetch = resolveFn;
          }),
      );
      fetchMock.mockResolvedValueOnce(jsonResponse(snap2));
      act(() => {
        findButton("Refresh snapshot").click();
        // Second force refresh while first is in-flight queues a follow-up fetch
        findButton("Refresh snapshot").click();
      });
      await act(async () => {
        resolveDeferredFetch?.(jsonResponse(snap1));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      act(() => {
        findButton(/Join Requests/).click();
      });
      act(() => {
        findButton(/Hub Authority/).click();
      });
      act(() => {
        findButton("Overview").click();
      });
    });

    it("handles localStorage errors, dark matchMedia, and all nav badge states in App", async () => {
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new Error("storage blocked");
      });
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("storage blocked");
      });
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: vi.fn().mockReturnValue({ matches: true }),
      });

      const highWarnSnap = makeSnapshot({
        mode: "remote-proxy",
        requests: {
          available: true,
          pendingCount: 240,
          maxPendingRequests: 256,
          items: [],
        },
        trust: {
          verified: false,
          authoritySignatureValid: false,
          hubKeyAuthorized: false,
          headSignatureValid: false,
          signedAtFresh: false,
          verifiedAt: "2026-12-06T12:00:00.000Z",
        },
      });
      const unavailableSnap = makeSnapshot({
        requests: {
          available: false,
          pendingCount: 0,
          maxPendingRequests: 0,
          items: [],
        },
        members: {
          available: false,
          totalCount: 0,
          rwCount: 0,
          roCount: 0,
          items: [],
        },
        omitAuthority: true,
        omitInfo: true,
      });
      const warnSnap = makeSnapshot({
        requests: {
          available: true,
          pendingCount: 200,
          maxPendingRequests: 256,
          items: [],
        },
      });
      const zeroSnap = makeSnapshot({
        requests: {
          available: true,
          pendingCount: 0,
          maxPendingRequests: 256,
          items: [],
        },
      });

      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse(highWarnSnap))
        .mockResolvedValueOnce(jsonResponse(unavailableSnap))
        .mockResolvedValueOnce(jsonResponse(warnSnap))
        .mockResolvedValueOnce(jsonResponse(zeroSnap));
      vi.stubGlobal("fetch", fetchMock);

      await renderNode(createElement(App));
      await flushMicrotasks();
      expect(document.documentElement.classList.contains("dark")).toBe(true);

      for (let i = 0; i < 3; i += 1) {
        await act(async () => {
          findButton("Refresh snapshot").click();
          await Promise.resolve();
          await Promise.resolve();
        });
      }
      expect(document.body.textContent).toContain("Alpha Team");
    });

    it("renders BFF error, upstream error, trust failure, and read-only banners in App", async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockRejectedValueOnce(new Error("ECONNREFUSED"))
        .mockResolvedValueOnce(
          jsonResponse(
            makeSnapshot({
              upstreamError: {
                status: 502,
                code: "HUB_UNREACHABLE",
                message: "Bad gateway",
              },
              session: {
                localPublicKey: OWNER_KEY,
                isOwner: true,
                readOnlyFlag: true,
                writable: false,
                readOnlyReason: "read-only-flag",
                readOnlyMessage: "Started with --read-only.",
              },
            }),
          ),
        )
        .mockResolvedValueOnce(
          jsonResponse(
            makeSnapshot({
              trust: {
                verified: false,
                authoritySignatureValid: true,
                hubKeyAuthorized: true,
                headSignatureValid: false,
                signedAtFresh: true,
                verifiedAt: "2026-12-06T12:00:00.000Z",
                reason: "Signature invalid",
              },
              session: {
                localPublicKey: MEMBER_KEY_1,
                isOwner: false,
                readOnlyFlag: false,
                writable: false,
                readOnlyReason: "not-owner",
              },
            }),
          ),
        );
      vi.stubGlobal("fetch", fetchMock);

      await renderNode(createElement(App));
      await flushMicrotasks();

      // BFF unreachable banner with Retry now
      expect(document.body.textContent).toContain(
        "Unable to reach local BFF: ECONNREFUSED",
      );
      await act(async () => {
        findButton("Retry now").click();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Upstream error banner + read-only flag banner
      expect(document.body.textContent).toContain(
        "Hub error (502 HUB_UNREACHABLE): Bad gateway",
      );
      expect(document.body.textContent).toContain("Started with --read-only.");

      // Retry -> Trust failed banner + not-owner read-only banner
      await act(async () => {
        findButton("Retry now").click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(document.body.textContent).toContain(
        "CRITICAL: Hub trust chain verification failed",
      );
      expect(document.body.textContent).toContain("Signature invalid");
      expect(document.body.textContent).toContain(
        "Read-only mode active; write actions are disabled.",
      );
    });

    it("mounts main.tsx into #root when present", async () => {
      vi.useFakeTimers();
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(jsonResponse(makeSnapshot()));
      vi.stubGlobal("fetch", fetchMock);
      const rootDiv = document.createElement("div");
      rootDiv.id = "root";
      document.body.appendChild(rootDiv);
      await act(async () => {
        await import("../../src/hub-ui-app/main.js");
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(rootDiv.textContent).toContain("IPAB Hub Owner");
      act(() => {
        findButton("Pause auto-polling").click();
      });
    });
  },
);
