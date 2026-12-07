// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  buildTopologyRegion,
  CaseViewer,
  viewer,
} from "../src/shared/viewer.js";
import { formatFocusContext } from "../src/shared/model.js";
import type { TestCase } from "@ipab/testlab/case";

const value = (): TestCase => ({
  version: 1,
  title: "Network and native shell",
  topology: {
    clients: ["a", "b", "unused"],
    networks: { lan: { clients: ["a", "b"] }, overlay: { clients: ["b"] } },
  },
  assertions: "assertions.mjs",
  steps: [
    {
      id: "seed",
      copy: {
        from: "bundle:///fixtures/app",
        to: "client://a/home/lab/app",
      },
      expected: "Seed fixture from bundle.",
      assert: ["succeeds"],
    },
    {
      id: "first",
      client: "a",
      run: "token=one",
      expected: "Remember token.",
      assert: ["same"],
    },
    {
      id: "copy",
      copy: {
        from: "client://a/home/lab/a",
        to: "client://b/home/lab/b",
      },
      expected: "Explicit handoff.",
      assert: ["succeeds"],
    },
    {
      id: "last",
      client: "b",
      run: "cat /home/lab/b",
      timeout: 5000,
      expected: "Read transferred data.",
      assert: ["same"],
    },
  ],
});
let root: Root | undefined;
afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("case review interface", { tags: ["unit"] }, () => {
  test("SSR shows overlap, ordered commands and intent, while escaping code", () => {
    const html = renderToString(
      createElement(viewer, {
        data: {
          testcase: value(),
          assertionSource: "<script>throw new Error('never execute')</script>",
        },
      }),
    );
    expect(html).toContain("Network and native shell");
    expect(html).toContain("overlay");
    expect(html).toContain("Remember token.");
    expect(html).toContain("token=one");
    expect(html).toContain("succeeds");
    const host = document.createElement("div");
    host.innerHTML = html;
    expect(host.querySelectorAll(".timeout")[1]?.textContent).toBe("超时 5 秒");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>throw");
    expect(html).toContain("尚未验证其导出或运行结果");
    expect(html).not.toContain("运行用例");
  });

  test("filters run/copy steps by client, keeps original numbering and opens named source", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const render = (testcase: TestCase) => {
      act(() => {
        root!.render(
          <CaseViewer
            testcase={testcase}
            assertionSource="export function same() {}"
          />,
        );
      });
    };
    render(value());
    const select = host.querySelector("select")!;
    const choose = (client: string) => {
      act(() => {
        select.value = client;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
    };
    choose("b");
    expect(host.querySelectorAll("article")).toHaveLength(2);
    expect(host.querySelectorAll("li")[0]?.value).toBe(3);
    expect(host.querySelector("article")?.textContent).toContain("a → b");
    expect(host.querySelector("article")?.textContent).toContain(
      "client://a/home/lab/a\n→ client://b/home/lab/b",
    );
    const link = host.querySelector<HTMLAnchorElement>(".assertions a")!;
    act(() => {
      link.click();
    });
    expect(host.querySelector("details")?.open).toBe(true);
    expect(host.querySelector("summary")?.textContent).toContain("succeeds");
    act(() => {
      host.querySelector("details")!.open = false;
      host.querySelector("details")!.dispatchEvent(new Event("toggle"));
    });
    expect(host.querySelector("details")?.open).toBe(false);
    choose("unused");
    expect(host.querySelector('[role="status"]')?.textContent).toContain(
      "没有执行步骤",
    );
    choose("a");
    expect(host.querySelectorAll("article")).toHaveLength(3);
    expect(host.querySelector("article")?.textContent).toContain("bundle → a");
    expect(host.querySelector("article")?.textContent).toContain(
      "bundle:///fixtures/app\n→ client://a/home/lab/app",
    );
    const next = value();
    next.topology.clients = ["b", "unused"];
    next.topology.networks = {};
    next.steps = [next.steps[3]!];
    render(next);
    expect(host.querySelector("select")!.value).toBe("");
    expect(host.textContent).toContain("未声明数据网络");
    expect(host.textContent).toContain("Clients：b, unused");
    expect(buildTopologyRegion(next).excerpt).toContain("未声明数据网络");
    expect(
      formatFocusContext({
        appName: "ipab-testcase-viewer",
        bundleCid: "cid",
        revision: 0,
        region: null,
      }),
    ).toContain("未选中特定区块");
  });
});
