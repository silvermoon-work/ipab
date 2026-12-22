import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint, Linter } from "eslint";
import tseslint from "typescript-eslint";
import { windowsHidePlugin } from "../lib/windows-hide-eslint-rule.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

function lintSnippet(code, { ts = false } = {}) {
  const linter = new Linter({ configType: "flat" });
  return linter.verify(code, [
    {
      languageOptions: {
        ecmaVersion: "latest",
        sourceType: "module",
        ...(ts ? { parser: tseslint.parser } : {}),
      },
      plugins: {
        ipab: windowsHidePlugin,
      },
      rules: {
        "ipab/require-windows-hide": "error",
      },
    },
  ]);
}

describe("ipab/require-windows-hide ESLint regression guard (BUG-036)", () => {
  test("fails on direct missing windowsHide across all 7 child_process APIs", () => {
    const cases = [
      `import { spawn } from "node:child_process"; spawn("node", ["-v"]);`,
      `import { spawnSync } from "node:child_process"; spawnSync("node", ["-v"], { shell: false });`,
      `import { execFile } from "node:child_process"; execFile("node", ["-v"]);`,
      `import { execFile } from "node:child_process"; execFile("node", ["-v"], () => {});`,
      `import { execFileSync } from "child_process"; execFileSync("node", ["-v"], { encoding: "utf8" });`,
      `import { exec } from "node:child_process"; exec("echo hi");`,
      `import { exec } from "node:child_process"; exec("echo hi", () => {});`,
      `import { execSync } from "node:child_process"; execSync("echo hi", { encoding: "utf8" });`,
      `import { fork } from "node:child_process"; fork("./worker.js", []);`,
    ];
    for (const code of cases) {
      const messages = lintSnippet(code);
      assert.equal(messages.length, 1, `Expected 1 error for: ${code}`);
      assert.equal(messages[0].ruleId, "ipab/require-windows-hide");
    }
  });

  test("fails on renamed, namespace, require, dynamic import, promisified, and default-injected calls", () => {
    const cases = [
      `import { execFile as ef } from "node:child_process"; import { promisify as p } from "node:util"; p(ef)("node", ["-v"]);`,
      `import * as cp from "node:child_process"; import * as u from "node:util"; const run = u.promisify(cp.execFile); run("node", ["-v"], { cwd: "." });`,
      `const { spawn } = require("child_process"); spawn("node", ["-v"]);`,
      `async function f() { const cp = await import("node:child_process"); cp.spawnSync("node", ["-v"]); }`,
      `import { spawn } from "node:child_process"; function run(opts) { const fn = opts.spawnChild ?? spawn; fn("node", ["-v"], { shell: false }); }`,
      `import { spawn } from "node:child_process"; function run(fn = spawn) { fn("node", ["-v"]); }`,
    ];
    for (const code of cases) {
      const messages = lintSnippet(code);
      assert.equal(messages.length, 1, `Expected 1 error for: ${code}`);
      assert.equal(messages[0].ruleId, "ipab/require-windows-hide");
    }
  });

  test("fails on windowsHide: false, non-literal value, unresolved options, or later spread override", () => {
    const cases = [
      `import { spawn } from "node:child_process"; spawn("node", ["-v"], { windowsHide: false });`,
      `import { spawn } from "node:child_process"; const flag = true; spawn("node", ["-v"], { windowsHide: flag });`,
      `import { spawn } from "node:child_process"; const opts = { windowsHide: true }; spawn("node", ["-v"], opts);`,
      `import { spawn } from "node:child_process"; const extra = {}; spawn("node", ["-v"], { windowsHide: true, ...extra });`,
      `import { spawn } from "node:child_process"; function opaque(...args) { return spawn(...args); }`,
    ];
    for (const code of cases) {
      const messages = lintSnippet(code);
      assert.equal(messages.length, 1, `Expected 1 error for: ${code}`);
      assert.equal(messages[0].ruleId, "ipab/require-windows-hide");
    }
  });

  test("catches unhidden nested grandchild spawn inside inline -e script (process-memory.test.ts:665 pattern)", () => {
    const unhidden = `
      import { spawn } from "node:child_process";
      const script = [
        "const { spawn } = require('node:child_process');",
        "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' });",
        "console.log(String(child.pid));",
      ].join(" ");
      spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    `;
    const failMessages = lintSnippet(unhidden, { ts: true });
    assert.equal(failMessages.length, 1);
    assert.equal(failMessages[0].ruleId, "ipab/require-windows-hide");
    assert.match(failMessages[0].message, /Inline Node -e\/--eval/);

    const hidden = unhidden.replace(
      "{ stdio: 'ignore' }",
      "{ stdio: 'ignore', windowsHide: true }",
    );
    const passMessages = lintSnippet(hidden, { ts: true });
    assert.equal(passMessages.length, 0);
  });

  test("passes valid hidden calls, non-child_process .exec (SQL/RegExp), and checked spy forwards", () => {
    const valid = `
      import { spawn, spawnSync, execFile, execFileSync, exec, execSync, fork } from "node:child_process";
      import { promisify } from "node:util";

      const extra = {};
      spawn("node", ["-v"], { ...extra, windowsHide: true });
      spawnSync("node", ["-v"], { windowsHide: true });
      execFile("node", ["-v"], { windowsHide: true }, () => {});
      promisify(execFile)("node", ["-v"], { windowsHide: true });
      execFileSync("node", ["-v"], { windowsHide: true });
      exec("echo hi", { windowsHide: true }, () => {});
      execSync("echo hi", { windowsHide: true });
      fork("./worker.js", [], { windowsHide: true });

      // Non-child_process .exec calls must not be flagged
      const db = { exec: (sql) => sql };
      db.exec("SELECT 1");
      /foo/.exec("foobar");

      // Checked spy forward inside mockImplementation passes
      const vi = { mocked: (x) => ({ mockImplementation: (fn) => fn }) };
      const expect = (x) => ({ toMatchObject: (o) => [x, o] });
      const original = { spawn };
      vi.mocked(spawn).mockImplementation((...args) => {
        const opts = Array.isArray(args[1]) ? args[2] : args[1];
        expect(opts).toMatchObject({ windowsHide: true });
        return original.spawn(...args);
      });
    `;
    const messages = lintSnippet(valid);
    assert.deepEqual(messages, []);
  });

  test("fails an unchecked spy forward inside mockImplementation", () => {
    const unchecked = `
      import { spawn } from "node:child_process";
      const vi = { mocked: (x) => ({ mockImplementation: (fn) => fn }) };
      vi.mocked(spawn).mockImplementation((...args) => {
        return spawn(...args);
      });
    `;
    const messages = lintSnippet(unchecked);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].ruleId, "ipab/require-windows-hide");
  });

  test("root ESLint configuration includes production, test, scripts, and template scripts", async () => {
    const eslint = new ESLint({ cwd: REPO_ROOT });
    const checkedFiles = [
      "apps/cli/src/daemon.ts",
      "apps/cli/test/process-memory.test.ts",
      "apps/cli/scripts/build.mjs",
      "scripts/package-smoke.mjs",
      "scripts/lib/publish-gate.mjs",
      "templates/mcp-app/project/scripts/typecheck.mjs",
      "templates/open-app/project/scripts/typecheck.mjs",
      "templates/web-app/project/scripts/typecheck.mjs",
    ];
    for (const rel of checkedFiles) {
      const abs = resolve(REPO_ROOT, rel);
      const ignored = await eslint.isPathIgnored(abs);
      assert.equal(
        ignored,
        false,
        `Expected ${rel} not to be ignored by ESLint`,
      );
      const config = await eslint.calculateConfigForFile(abs);
      assert.ok(
        config.rules?.["ipab/require-windows-hide"],
        `Expected ipab/require-windows-hide rule to apply to ${rel}`,
      );
    }
  });
});
