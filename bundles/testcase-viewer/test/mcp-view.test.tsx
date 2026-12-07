// @vitest-environment jsdom
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, test, vi } from "vitest";
import { MCP_APP_CONFIG_ELEMENT_ID } from "@ipab/open-sdk/mcp-apps/view";
import { extractCaseSnapshot, mountMcpCaseView } from "../src/web/mcp-view.js";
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

let root: Root | undefined;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setupHostMock(
  options: {
    readonly pushInitialToolResult?: boolean;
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
          if (options.pushInitialToolResult) {
            dispatchFromHost({
              jsonrpc: "2.0",
              method: "ui/notifications/tool-result",
              params: {
                structuredContent: {
                  bundleCid: SAMPLE_CID,
                  revision: 0,
                  readOnly: true,
                  testcase: testcase(),
                  assertionSource: SAMPLE_SOURCE,
                },
              },
            });
          }
        });
      } else if (rpc.method === "tools/call" && rpc.id !== undefined) {
        queueMicrotask(() => {
          dispatchFromHost({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              structuredContent: options.statePayload ?? {
                model: {
                  testcase: testcase(),
                  assertionSource: SAMPLE_SOURCE,
                },
                revision: 0,
                readOnly: true,
                status: "open",
                bundle: { cid: SAMPLE_CID },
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

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe(
  "TC-24: testcase-viewer MCP Apps view read-only mode & focus context",
  {
    tags: ["unit"],
  },
  () => {
    test("loads via mapped session_state, shows read-only badge, and emits debounced focus contexts", async () => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      vi.useFakeTimers();

      const configScript = document.createElement("script");
      configScript.id = MCP_APP_CONFIG_ELEMENT_ID;
      configScript.type = "application/json";
      configScript.textContent = JSON.stringify({
        toolMap: { session_state: "s2__session_state" },
      });
      document.body.append(configScript);

      const container = document.createElement("div");
      document.body.append(container);

      const { posted, fakeWindow, dispatchFromHost } = setupHostMock();

      act(() => {
        root = mountMcpCaseView(container, {
          window: fakeWindow,
          document,
        });
      });

      await flushMicrotasks();

      // Handshake + mapped session_state call
      expect(posted.some((msg) => msg.method === "ui/initialize")).toBe(true);
      expect(
        posted.some((msg) => msg.method === "ui/notifications/initialized"),
      ).toBe(true);
      const toolCalls = posted.filter((msg) => msg.method === "tools/call");
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0]!.params?.["name"]).toBe("s2__session_state");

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

    test("accepts initial ui/notifications/tool-result and handles errors and edge cases", async () => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      vi.useFakeTimers();

      const container = document.createElement("div");
      document.body.append(container);
      const { posted, fakeWindow } = setupHostMock({
        pushInitialToolResult: true,
      });

      act(() => {
        root = mountMcpCaseView(container, {
          window: fakeWindow,
          document,
        });
      });
      await flushMicrotasks();

      expect(container.textContent).toContain("Native shell case");
      expect(posted.filter((msg) => msg.method === "tools/call")).toHaveLength(
        0,
      );

      // Invalid state payload from session_state
      act(() => {
        root?.unmount();
      });
      const invalidHost = setupHostMock({ statePayload: { broken: true } });
      act(() => {
        root = mountMcpCaseView(container, {
          window: invalidHost.fakeWindow,
          document,
        });
      });
      await flushMicrotasks();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        "无法解析测试用例快照",
      );

      // Connection failures (Error and non-Error)
      act(() => {
        root?.unmount();
      });
      act(() => {
        root = mountMcpCaseView(container, {
          connect: () => Promise.reject(new Error("Handshake rejected")),
        });
      });
      await flushMicrotasks();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        "Handshake rejected",
      );

      act(() => {
        root?.unmount();
      });
      act(() => {
        root = mountMcpCaseView(container, {
          connect: () => {
            const fail: (reason: unknown) => Promise<never> = (reason) =>
              new Promise((_resolve, reject) => {
                // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
                reject(reason);
              });
            return fail("non-error");
          },
        });
      });
      await flushMicrotasks();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        "MCP App 视图初始化失败",
      );

      // Unmount before connect resolves closes the late client
      const closeSpy = vi.fn();
      let resolveLate!: (client: never) => void;
      const latePromise = new Promise<never>((resolve) => {
        resolveLate = resolve;
      });
      act(() => {
        root?.unmount();
      });
      act(() => {
        root = mountMcpCaseView(container, {
          connect: () => latePromise,
        });
      });
      act(() => {
        root?.unmount();
      });
      root = undefined;
      resolveLate({ close: closeSpy } as never);
      await flushMicrotasks();
      expect(closeSpy).toHaveBeenCalledTimes(1);

      // extractCaseSnapshot edge cases
      expect(extractCaseSnapshot(null)).toBeNull();
      expect(extractCaseSnapshot({ unrelated: true })).toBeNull();
      expect(
        extractCaseSnapshot({
          model: { testcase: testcase(), assertionSource: SAMPLE_SOURCE },
        }),
      ).toMatchObject({ bundleCid: "", revision: 0 });
      expect(
        extractCaseSnapshot({
          testcase: testcase(),
          assertionSource: SAMPLE_SOURCE,
        }),
      ).toMatchObject({ bundleCid: "", revision: 0 });
    });
  },
);
