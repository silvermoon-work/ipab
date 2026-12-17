import type { ContentBundle } from "@ipab/bundle";
import { HostError } from "./errors.js";

export const sessionResource = "ipab-session.v1.json";
export const sessionResourcePath = `resources/${sessionResource}`;

const trueDeclaration = '{"version":1,"singleton":true}\n';
const falseDeclaration = '{"version":1,"singleton":false}\n';

export function buildAppSessionDeclaration(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== 1 ||
    !Object.hasOwn(value, "singleton") ||
    typeof (value as Record<string, unknown>).singleton !== "boolean"
  ) {
    throw new HostError("App session must contain only a boolean singleton.");
  }
  return (value as { singleton: boolean }).singleton
    ? trueDeclaration
    : falseDeclaration;
}

export async function readAppSessionDeclaration(
  bundle: Pick<ContentBundle, "files" | "readFile">,
  signal?: AbortSignal,
): Promise<boolean> {
  const path = sessionResourcePath;
  if (!bundle.files.includes(path)) {
    if (bundle.files.some((file) => file.startsWith(`${path}/`))) {
      throw new HostError(
        `App session declaration "${path}" must be a regular file.`,
        1,
        "APP_SESSION_INVALID",
        "validation",
      );
    }
    return false;
  }
  const expected = [trueDeclaration, falseDeclaration];
  const maxBytes = Math.max(...expected.map((item) => Buffer.byteLength(item)));
  const chunks: Uint8Array[] = [];
  let length = 0;
  const stream = await bundle.readFile(path, signal ? { signal } : {});
  for await (const chunk of stream) {
    signal?.throwIfAborted();
    length += chunk.byteLength;
    if (length > maxBytes) {
      break;
    }
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, Math.min(length, maxBytes));
  if (
    length === Buffer.byteLength(trueDeclaration) &&
    bytes.equals(Buffer.from(trueDeclaration))
  ) {
    return true;
  }
  if (
    length === Buffer.byteLength(falseDeclaration) &&
    bytes.equals(Buffer.from(falseDeclaration))
  ) {
    return false;
  }
  throw new HostError(
    `App session declaration "${path}" must use the canonical v1 bytes.`,
    1,
    "APP_SESSION_INVALID",
    "validation",
  );
}
