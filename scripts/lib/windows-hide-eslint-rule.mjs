import { Linter } from "eslint";

const CHILD_PROCESS_MODULES = new Set(["child_process", "node:child_process"]);
const UTIL_MODULES = new Set(["util", "node:util"]);

const CHILD_PROCESS_APIS = new Set([
  "spawn",
  "spawnSync",
  "execFile",
  "execFileSync",
  "exec",
  "execSync",
  "fork",
]);

const EXEC_FAMILY = new Set(["exec", "execSync"]);
const INLINE_LINT_MAX_DEPTH = 4;

function unwrapExpression(node) {
  let current = node;
  while (current) {
    if (
      current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "ChainExpression" ||
      current.type === "AwaitExpression"
    ) {
      current = current.expression ?? current.argument;
      continue;
    }
    break;
  }
  return current;
}

function getStringLiteralValue(node) {
  const unwrapped = unwrapExpression(node);
  if (!unwrapped) return null;
  if (unwrapped.type === "Literal" && typeof unwrapped.value === "string") {
    return unwrapped.value;
  }
  return null;
}

function getPropertyKeyName(prop) {
  if (!prop || prop.type !== "Property" || prop.computed) return null;
  if (prop.key.type === "Identifier") return prop.key.name;
  if (prop.key.type === "Literal" && typeof prop.key.value === "string") {
    return prop.key.value;
  }
  return null;
}

function isFunctionNode(node) {
  const unwrapped = unwrapExpression(node);
  return (
    unwrapped !== null &&
    unwrapped !== undefined &&
    (unwrapped.type === "FunctionExpression" ||
      unwrapped.type === "ArrowFunctionExpression")
  );
}

function isModuleLoadOf(node, moduleSet) {
  const unwrapped = unwrapExpression(node);
  if (!unwrapped) return false;

  if (unwrapped.type === "ImportExpression") {
    const spec = getStringLiteralValue(unwrapped.source);
    return spec !== null && moduleSet.has(spec);
  }

  if (unwrapped.type === "CallExpression") {
    const callee = unwrapExpression(unwrapped.callee);
    if (!callee) return false;
    // require("node:child_process")
    if (callee.type === "Identifier" && callee.name === "require") {
      const spec = getStringLiteralValue(unwrapped.arguments[0]);
      return spec !== null && moduleSet.has(spec);
    }
    // vi.importActual("node:child_process")
    if (
      callee.type === "MemberExpression" &&
      !callee.computed &&
      callee.property.type === "Identifier" &&
      callee.property.name === "importActual"
    ) {
      const spec = getStringLiteralValue(unwrapped.arguments[0]);
      return spec !== null && moduleSet.has(spec);
    }
  }

  return false;
}

function hasEffectiveWindowsHideTrue(optionsNode) {
  const node = unwrapExpression(optionsNode);
  if (!node) return false;

  if (node.type === "ConditionalExpression") {
    return (
      hasEffectiveWindowsHideTrue(node.consequent) &&
      hasEffectiveWindowsHideTrue(node.alternate)
    );
  }

  if (node.type !== "ObjectExpression") {
    return false;
  }

  let effective = false;
  for (const prop of node.properties) {
    if (prop.type === "SpreadElement") {
      // A later spread can override an earlier windowsHide: true.
      effective = false;
      continue;
    }
    if (prop.type === "Property") {
      const keyName = getPropertyKeyName(prop);
      if (keyName === "windowsHide") {
        const val = unwrapExpression(prop.value);
        effective = Boolean(
          val && val.type === "Literal" && val.value === true,
        );
      }
    }
  }
  return effective;
}

function extractOptionsArgument(api, promisified, args) {
  if (EXEC_FAMILY.has(api)) {
    if (args.length < 2) return null;
    if (!promisified && isFunctionNode(args[1])) return null;
    return args[1];
  }

  // spawn, spawnSync, execFile, execFileSync, fork
  if (args.length < 2) return null;
  if (args.length === 2) {
    const second = unwrapExpression(args[1]);
    if (
      second &&
      (second.type === "ObjectExpression" ||
        second.type === "ConditionalExpression")
    ) {
      return args[1];
    }
    return null;
  }

  // args.length >= 3
  if (api === "execFile" && !promisified && isFunctionNode(args[2])) {
    const second = unwrapExpression(args[1]);
    if (
      second &&
      (second.type === "ObjectExpression" ||
        second.type === "ConditionalExpression")
    ) {
      return args[1];
    }
    return null;
  }

  return args[2];
}

