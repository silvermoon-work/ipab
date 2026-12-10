import {
  IpabAbiError,
  type IpabAppContext,
  type IpabChannel,
  type IpabOpenSessionExtension,
  type IpabRawBlockExtension,
  type OutputContent,
  type VfsNode,
} from "./types.js";

interface LegacyOutput {
  writeFile?: (
    path: string,
    stream: ReadableStream<Uint8Array>,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<string>;
  link?: (
    path: string,
    unixfsCid: string,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<void>;
}

export interface LegacyRawAppContext {
  readonly appCid: string;
  readonly readFile: (...args: unknown[]) => unknown;
  readonly output?: LegacyOutput;
  readonly beginOpenSession?: IpabOpenSessionExtension["beginOpenSession"];
  readonly cancelOpenSession?: IpabOpenSessionExtension["cancelOpenSession"];
  readonly deriveBundle?: IpabOpenSessionExtension["deriveBundle"];
  readonly submitBundleResult?: IpabOpenSessionExtension["submitBundleResult"];
  readonly reportOpenSession?: NonNullable<
    IpabOpenSessionExtension["reportOpenSession"]
  >;
  readonly readBlock?: IpabRawBlockExtension["readBlock"];
}

const legacyAdapterCache = new WeakMap<LegacyRawAppContext, IpabAppContext>();

function isReadableStream(value: unknown): value is ReadableStream<Uint8Array> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { getReader?: unknown }).getReader === "function"
  );
}

function isCidMount(value: unknown): value is { readonly cid: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "cid" in value &&
    typeof (value as { cid?: unknown }).cid === "string"
  );
}

export function isLegacyAppContext(
  value: unknown,
): value is LegacyRawAppContext {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.abiVersion !== "number" &&
    typeof candidate.appCid === "string" &&
    candidate.appCid.length > 0 &&
    typeof candidate.readFile === "function"
  );
}

export function adaptLegacyAppContext(
  legacy: LegacyRawAppContext,
): IpabAppContext {
  const cached = legacyAdapterCache.get(legacy);
  if (cached) return cached;

  const hasOpen =
    typeof legacy.beginOpenSession === "function" &&
    typeof legacy.cancelOpenSession === "function" &&
    typeof legacy.deriveBundle === "function" &&
    typeof legacy.submitBundleResult === "function";
  const hasRawBlock = typeof legacy.readBlock === "function";

  const capabilities = new Set<string>(["vfs", "output"]);
  if (hasOpen) capabilities.add("open-session");
  if (hasRawBlock) capabilities.add("raw-block");

  const adapted: IpabAppContext &
    Partial<IpabOpenSessionExtension> &
    Partial<IpabRawBlockExtension> = {
    abiVersion: 0,
    appCid: legacy.appCid,
    capabilities,
    get(): Promise<VfsNode> {
      return Promise.reject(
        new IpabAbiError(
          "ABI_UNSUPPORTED",
          "VFS get() is not supported by pre-v1 IPAB runtimes.",
        ),
      );
    },
    async put(
      path: string,
      content: OutputContent,
      options?: { readonly signal?: AbortSignal },
    ): Promise<string> {
      if (options?.signal?.aborted) {
        throw new IpabAbiError(
          "OPERATION_ABORTED",
          "Output put() was aborted.",
          { cause: options.signal.reason },
        );
      }

      if (isReadableStream(content)) {
        const writeFile = legacy.output?.writeFile;
        if (typeof writeFile !== "function") {
          throw new IpabAbiError(
            "ABI_UNSUPPORTED",
            "Legacy IPAB runtime does not provide output.writeFile().",
          );
        }
        return await writeFile.call(legacy.output, path, content, options);
      }

      if (isCidMount(content)) {
        const link = legacy.output?.link;
        if (typeof link !== "function") {
          throw new IpabAbiError(
            "ABI_UNSUPPORTED",
            "Legacy IPAB runtime does not provide output.link().",
          );
        }
        await link.call(legacy.output, path, content.cid, options);
        return content.cid;
      }

      throw new IpabAbiError(
        "OPERATION_FAILED",
        "put() requires a ReadableStream<Uint8Array> or { cid: string } content.",
      );
    },
    openChannel(): Promise<IpabChannel> {
      return Promise.reject(
        new IpabAbiError(
          "ABI_UNSUPPORTED",
          "openChannel() is not supported by pre-v1 IPAB runtimes.",
        ),
      );
    },
  };

  if (hasOpen) {
    adapted.beginOpenSession = legacy.beginOpenSession.bind(legacy);
    adapted.cancelOpenSession = legacy.cancelOpenSession.bind(legacy);
    adapted.deriveBundle = legacy.deriveBundle.bind(legacy);
    adapted.submitBundleResult = legacy.submitBundleResult.bind(legacy);
    if (typeof legacy.reportOpenSession === "function") {
      adapted.reportOpenSession = legacy.reportOpenSession.bind(legacy);
    }
  }

  if (hasRawBlock) {
    adapted.readBlock = legacy.readBlock.bind(legacy);
  }

  legacyAdapterCache.set(legacy, adapted);
  return adapted;
}
