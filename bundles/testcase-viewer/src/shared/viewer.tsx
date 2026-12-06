import { createElement, useState } from "react";
import type { BundleViewer } from "@ipab/bundle-viewer-sdk/browser";
import { parseCopyUri, type CopyEndpoint } from "@ipab/testlab/case";
import type { CaseViewData } from "./model.js";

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

export function CaseViewer({ testcase, assertionSource }: CaseViewData) {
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
  return (
    <main className="case-view">
      <header className="case-header">
        <span className="readonly">只读用例</span>
        <h1>{testcase.title}</h1>
        <p>查看网络条件，逐步核对命令、预期与断言。</p>
        <p className="safety">
          此页面不会启动 Docker、执行 shell
          或导入断言模块。代码仅作为文本展示，尚未验证其导出或运行结果。
        </p>
      </header>
      <section className="topology" aria-labelledby="topology-title">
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
                  {clients.map((client) => (
                    <th key={client} scope="col">
                      {client}
                    </th>
                  ))}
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
                setClient(event.target.value);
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
          {steps.map(({ step, index }) => (
            <li key={step.id} value={index + 1}>
              <article aria-labelledby={`step-${step.id}`}>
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
                        {(step.timeout ?? testcase.timeout ?? 30000) / 1000} 秒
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
                          onClick={() => {
                            setAssertion(name);
                            setSourceOpen(true);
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
          ))}
        </ol>
      </section>
      <section className="source-section" aria-labelledby="assertion-source">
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
