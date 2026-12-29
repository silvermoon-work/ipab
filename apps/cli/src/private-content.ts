import {
  HostError,
  type ContentSpace,
  type ContentTransfer,
  type LocalContentClient,
} from "@ipab/host-client";
import {
  mapKernelError,
  normalizeKernelPath,
  parseKernelTarget,
} from "./kernel-content.js";
import { exactCid } from "./path-tools.js";
import type { WorkbenchClient } from "./workbench-client.js";

export function requireLocalContent(
  client: WorkbenchClient,
): LocalContentClient {
  if (!client.localContent) {
    throw new HostError(
      "Private content operations require local IPC.",
      1,
      "PRIVATE_LOCAL_ONLY",
    );
  }
  return client.localContent;
}

export function selectContent(
  client: WorkbenchClient,
  space: ContentSpace = "shared",
) {
  return space === "private" ? requireLocalContent(client).private : client;
}

export function parseContentSpace(raw: unknown, flag: string): ContentSpace {
  if (raw === "shared" || raw === "private") return raw;
  throw new HostError(
    `${flag} must be "shared" or "private".`,
    2,
    "INVALID_INPUT",
  );
}

export function rejectPrivateBinding(): never {
  throw new HostError(
    "Cannot bind a private source directly to a shared name; use fs cp with --expose.",
    1,
    "PRIVATE_BIND_FORBIDDEN",
  );
}

export async function transferContent(
  client: WorkbenchClient,
  verb: "copy" | "move",
  source: string,
  destination: string,
  fromSpace: ContentSpace,
  toSpace: ContentSpace,
  options: {
    expect?: string;
    expectedHead?: string;
    expose?: boolean;
    replace?: boolean;
  },
) {
  const input: ContentTransfer = {
    from: {
      ...parseKernelTarget(source, { allowRoot: true, allowEmpty: false }),
      space: fromSpace,
    },
    to: {
      path: normalizeKernelPath(destination, { allowRoot: false }),
      space: toSpace,
    },
    expect:
      options.expect !== undefined &&
      options.expect !== "any" &&
      options.expect !== "absent"
        ? { kind: "equal", cid: exactCid(options.expect, true) }
        : {
            kind:
              options.expect === "any" ||
              (options.expect === undefined && options.replace)
                ? "any"
                : "absent",
          },
    expectedHead:
      options.expectedHead === undefined
        ? null
        : exactCid(options.expectedHead, true),
    ...(options.expose ? { expose: true } : {}),
  };
  try {
    return await requireLocalContent(client)[verb](input);
  } catch (error) {
    mapKernelError(error, `fs ${verb === "copy" ? "cp" : "mv"}`);
  }
}
