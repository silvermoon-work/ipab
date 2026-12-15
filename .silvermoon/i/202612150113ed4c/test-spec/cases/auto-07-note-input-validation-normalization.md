# `auto-07-note-input-validation-normalization`：便签类型、控制字符、空白与长度边界校验

- **用例 ID**：`auto-07-note-input-validation-normalization`
- **分类**：实现测试（自动化）— SQLite 持久化模型、输入规范化与历史查询
- **映射验收 / 设计**：`AC-3`、`AC-6` / `Q8`
- **目标测试套件**：`apps/cli/test/state-storage.test.ts`（或独立纯函数单测
  `apps/cli/test/session-note.test.ts`）

## 前置条件

1. 引入唯一权威校验函数
   `normalizeSessionNote(raw: unknown): string | null`（以及经 HTTP
   `PUT /v1/sessions/:id/note` 透传校验的错误映射）。

## 操作步骤

1. **类型校验**：分别向 `normalizeSessionNote` 传入
   `undefined`、`123`、`true`、`{}`、`[]` 与 `null`。
2. **控制字符校验**：
   - 传入包含合法空白控制字符的文本：`"第一行\t制表\r\n第二行\r第三行\n第四行"`；
   - 分别传入包含
     `U+0000`（`"\u0000"`）、`U+0007`（BEL）、`U+0008`（BS）、`U+000B`（VT）、`U+000C`（FF）、`U+001F`（US）与
     `U+007F`（DEL）的字符串。
3. **换行与首尾空白规范化**：
   - 传入 `"  \t\r\nhello\r\nworld\rline3  \n "`；
   - 传入 `""`、`"   "`、`"\t\r\n  "`。
4. **Unicode 码点上限（`4096`）边界**：
   - 传入恰好 `4096` 个 ASCII 字符（`"a".repeat(4096)`）及恰好 `4096`
     个中文字符（`"中".repeat(4096)`，UTF-8 共 `12288 <= 16384` 字节）；
   - 传入 `4097` 个 ASCII 字符（`"a".repeat(4097)`）；
   - 传入首尾带额外空白但 `.trim()` 后恰好为 `4096`
     码点的文本（`"  " + "a".repeat(4096) + "\r\n"`）。
5. **UTF-8 字节上限（`16384`）与 4 字节代理对边界**：
   - 传入恰好 `4096` 个 4 字节 Emoji（`"😀".repeat(4096)` → `4096` 码点、`16384`
     UTF-8 字节）；
   - 传入 `4097` 个 4 字节 Emoji（超码点且超字节）；
   - 额外验证若某规范化字符串码点 `<= 4096` 但 UTF-8 字节 `> 16384`
     的防护断言（以及 `4096` Emoji 经 `Array.from(trimmed).length` 计为 `4096`
     而非 UTF-16 `.length === 8192`）。
6. 通过 `PUT /v1/sessions/:id/note` 分别提交非法类型、含 `\u0000`
   与超长文本，核对 HTTP 状态码与错误码。

## 预期结果

1. `null` 返回 `null`；`undefined`、`123`、`true`、`{}`、`[]` 均抛出
   `VALIDATION_ERROR`（HTTP `400`）。
2. 允许 `\t`、`\n`、`\r` 且不报错；任何
   `[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]` 均抛出
   `VALIDATION_ERROR`（HTTP `400`）。
3. `"  \t\r\nhello\r\nworld\rline3  \n "` 规范化为
   `"hello\nworld\nline3"`；`""`、`"   "`、`"\t\r\n  "` 均规范化为
   `null`（绝不存入纯空白字符串）。
4. `"a".repeat(4096)`、`"中".repeat(4096)` 与 trim 后恰好 `4096`
   码点的文本均通过校验；`"a".repeat(4097)` 抛出 `NOTE_TOO_LONG`（HTTP `400`）。
5. `"😀".repeat(4096)`（`4096` 码点、`16384`
   UTF-8 字节）通过校验（证明按 Unicode 码点计数而非 UTF-16 码元计数）；超限输入抛出
   `NOTE_TOO_LONG`（HTTP `400`）。
6. HTTP 响应对类型/控制字符错误返回 `400` +
   `code: "VALIDATION_ERROR"`，对长度超限返回 `400` +
   `code: "NOTE_TOO_LONG"`，且不写入任何 SQLite 行。
