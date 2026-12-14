// @vitest-environment jsdom
import { act } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  isCaseViewData,
  mountCaseView,
  mountMcpCaseView,
} from "../src/web/mcp-view.js";
import { testcase } from "./prepare.test.js";

interface PostedMessage {
  readonly jsonrpc?: string;
  readonly id?: number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

const SAMPLE_CID =
  "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const SAMPLE_SOURCE = "export function same() { return true; }";

let disposeView: (() => void) | undefined;

afterEach(() => {
  act(() => {
    disposeView?.();
  });
  disposeView = undefined;
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setupHostMock(
  options: {
    readonly statePayload?: Record<string, unknown>;
  } = {},
) {
  const posted: PostedMessage[] = [];
  const listeners = new Set<(event: MessageEvent) => void>();
  const parentTarget = {
    postMessage: vi.fn((message: unknown) => {
      const rpc = message as PostedMessage;
      posted.push(rpc);
      if (rpc.method === "ui/initialize" && rpc.id !== undefined) {
        queueMicrotask(() => {
          dispatchFromHost({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2026-01-26",
              hostInfo: { name: "test-host", version: "1.0.0" },
              hostContext: { theme: "light" },
            },
          });
        });
      } else if (rpc.method === "tools/call" && rpc.id !== undefined) {
        queueMicrotask(() => {
          dispatchFromHost({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [],
              structuredContent: options.statePayload ?? {
                model: {
                  testcase: testcase(),
                  assertionSource: SAMPLE_SOURCE,
                },
                meta: {
                  status: "open",
                  bundle: {
                    cid: SAMPLE_CID,
                    typeCid: "bafytestcase",
                  },
                },
              },
            },
          });
        });
      } else if (
        rpc.method === "ui/update-model-context" &&
        rpc.id !== undefined
      ) {
        queueMicrotask(() => {
          dispatchFromHost({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {},
          });
        });
      }
    }),
  };

  function dispatchFromHost(data: unknown) {
    const event = { data, source: parentTarget } as unknown as MessageEvent;
    for (const listener of [...listeners]) {
      listener(event);
    }
  }

  const fakeWindow = {
    parent: parentTarget,
    addEventListener(
      _type: "message",
      listener: (event: MessageEvent) => void,
    ) {
      listeners.add(listener);
    },
    removeEventListener(
      _type: "message",
      listener: (event: MessageEvent) => void,
    ) {
      listeners.delete(listener);
    },
  };

  return { posted, fakeWindow, dispatchFromHost };
}

describe(
  "TC-24: testcase-viewer MCP Apps view read-only mode & focus context",
  {
    tags: ["unit"],
  },
  () => {
    test("boots via bootViewerView, shows read-only badge, and emits debounced focus contexts", async () => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      vi.useFakeTimers();

      const container = document.createElement("div");
      document.body.append(container);

      const { posted, fakeWindow, dispatchFromHost } = setupHostMock();

      await act(async () => {
        const handle = await mountMcpCaseView(container, {
          window: fakeWindow,
          document,
        });
        disposeView = () => {
          handle.dispose();
        };
        await Promise.resolve();
      });

      // Handshake + direct session_state call (zero toolMap)
      expect(posted.some((msg) => msg.method === "ui/initialize")).toBe(true);
      expect(
        posted.some((msg) => msg.method === "ui/notifications/initialized"),
      ).toBe(true);
      const toolCalls = posted.filter((msg) => msg.method === "tools/call");
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0]!.params?.["name"]).toBe("session_state");

      // Read-only UI check: shared CaseViewer rendered, explicit read-only banner, no write controls
      expect(container.textContent).toContain("只读查看模式");
      expect(container.textContent).toContain("Native shell case");
      expect(container.textContent).toContain("网络接线表");
      expect(container.querySelector("form")).toBeNull();
      expect(container.querySelector("textarea")).toBeNull();
      expect(container.textContent).not.toContain("Apply");
      expect(container.textContent).not.toContain("Finish");

      const contextRequests = () =>
        posted.filter((msg) => msg.method === "ui/update-model-context");
      const lastContextText = () => {
        const last = contextRequests().at(-1)!;
        const content = last.params?.["content"] as Array<{
          type: string;
          text: string;
        }>;
        return content[0]!.text;
      };

      // 1. Click a topology client node
      const topologyNode = container.querySelector<HTMLElement>(
        '[data-region-id="topology-client-a"]',
      )!;
      act(() => {
        topologyNode.click();
      });
      expect(topologyNode.classList.contains("is-selected")).toBe(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(contextRequests()).toHaveLength(1);
      expect(contextRequests()[0]!.id).toEqual(expect.any(Number));
      expect(lastContextText()).toContain("[IPAB Focus Context]");
      expect(lastContextText()).toContain(`bundleCid: ${SAMPLE_CID}`);
      expect(lastContextText()).toContain("readOnly: true");
      expect(lastContextText()).toContain("selectionKind: topology");
      expect(lastContextText()).toContain("selectionId: topology-client-a");
      expect(lastContextText()).toContain("selectionLabel: 拓扑节点 a");
      expect(lastContextText()).toContain("excerpt:");

      // 2. Click an execution step (run step and copy step)
      const stepRegion = container.querySelector<HTMLElement>(
        'article[data-region-id="step-0"]',
      )!;
      act(() => {
        stepRegion.click();
      });
      expect(stepRegion.closest("li")?.classList.contains("is-selected")).toBe(
        true,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(contextRequests()).toHaveLength(2);
      expect(lastContextText()).toContain("selectionKind: step");
      expect(lastContextText()).toContain("selectionId: step-0");
      expect(lastContextText()).toContain("selectionLabel: 步骤 1: remember");
      expect(lastContextText()).toContain("Keep the native variable.");

      // Click copy step + assertion link + topology section + unused client + client filter
      const copyStep = container.querySelector<HTMLElement>(
        'article[data-region-id="step-1"]',
      )!;
      act(() => {
        copyStep.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(lastContextText()).toContain("selectionId: step-1");
      expect(lastContextText()).toContain("copy client://a/home/lab/a");

      const assertionLink =
        container.querySelector<HTMLAnchorElement>(".assertions a")!;
      act(() => {
        assertionLink.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(lastContextText()).toContain("selectionKind: assertion");
      expect(lastContextText()).toContain("selectionId: assertion-same");

      const topologySection = container.querySelector<HTMLElement>(
        'section[data-region-id="topology"]',
      )!;
      act(() => {
        topologySection.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(lastContextText()).toContain("selectionId: topology");

      // Clicking the same region toggles it off
      act(() => {
        topologySection.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(lastContextText()).toContain("selectionId: none");

      const unusedNode = container.querySelector<HTMLElement>(
        '[data-region-id="topology-client-unused"]',
      )!;
      act(() => {
        unusedNode.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(lastContextText()).toContain("未接入任何数据网络");

      const filterSelect =
        container.querySelector<HTMLSelectElement>("select")!;
      act(() => {
        filterSelect.value = "a";
        filterSelect.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(lastContextText()).toContain("selectionKind: client-filter");
      act(() => {
        filterSelect.value = "";
        filterSelect.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(lastContextText()).toContain("selectionId: none");

      // 3. Click assertion source section
      const assertionRegion = container.querySelector<HTMLElement>(
        'section[data-region-id="assertion-source"]',
      )!;
      act(() => {
        assertionRegion.click();
      });
      expect(assertionRegion.classList.contains("is-selected")).toBe(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(lastContextText()).toContain("selectionKind: assertion");
      expect(lastContextText()).toContain("assertions.mjs");
      expect(lastContextText()).toContain("export function same()");

      // 4. Clear selection via button
      const clearButton =
        container.querySelector<HTMLButtonElement>("button.focus-clear")!;
      act(() => {
        clearButton.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(lastContextText()).toContain("[IPAB Focus Context]");
      expect(lastContextText()).toContain("readOnly: true");
      expect(lastContextText()).toContain("selectionId: none");
      expect(lastContextText()).toContain("selectionKind: overview");

      // Host theme change + teardown
      act(() => {
        dispatchFromHost({
          jsonrpc: "2.0",
          method: "ui/notifications/host-context-changed",
          params: { theme: "dark" },
        });
      });
      expect(
        container.querySelector(".mcp-case-shell")?.getAttribute("data-theme"),
      ).toBe("dark");

      act(() => {
        dispatchFromHost({
          jsonrpc: "2.0",
          id: 99,
          method: "ui/resource-teardown",
          params: {},
        });
      });
      // After teardown, clicking a region does not send postMessage
      const countBefore = posted.length;
      act(() => {
        topologySection.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(posted.length).toBe(countBefore);

      // Only the initial read-only session_state tool call was ever made (zero writes)
      expect(posted.filter((msg) => msg.method === "tools/call")).toHaveLength(
        1,
      );
    });

    test("handles invalid models, boot errors, and direct ViewerViewMount updates", async () => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

      const container = document.createElement("div");
      document.body.append(container);

      // Invalid model inside valid { model, meta } envelope
      const invalidModelHost = setupHostMock({
        statePayload: {
          model: { broken: true },
          meta: { status: "open", bundle: { cid: SAMPLE_CID, typeCid: "" } },
        },
      });
      await act(async () => {
        const handle = await mountMcpCaseView(container, {
          window: invalidModelHost.fakeWindow,
          document,
          targetOrigin: "*",
          requestTimeoutMs: 5_000,
          debounceMs: 120,
          fallbackPollIntervalMs: 3_000,
        });
        disposeView = () => {
          handle.dispose();
        };
        await Promise.resolve();
      });
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        "无法解析测试用例快照",
      );
      act(() => {
        disposeView?.();
        disposeView = undefined;
      });

      // Boot failure (Error and non-Error)
      await expect(
        mountMcpCaseView(container, {
          boot: () => Promise.reject(new Error("Handshake rejected")),
        }),
      ).rejects.toThrow("Handshake rejected");
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        "Handshake rejected",
      );

      await expect(
        mountMcpCaseView(container, {
          boot: () =>
            new Promise((_resolve, reject) => {
              // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
              reject("non-error");
            }),
        }),
      ).rejects.toBe("non-error");
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        "MCP App 视图初始化失败",
      );

      // Direct mountCaseView subscription update
      const stateListeners = new Set<
        (next: {
          readonly model: {
            testcase: ReturnType<typeof testcase>;
            assertionSource: string;
          };
          readonly meta: {
            readonly status: "open";
            readonly bundle: { readonly cid: string; readonly typeCid: string };
          };
        }) => void
      >();
      await act(async () => {
        disposeView =
          mountCaseView(container, {
            current: {
              model: { testcase: testcase(), assertionSource: SAMPLE_SOURCE },
              meta: {
                status: "open",
                bundle: { cid: SAMPLE_CID, typeCid: "" },
              },
            },
            hostContext: { theme: "dark" },
            subscribe(listener) {
              stateListeners.add(listener);
              return () => {
                stateListeners.delete(listener);
              };
            },
            subscribeHostContext: () => () => {},
            scheduleModelContext: vi.fn().mockResolvedValue(undefined),
            query: vi.fn(),
            close: vi.fn().mockResolvedValue(undefined),
          }) || undefined;
        await Promise.resolve();
      });
      expect(
        container.querySelector(".mcp-case-shell")?.getAttribute("data-theme"),
      ).toBe("dark");
      act(() => {
        for (const listener of stateListeners) {
          listener({
            model: {
              testcase: { ...testcase(), title: "Updated case title" },
              assertionSource: SAMPLE_SOURCE,
            },
            meta: {
              status: "open",
              bundle: { cid: SAMPLE_CID, typeCid: "" },
            },
          });
        }
      });
      expect(container.textContent).toContain("Updated case title");

      // isCaseViewData edge cases
      expect(isCaseViewData(null)).toBe(false);
      expect(isCaseViewData({ unrelated: true })).toBe(false);
      expect(
        isCaseViewData({
          testcase: testcase(),
          assertionSource: SAMPLE_SOURCE,
        }),
      ).toBe(true);
    });
  },
);
