# 测试范围：Hub Explorer

## 实现测试（自动化）

- **来源、授权与不可变浏览**
  - **宿主桥接与 Hub**
    - `TC-01 本地读取与授权隔离`：默认零远端请求，授权仅覆盖本次指定读取。
    - `TC-02 身份验证与 HEAD 观测`：正确区分三层 CID，拒绝身份、epoch 和 seq 回退。
  - **浏览与对象**
    - `TC-03 固定根与显式切换`：检查不切换，切换不追随更新，失败或取消保留有效视图。
    - `TC-04 Artifact 与本机状态`：准确类型、value／previous、direct 终点与独立 retention 语义。
    - `TC-05 预算与旧快照兼容`：目录／历史／字节边界、缺块、v5/v6/v7 与 local。
- **App 交付与共享 Session**
  - `TC-06 通用 Built-in CAR 与 Registry 优先级`：随包自足 App、只读名称和块源、显式定制关联优先。
  - `TC-07 MCP Apps、Web 与文本共享状态`：同一 Actions 与授权、离线视图资产和可用回退。

## 部署测试（端到端／手工）

- **隔离本机端到端**
  - `TC-08 CLI／Daemon MCP 零 Kubo 闭环`：真实构建 CAR 经 session_open／session_exec 浏览 loopback
    Hub，且离线内置 App 可启动。
  - `TC-09 托管生命周期`：关闭视口仅 detach、重新接管与显式关闭。
- **用户最终交付验收**
  - `TC-10 VS Code MCP App UI 验收`：用户亲手在本机 ipab
    MCP 中确认原生 UI、浏览、授权、版本与回退；Agent 不代替 deployment accept。
