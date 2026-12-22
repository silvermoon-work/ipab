import eslint from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";
import { windowsHidePlugin } from "./scripts/lib/windows-hide-eslint-rule.mjs";

export default tseslint.config(
  {
    ignores: [
      "**/coverage/**",
      "**/dist/**",
      "**/.test-work/**",
      "**/.cache/**",
      "**/.content-*/**",
      ".turbo/**",
    ],
  },
  eslint.configs.recommended,
  {
    plugins: {
      ipab: windowsHidePlugin,
    },
    rules: {
      "ipab/require-windows-hide": "error",
    },
  },
  ...tseslint.configs.recommendedTypeChecked.map((config) => ({
    ...config,
    files: ["**/*.{ts,tsx}"],
  })),
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      globals: globals.node,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-confusing-void-expression": "error",
      "@typescript-eslint/no-unnecessary-condition": "error",
      "@typescript-eslint/only-throw-error": "error",
    },
  },
  {
    files: ["**/*.js", "**/*.mjs"],
    languageOptions: {
      globals: globals.node,
    },
  },
);
