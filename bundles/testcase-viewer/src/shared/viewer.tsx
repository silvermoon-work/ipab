import { createElement, useState } from "react";
import type { BundleViewer } from "@ipab/bundle-viewer-sdk/browser";
import {
  parseCopyUri,
  type CaseStep,
  type CopyEndpoint,
  type TestCase,
} from "@ipab/testlab/case";
import type { CaseFocusRegion, CaseViewData } from "./model.js";

export interface CaseViewerProps extends CaseViewData {
  readonly readOnlyBanner?: string;
  readonly selectedRegionId?: string | null;
  readonly onSelectRegion?: (region: CaseFocusRegion | null) => void;
}

function copyEndpointLabel(endpoint: CopyEndpoint): string {
  return endpoint.kind === "bundle" ? "bundle" : endpoint.client;
}

function copyStepMatchesClient(
  from: CopyEndpoint,
  to: CopyEndpoint,
  client: string,
): boolean {
  return (
    (from.kind === "client" && from.client === client) ||
    (to.kind === "client" && to.client === client)
  );
}

export function buildTopologyRegion(
  testcase: TestCase,
  client?: string,
): CaseFocusRegion {
  const networks = Object.entries(testcase.topology.networks);
  if (client) {
    const memberOf = networks
      .filter(([, network]) => network.clients.includes(client))
      .map(([name]) => name);
    return {
      id: `topology-client-${client}`,
      kind: "topology",
      label: `拓扑节点 ${client}`,
      excerpt:
        memberOf.length > 0
          ? `client ${client} 接入网络：${memberOf.join(", ")}`
          : `client ${client} 未接入任何数据网络`,
    };
  }
  const summary =
    networks.length > 0
      ? networks
          .map(([name, network]) => `${name}: [${network.clients.join(", ")}]`)
          .join("\n")
      : "未声明数据网络";
  return {
    id: "topology",
    kind: "topology",
    label: "网络接线表",
    excerpt: `clients: ${testcase.topology.clients.join(", ")}\n${summary}`,
  };
}

export function buildStepRegion(
  step: CaseStep,
  index: number,
): CaseFocusRegion {
  const target =
    "run" in step
      ? `client ${step.client}: ${step.run}`
      : `copy ${step.copy.from} -> ${step.copy.to}`;
  return {
    id: `step-${String(index)}`,
    kind: "step",
    label: `步骤 ${String(index + 1)}: ${step.id}`,
    excerpt: `${target}\n预期：${step.expected}\n断言：${step.assert.join(", ")}`,
  };
}

export function buildAssertionRegion(
  testcase: TestCase,
  assertionSource: string,
  assertionName?: string,
): CaseFocusRegion {
  const snippet = assertionSource.slice(0, 600);
  return {
    id: assertionName ? `assertion-${assertionName}` : "assertion-source",
    kind: "assertion",
    label: assertionName
      ? `${testcase.assertions} · ${assertionName}`
      : testcase.assertions,
    excerpt: snippet,
  };
}