function resolveStaticString(node, stringBindings, visited = new Set()) {
  const unwrapped = unwrapExpression(node);
  if (!unwrapped) return null;

  if (unwrapped.type === "Literal" && typeof unwrapped.value === "string") {
    return unwrapped.value;
  }

  if (unwrapped.type === "TemplateLiteral") {
    let out = "";
    for (let i = 0; i < unwrapped.quasis.length; i++) {
      out += unwrapped.quasis[i].value.cooked ?? unwrapped.quasis[i].value.raw;
      if (i < unwrapped.expressions.length) {
        const exprVal = resolveStaticString(
          unwrapped.expressions[i],
          stringBindings,
          visited,
        );
        out += exprVal !== null ? exprVal : '"__TEMPLATE_EXPR__"';
      }
    }
    return out;
  }

  if (unwrapped.type === "BinaryExpression" && unwrapped.operator === "+") {
    const left = resolveStaticString(unwrapped.left, stringBindings, visited);
    const right = resolveStaticString(unwrapped.right, stringBindings, visited);
    if (left !== null && right !== null) return left + right;
    return null;
  }

  if (
    unwrapped.type === "CallExpression" &&
    unwrapped.callee.type === "MemberExpression" &&
    !unwrapped.callee.computed &&
    unwrapped.callee.property.type === "Identifier" &&
    unwrapped.callee.property.name === "join"
  ) {
    const arr = unwrapExpression(unwrapped.callee.object);
    if (arr && arr.type === "ArrayExpression") {
      const sep =
        unwrapped.arguments.length === 0
          ? ","
          : resolveStaticString(
              unwrapped.arguments[0],
              stringBindings,
              visited,
            );
      if (sep === null) return null;
      const parts = [];
      for (const el of arr.elements) {
        if (!el || el.type === "SpreadElement") return null;
        const part = resolveStaticString(el, stringBindings, visited);
        if (part === null) return null;
        parts.push(part);
      }
      return parts.join(sep);
    }
  }

  if (unwrapped.type === "Identifier" && !visited.has(unwrapped.name)) {
    const init = stringBindings.get(unwrapped.name);
    if (init) {
      visited.add(unwrapped.name);
      return resolveStaticString(init, stringBindings, visited);
    }
  }

  return null;
}

function extractInlineEvalScript(args, stringBindings) {
  const argvNode = unwrapExpression(args[1]);
  if (!argvNode || argvNode.type !== "ArrayExpression") return null;
  const elements = argvNode.elements;
  for (let i = 0; i < elements.length - 1; i++) {
    const flag = getStringLiteralValue(elements[i]);
    if (flag === "-e" || flag === "--eval") {
      return resolveStaticString(elements[i + 1], stringBindings);
    }
  }
  return null;
}

function containsWindowsHideAssertion(node) {
  if (!node || typeof node !== "object") return false;
  if (node.type === "CallExpression") {
    const callee = unwrapExpression(node.callee);
    if (
      callee &&
      callee.type === "MemberExpression" &&
      !callee.computed &&
      callee.property.type === "Identifier" &&
      (callee.property.name === "toMatchObject" ||
        callee.property.name === "toEqual" ||
        callee.property.name === "toStrictEqual")
    ) {
      if (node.arguments.some((arg) => hasEffectiveWindowsHideTrue(arg))) {
        return true;
      }
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent") continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (containsWindowsHideAssertion(item)) return true;
      }
    } else if (value && typeof value === "object" && "type" in value) {
      if (containsWindowsHideAssertion(value)) return true;
    }
  }
  return false;
}

