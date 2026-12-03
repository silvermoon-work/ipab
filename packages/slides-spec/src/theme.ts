import type { SlideThemeTokens } from "./schemas.js";

export const DEFAULT_THEME_TOKENS: Readonly<SlideThemeTokens> = Object.freeze({
  bg: "#f8fafc",
  surface: "#ffffff",
  fg: "#0f172a",
  muted: "#475569",
  primary: "#2563eb",
  accent: "#0d9488",
  border: "#cbd5e1",
  fontHeading: '"Inter", "Segoe UI", system-ui, -apple-system, sans-serif',
  fontBody: '"Inter", "Segoe UI", system-ui, -apple-system, sans-serif',
  fontMono: '"JetBrains Mono", "Cascadia Code", ui-monospace, monospace',
});

export const DARK_THEME_TOKENS: Readonly<SlideThemeTokens> = Object.freeze({
  bg: "#0f172a",
  surface: "#1e293b",
  fg: "#f8fafc",
  muted: "#94a3b8",
  primary: "#60a5fa",
  accent: "#2dd4bf",
  border: "#334155",
  fontHeading: '"Inter", "Segoe UI", system-ui, -apple-system, sans-serif',
  fontBody: '"Inter", "Segoe UI", system-ui, -apple-system, sans-serif',
  fontMono: '"JetBrains Mono", "Cascadia Code", ui-monospace, monospace',
});

const TOKEN_TO_CSS_VAR: ReadonlyArray<
  readonly [keyof SlideThemeTokens, string]
> = [
  ["bg", "--slide-bg"],
  ["surface", "--slide-surface"],
  ["fg", "--slide-fg"],
  ["muted", "--slide-muted"],
  ["primary", "--slide-primary"],
  ["accent", "--slide-accent"],
  ["border", "--slide-border"],
  ["fontHeading", "--slide-font-heading"],
  ["fontBody", "--slide-font-body"],
  ["fontMono", "--slide-font-mono"],
];

const UNSAFE_CSS_VALUE_RE = /[;{}\r\n]|<\/style/i;

function assertSafeCssTokenValue(name: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed || UNSAFE_CSS_VALUE_RE.test(trimmed)) {
    throw new Error(`Unsafe CSS value for theme token "${name}"`);
  }
  return trimmed;
}

export function buildThemeCss(theme?: Partial<SlideThemeTokens>): string {
  const lines: string[] = [":root {"];
  for (const [key, cssVar] of TOKEN_TO_CSS_VAR) {
    const rawValue = theme?.[key] ?? DEFAULT_THEME_TOKENS[key];
    const safeValue = assertSafeCssTokenValue(key, rawValue);
    lines.push(`  ${cssVar}: ${safeValue};`);
  }
  lines.push("}");
  return `${lines.join("\n")}\n`;
}