export function CaseViewer({
  testcase,
  assertionSource,
  readOnlyBanner,
  selectedRegionId,
  onSelectRegion,
}: CaseViewerProps) {
  const [selectedClient, setClient] = useState("");
  const [assertion, setAssertion] = useState("");
  const [sourceOpen, setSourceOpen] = useState(false);
  const clients = testcase.topology.clients;
  const activeClient = clients.includes(selectedClient) ? selectedClient : "";
  const networks = Object.entries(testcase.topology.networks);
  const steps = testcase.steps
    .map((step, index) => ({ step, index }))
    .filter(({ step }) => {
      if (!activeClient) return true;
      if ("run" in step) return step.client === activeClient;
      return copyStepMatchesClient(
        parseCopyUri(step.copy.from),
        parseCopyUri(step.copy.to),
        activeClient,
      );
    });
  const toggleRegion = (region: CaseFocusRegion) => {
    if (!onSelectRegion) return;
    onSelectRegion(selectedRegionId === region.id ? null : region);
  };
  return (
    <main className="case-view">
      <header className="case-header">
        <span className="readonly">{readOnlyBanner ?? "只读用例"}</span>
        <h1>{testcase.title}</h1>
        <p>查看网络条件，逐步核对命令、预期与断言。</p>
        <p className="safety">
          此页面不会启动 Docker、执行 shell
          或导入断言模块。代码仅作为文本展示，尚未验证其导出或运行结果。
        </p>
      </header>
      <section
        className={`topology${onSelectRegion ? " region-selectable" : ""}${selectedRegionId === "topology" ? " is-selected" : ""}`}
        aria-labelledby="topology-title"
        data-region-id="topology"
        data-region-kind="topology"
        onClick={() => {
          toggleRegion(buildTopologyRegion(testcase));
        }}
      >
        <div className="section-heading">
          <h2 id="topology-title">网络接线表</h2>
          <span>
            {clients.length} 个 client / {networks.length} 个网络
          </span>
        </div>
        <p>
          同一列可接入多个网络；多网卡不代表自动转发。身份和 Pivot 由步骤配置。
        </p>
        {networks.length ? (
          <div className="matrix-scroll">
            <table className="matrix">
              <caption className="sr-only">Client 与网络的成员关系</caption>
              <thead>
                <tr>
                  <th scope="col">网络</th>
                  {clients.map((client) => {
                    const clientRegionId = `topology-client-${client}`;
                    return (
                      <th
                        key={client}
                        scope="col"
                        data-region-id={clientRegionId}
                        data-region-kind="topology"
                        className={
                          selectedRegionId === clientRegionId
                            ? "is-selected"
                            : undefined
                        }
                        onClick={(event) => {
                          if (!onSelectRegion) return;
                          event.stopPropagation();
                          toggleRegion(buildTopologyRegion(testcase, client));
                        }}
                      >
                        {client}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {networks.map(([name, network]) => (
                  <tr key={name}>
                    <th scope="row">{name}</th>
                    {clients.map((client) => (
                      <td key={client}>
                        {network.clients.includes(client) ? (
                          <span className="connected" aria-label="已接入">
                            ●
                          </span>
                        ) : (
                          <span aria-label="未接入">—</span>
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="empty-network">
            未声明数据网络；clients 仍可访问各自隔离的 Variables 服务入口。
          </p>
        )}
        <p className="client-list">Clients：{clients.join(", ")}</p>
      </section>
      <section aria-labelledby="steps-title">
        <div className="section-heading step-heading">
          <h2 id="steps-title">
            执行步骤 <span className="step-count">{testcase.steps.length}</span>
          </h2>
          <label>
            筛选 client{" "}
            <select
              value={activeClient}
              onChange={(event) => {
                const next = event.target.value;
                setClient(next);
                if (onSelectRegion) {
                  onSelectRegion(
                    next
                      ? {
                          id: `client-filter-${next}`,
                          kind: "client-filter",
                          label: `筛选 client: ${next}`,
                          excerpt: `按 client ${next} 筛选执行步骤`,
                        }
                      : null,
                  );
                }
              }}
            >
              <option value="">全部 clients</option>
              {clients.map((client) => (
                <option key={client} value={client}>
                  {client}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="session-note">
          同一 client 复用
          shell：变量、函数与工作目录跨步骤保留。筛选仅改变显示，不改变顺序。
        </p>
        {steps.length === 0 && <p role="status">此 client 没有执行步骤。</p>}
        <ol className="steps">
          {steps.map(({ step, index }) => {
            const regionId = `step-${String(index)}`;
            return (
              <li
                key={step.id}
                value={index + 1}
                className={
                  selectedRegionId === regionId ? "is-selected" : undefined
                }
              >
                <article
                  aria-labelledby={`step-${step.id}`}
                  data-region-id={regionId}
                  data-region-kind="step"
                  className={onSelectRegion ? "region-selectable" : undefined}
                  onClick={() => {
                    toggleRegion(buildStepRegion(step, index));
                  }}
                >
                  <header className="step-header">
                    <h3 id={`step-${step.id}`}>
                      <span className="sequence">{index + 1}</span>
                      {step.id}
                    </h3>
                    <span className="client-tag">
                      {"run" in step
                        ? step.client
                        : `${copyEndpointLabel(parseCopyUri(step.copy.from))} → ${copyEndpointLabel(parseCopyUri(step.copy.to))}`}
                    </span>
                  </header>
                  <div className="step-body">
                    <div className="command">
                      <h4>{"run" in step ? "Shell 命令" : "文件传递"}</h4>
                      <pre>
                        <code>
                          {"run" in step
                            ? step.run
                            : `${step.copy.from}\n→ ${step.copy.to}`}
                        </code>
                      </pre>
                      {"run" in step && (
                        <p className="timeout">
                          超时{" "}
                          {(step.timeout ?? testcase.timeout ?? 30000) / 1000}{" "}
                          秒
                        </p>
                      )}
                    </div>
                    <div className="expectation">
                      <h4>预期意图</h4>
                      <p>{step.expected}</p>
                      <h4>代码判断标准</h4>
                      <div className="assertions">
                        {step.assert.map((name) => (
                          <a
                            key={name}
                            href="#assertion-source"
                            onClick={(event) => {
                              event.stopPropagation();
                              setAssertion(name);
                              setSourceOpen(true);
                              if (onSelectRegion) {
                                onSelectRegion(
                                  buildAssertionRegion(
                                    testcase,
                                    assertionSource,
                                    name,
                                  ),
                                );
                              }
                            }}
                          >
                            {name}
                          </a>
                        ))}
                      </div>
                    </div>
                  </div>
                </article>
              </li>
            );
          })}
        </ol>
      </section>
      <section
        className={`source-section${onSelectRegion ? " region-selectable" : ""}${selectedRegionId === "assertion-source" || selectedRegionId?.startsWith("assertion-") ? " is-selected" : ""}`}
        aria-labelledby="assertion-source"
        data-region-id="assertion-source"
        data-region-kind="assertion"
        onClick={() => {
          toggleRegion(
            buildAssertionRegion(
              testcase,
              assertionSource,
              assertion || undefined,
            ),
          );
        }}
      >
        <h2 id="assertion-source">断言源码</h2>
        <p>自然语言表达意图，函数给出具体标准；阅读代码不等于验证通过。</p>
        <details
          open={sourceOpen}
          onToggle={(event) => {
            setSourceOpen(event.currentTarget.open);
          }}
        >
          <summary>
            {testcase.assertions}
            {assertion ? ` · 对照 ${assertion}` : ""}
          </summary>
          <pre>
            <code>{assertionSource}</code>
          </pre>
        </details>
      </section>
    </main>
  );
}

export const viewer: BundleViewer = ({ data }) =>
  createElement(CaseViewer, data as CaseViewData);