function isCheckedSpyForward(callNode) {
  // Only allow spread forwarding inside mockImplementation(...) when an
  // explicit windowsHide: true assertion appears before the delegating call.
  let current = callNode.parent;
  let enclosingFn = null;
  while (current) {
    if (
      current.type === "ArrowFunctionExpression" ||
      current.type === "FunctionExpression"
    ) {
      enclosingFn = current;
      break;
    }
    current = current.parent;
  }
  if (!enclosingFn || !enclosingFn.parent) return false;
  const outerCall = enclosingFn.parent;
  if (
    outerCall.type !== "CallExpression" ||
    outerCall.callee.type !== "MemberExpression" ||
    outerCall.callee.computed ||
    outerCall.callee.property.type !== "Identifier" ||
    outerCall.callee.property.name !== "mockImplementation"
  ) {
    return false;
  }
  if (enclosingFn.body.type !== "BlockStatement") return false;
  for (const stmt of enclosingFn.body.body) {
    if (stmt.range && callNode.range && stmt.range[0] >= callNode.range[0]) {
      break;
    }
    if (containsWindowsHideAssertion(stmt)) {
      return true;
    }
  }
  return false;
}

function createRule(depth = 0) {
  return {
    meta: {
      type: "problem",
      docs: {
        description:
          "Require effective literal windowsHide: true on all node:child_process launches to prevent Windows console window flashing (BUG-036).",
      },
      schema: [],
      messages: {
        missingWindowsHide:
          "child_process.{{api}} must pass an options object with effective literal `windowsHide: true` (BUG-036).",
        inlineScriptViolation:
          "Inline Node -e/--eval child script violates windowsHide: true requirement: {{detail}}",
      },
    },
    create(context) {
      const apiBindings = new Map();
      const cpNamespaces = new Set();
      const promisifyBindings = new Set();
      const utilNamespaces = new Set();
      const stringBindings = new Map();

      function isPromisifyCallee(node) {
        const callee = unwrapExpression(node);
        if (!callee) return false;
        if (
          callee.type === "Identifier" &&
          promisifyBindings.has(callee.name)
        ) {
          return true;
        }
        if (
          callee.type === "MemberExpression" &&
          !callee.computed &&
          callee.object.type === "Identifier" &&
          utilNamespaces.has(callee.object.name) &&
          callee.property.type === "Identifier" &&
          callee.property.name === "promisify"
        ) {
          return true;
        }
        return false;
      }

      function resolveChildProcessRef(node) {
        const unwrapped = unwrapExpression(node);
        if (!unwrapped) return null;

        if (unwrapped.type === "Identifier") {
          return apiBindings.get(unwrapped.name) ?? null;
        }

        if (
          unwrapped.type === "MemberExpression" &&
          !unwrapped.computed &&
          unwrapped.object.type === "Identifier" &&
          cpNamespaces.has(unwrapped.object.name) &&
          unwrapped.property.type === "Identifier" &&
          CHILD_PROCESS_APIS.has(unwrapped.property.name)
        ) {
          return { api: unwrapped.property.name, promisified: false };
        }

        if (
          unwrapped.type === "CallExpression" &&
          isPromisifyCallee(unwrapped.callee) &&
          unwrapped.arguments.length >= 1
        ) {
          const target = resolveChildProcessRef(unwrapped.arguments[0]);
          if (target) {
            return { api: target.api, promisified: true };
          }
        }

        if (
          unwrapped.type === "LogicalExpression" &&
          (unwrapped.operator === "??" || unwrapped.operator === "||")
        ) {
          return (
            resolveChildProcessRef(unwrapped.right) ??
            resolveChildProcessRef(unwrapped.left)
          );
        }

        if (unwrapped.type === "ConditionalExpression") {
          return (
            resolveChildProcessRef(unwrapped.consequent) ??
            resolveChildProcessRef(unwrapped.alternate)
          );
        }

        return null;
      }

      function bindPatternFromModule(id, moduleKind) {
        if (id.type === "Identifier") {
          if (moduleKind === "child_process") cpNamespaces.add(id.name);
          if (moduleKind === "util") utilNamespaces.add(id.name);
          return;
        }
        if (id.type === "ObjectPattern") {
          for (const prop of id.properties) {
            if (prop.type !== "Property") continue;
            const keyName = getPropertyKeyName(prop);
            if (!keyName) continue;
            const targetId =
              prop.value.type === "AssignmentPattern"
                ? prop.value.left
                : prop.value;
            if (targetId.type !== "Identifier") continue;
            if (
              moduleKind === "child_process" &&
              CHILD_PROCESS_APIS.has(keyName)
            ) {
              apiBindings.set(targetId.name, {
                api: keyName,
                promisified: false,
              });
            }
            if (moduleKind === "util" && keyName === "promisify") {
              promisifyBindings.add(targetId.name);
            }
          }
        }
      }

      function checkInlineScript(callNode, args) {
        if (depth >= INLINE_LINT_MAX_DEPTH) return;
        const script = extractInlineEvalScript(args, stringBindings);
        if (!script) return;
        if (!script.includes("child_process")) return;

        const linter = new Linter({ configType: "flat" });
        const messages = linter.verify(script, [
          {
            languageOptions: {
              ecmaVersion: "latest",
              sourceType: script.includes("import ") ? "module" : "script",
            },
            plugins: {
              local: {
                rules: {
                  "require-windows-hide": createRule(depth + 1),
                },
              },
            },
            rules: {
              "local/require-windows-hide": "error",
            },
          },
        ]);

        for (const msg of messages) {
          if (msg.ruleId === "local/require-windows-hide") {
            context.report({
              node: callNode,
              messageId: "inlineScriptViolation",
              data: { detail: msg.message },
            });
          }
        }
      }

      return {
        ImportDeclaration(node) {
          if (node.importKind === "type") return;
          const spec = getStringLiteralValue(node.source);
          if (!spec) return;

          if (CHILD_PROCESS_MODULES.has(spec)) {
            for (const s of node.specifiers) {
              if (s.type === "ImportSpecifier") {
                if (s.importKind === "type") continue;
                const imported =
                  s.imported.type === "Identifier"
                    ? s.imported.name
                    : String(s.imported.value);
                if (CHILD_PROCESS_APIS.has(imported)) {
                  apiBindings.set(s.local.name, {
                    api: imported,
                    promisified: false,
                  });
                }
              } else if (
                s.type === "ImportNamespaceSpecifier" ||
                s.type === "ImportDefaultSpecifier"
              ) {
                cpNamespaces.add(s.local.name);
              }
            }
          } else if (UTIL_MODULES.has(spec)) {
            for (const s of node.specifiers) {
              if (s.type === "ImportSpecifier") {
                if (s.importKind === "type") continue;
                const imported =
                  s.imported.type === "Identifier"
                    ? s.imported.name
                    : String(s.imported.value);
                if (imported === "promisify") {
                  promisifyBindings.add(s.local.name);
                }
              } else if (
                s.type === "ImportNamespaceSpecifier" ||
                s.type === "ImportDefaultSpecifier"
              ) {
                utilNamespaces.add(s.local.name);
              }
            }
          }
        },

        VariableDeclarator(node) {
          if (!node.init) return;
          if (isModuleLoadOf(node.init, CHILD_PROCESS_MODULES)) {
            bindPatternFromModule(node.id, "child_process");
            return;
          }
          if (isModuleLoadOf(node.init, UTIL_MODULES)) {
            bindPatternFromModule(node.id, "util");
            return;
          }
          if (node.id.type === "Identifier") {
            const ref = resolveChildProcessRef(node.init);
            if (ref) {
              apiBindings.set(node.id.name, ref);
              return;
            }
            stringBindings.set(node.id.name, node.init);
          }
        },

        AssignmentPattern(node) {
          if (node.left.type === "Identifier") {
            const ref = resolveChildProcessRef(node.right);
            if (ref) {
              apiBindings.set(node.left.name, ref);
            }
          }
        },

        CallExpression(node) {
          const ref = resolveChildProcessRef(node.callee);
          if (!ref) return;

          const hasSpreadArg = node.arguments.some(
            (arg) => arg.type === "SpreadElement",
          );
          if (hasSpreadArg) {
            if (!isCheckedSpyForward(node)) {
              context.report({
                node,
                messageId: "missingWindowsHide",
                data: { api: ref.api },
              });
            }
            return;
          }

          const optionsArg = extractOptionsArgument(
            ref.api,
            ref.promisified,
            node.arguments,
          );
          if (!optionsArg || !hasEffectiveWindowsHideTrue(optionsArg)) {
            context.report({
              node,
              messageId: "missingWindowsHide",
              data: { api: ref.api },
            });
          }

          checkInlineScript(node, node.arguments);
        },
      };
    },
  };
}

export const requireWindowsHideRule = createRule(0);

export const windowsHidePlugin = {
  rules: {
    "require-windows-hide": requireWindowsHideRule,
  },
};
