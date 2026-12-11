import { parseTestCase } from "@ipab/testlab/case";
import type { CaseViewData } from "../shared/model.js";

export interface PrepareCaseContext {
  readonly signal: AbortSignal;
  readonly readFile: (path: string) => Promise<ReadableStream<Uint8Array>>;
}

export async function prepareCase(
  data: unknown,
  context: PrepareCaseContext,
): Promise<CaseViewData> {
  const { signal } = context;
  const testcase = await parseTestCase(data);
  signal.throwIfAborted();
  const stream = await context.readFile(testcase.assertions);
  const chunks: Uint8Array[] = [];
  let size = 0;
  await stream.pipeTo(
    new WritableStream<Uint8Array>({
      write(chunk) {
        size += chunk.byteLength;
        if (size > 256 * 1024)
          throw new Error(
            "Assertion source exceeds the viewer's 256 KiB limit.",
          );
        chunks.push(chunk);
      },
    }),
    { signal },
  );
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    testcase,
    assertionSource: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  };
}
