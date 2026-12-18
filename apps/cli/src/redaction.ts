export const REDACTION_LONG_LINE_MARKER = "[REDACTED_LONG_SENSITIVE_LINE]";
export const LONG_SENSITIVE_LINE_THRESHOLD = 2048;

const LONG_SENSITIVE_LINE_PATTERN =
  /(?:bearer|token|secret|password|passwd|passphrase|cookie|authorization|\bauth\b|api[_-]?key|apikey|private[_-]?key|privatekey|join[_-]?code|joincode|view[_-]?grant|viewgrant|x-ipab-(?:web|embed-token|token))/i;

const URL_USERINFO_PATTERN = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^@\s/]+)@/g;

const BEARER_PATTERN =
  /\b(Bearer\s+)(?!\[(?:REDACTED|redacted)\])[A-Za-z0-9._~+/=:-]{4,}/gi;

const SENSITIVE_QUERY_PARAM_PATTERN =
  /([?&](?:token|access[_-]?token|daemon[_-]?token|browser[_-]?token|embed[_-]?token|session[_-]?token|auth|api[_-]?key|apiKey|secret|password|passwd|join[_-]?code|joinCode|view[_-]?grant|viewGrant)=)(?!\[(?:REDACTED|redacted)\])([^&#\s"'<>]+)/gi;

const SENSITIVE_KEY_NAME =
  "(?:authorization|auth|bearer|(?:[A-Za-z0-9_-]*[_-])?token|daemonToken|browserToken|embedToken|accessToken|refreshToken|sessionToken|secret|password|passwd|passphrase|cookie|api[_-]?key|apiKey|private[_-]?key|privateKey|join[_-]?code|joinCode|view[_-]?grant|viewGrant|x-ipab-(?:web|embed-token|token))";

// JSON-quoted key with double-quoted string value: preserves quotes so JSON lines remain parseable.
const JSON_SENSITIVE_KV_PATTERN = new RegExp(
  `("${SENSITIVE_KEY_NAME}"\\s*:\\s*")(?!(?:Bearer\\s+)?\\[(?:REDACTED|redacted)\\])((?:\\\\.|[^"\\\\])+)(")`,
  "gi",
);

// Unquoted / CLI / header key-value pairs (skips `Authorization: Bearer ...` already handled by BEARER_PATTERN).
const SENSITIVE_KV_PATTERN = new RegExp(
  `((?:(?<![A-Za-z0-9_])|--?)${SENSITIVE_KEY_NAME}\\s*[:=]\\s*)(?!Bearer\\s+)(?!"\\[(?:REDACTED|redacted)\\]")(?:'(?!\\[(?:REDACTED|redacted)\\])(?:\\\\.|[^'\\\\])*'|"(?!\\[(?:REDACTED|redacted)\\])(?:\\\\.|[^"\\\\])*"|(?!\\[(?:REDACTED|redacted)\\])[^\\s,;"'&}#]+)`,
  "gi",
);

export interface RedactTextOptions {
  readonly placeholder?: string;
  readonly maxLength?: number;
  readonly minSecretLength?: number;
  readonly redactLongLines?: boolean;
}

export interface SensitiveRange {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

function normalizeSecrets(
  knownSecrets: readonly (string | undefined)[],
  minLength: number,
): string[] {
  const unique = new Set<string>();
  for (const secret of knownSecrets) {
    if (typeof secret === "string" && secret.length >= minLength) {
      unique.add(secret);
    }
  }
  // Redact longer secrets first so partial substrings do not leave fragments.
  return [...unique].sort((a, b) => b.length - a.length);
}

function isLongSensitiveLine(line: string): boolean {
  return (
    line.length > LONG_SENSITIVE_LINE_THRESHOLD &&
    LONG_SENSITIVE_LINE_PATTERN.test(line)
  );
}

export function redactText(
  input: string,
  knownSecrets: readonly (string | undefined)[] = [],
  options: RedactTextOptions = {},
): string {
  const placeholder = options.placeholder ?? "[REDACTED]";
  const minSecretLength = options.minSecretLength ?? 4;
  const redactLongLines = options.redactLongLines ?? true;

  let output = redactLongLines
    ? input
        .split("\n")
        .map((line) =>
          isLongSensitiveLine(line) ? REDACTION_LONG_LINE_MARKER : line,
        )
        .join("\n")
    : input;

  for (const secret of normalizeSecrets(knownSecrets, minSecretLength)) {
    if (output.includes(secret)) {
      output = output.split(secret).join(placeholder);
    }
  }

  output = output.replace(URL_USERINFO_PATTERN, `$1${placeholder}@`);
  output = output.replace(BEARER_PATTERN, `$1${placeholder}`);
  output = output.replace(SENSITIVE_QUERY_PARAM_PATTERN, `$1${placeholder}`);
  output = output.replace(
    JSON_SENSITIVE_KV_PATTERN,
    (_full, prefix: string, value: string, suffix: string) => {
      if (/^Bearer\s+/i.test(value)) {
        return `${prefix}Bearer ${placeholder}${suffix}`;
      }
      return `${prefix}${placeholder}${suffix}`;
    },
  );
  output = output.replace(SENSITIVE_KV_PATTERN, `$1${placeholder}`);

  if (options.maxLength !== undefined && output.length > options.maxLength) {
    return output.slice(0, options.maxLength);
  }
  return output;
}

export function findSensitiveRanges(
  text: string,
  knownSecrets: readonly (string | undefined)[] = [],
  placeholder = "[REDACTED]",
): SensitiveRange[] {
  const ranges: SensitiveRange[] = [];

  // 1. Ultra-long sensitive lines (redacted as a whole line before finer spans).
  let lineStart = 0;
  for (;;) {
    const nl = text.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? text.length : nl;
    const line = text.slice(lineStart, lineEnd);
    if (isLongSensitiveLine(line)) {
      ranges.push({
        start: lineStart,
        end: lineEnd,
        replacement: REDACTION_LONG_LINE_MARKER,
      });
    }
    if (nl === -1) break;
    lineStart = nl + 1;
  }

  // 2. Known literal secrets.
  for (const secret of normalizeSecrets(knownSecrets, 4)) {
    let from = 0;
    for (;;) {
      const idx = text.indexOf(secret, from);
      if (idx < 0) break;
      ranges.push({
        start: idx,
        end: idx + secret.length,
        replacement: placeholder,
      });
      from = idx + secret.length;
    }
  }

  // 3. URL userinfo.
  {
    const regex = new RegExp(
      URL_USERINFO_PATTERN.source,
      URL_USERINFO_PATTERN.flags,
    );
    for (const match of text.matchAll(regex)) {
      const prefixLen = match[1]?.length ?? 0;
      const userinfoLen = match[2]?.length ?? 0;
      const start = match.index + prefixLen;
      const end = start + userinfoLen;
      if (end > start) {
        ranges.push({ start, end, replacement: placeholder });
      }
    }
  }

  // 4. Bearer, query params, and unquoted KV patterns.
  for (const pattern of [
    BEARER_PATTERN,
    SENSITIVE_QUERY_PARAM_PATTERN,
    SENSITIVE_KV_PATTERN,
  ]) {
    const regex = new RegExp(pattern.source, pattern.flags);
    for (const match of text.matchAll(regex)) {
      const prefixLen = match[1]?.length ?? 0;
      const start = match.index + prefixLen;
      const end = match.index + match[0].length;
      if (end > start) {
        ranges.push({ start, end, replacement: placeholder });
      }
    }
  }

  // 5. JSON-quoted KV pairs (preserve quotes).
  {
    const regex = new RegExp(
      JSON_SENSITIVE_KV_PATTERN.source,
      JSON_SENSITIVE_KV_PATTERN.flags,
    );
    for (const match of text.matchAll(regex)) {
      const prefixLen = match[1]?.length ?? 0;
      const value = match[2] ?? "";
      const start = match.index + prefixLen;
      const end = start + value.length;
      if (end > start) {
        ranges.push({
          start,
          end,
          replacement: /^Bearer\s+/i.test(value)
            ? `Bearer ${placeholder}`
            : placeholder,
        });
      }
    }
  }

  if (ranges.length <= 1) return ranges;
  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: SensitiveRange[] = [ranges[0]!];
  for (let i = 1; i < ranges.length; i++) {
    const prev = merged[merged.length - 1]!;
    const cur = ranges[i]!;
    if (cur.start <= prev.end) {
      merged[merged.length - 1] = {
        start: prev.start,
        end: Math.max(prev.end, cur.end),
        replacement:
          prev.replacement === REDACTION_LONG_LINE_MARKER ||
          cur.replacement === REDACTION_LONG_LINE_MARKER
            ? REDACTION_LONG_LINE_MARKER
            : prev.replacement,
      };
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

export function redactWindowSlice(
  fullText: string,
  coreStart: number,
  coreEnd: number,
  knownSecrets: readonly (string | undefined)[] = [],
  placeholder = "[REDACTED]",
): string {
  const ranges = findSensitiveRanges(fullText, knownSecrets, placeholder);
  let cursor = coreStart;
  let out = "";
  for (const range of ranges) {
    if (range.end <= coreStart) continue;
    if (range.start >= coreEnd) break;
    if (range.start > cursor) {
      out += fullText.slice(cursor, Math.min(range.start, coreEnd));
    }
    if (range.start >= coreStart || cursor === coreStart) {
      out += range.replacement;
    }
    cursor = Math.min(coreEnd, range.end);
  }
  if (cursor < coreEnd) {
    out += fullText.slice(cursor, coreEnd);
  }
  return out;
}
