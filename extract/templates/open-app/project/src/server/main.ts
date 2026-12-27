import { Readable } from "node:stream";
import {
  encodeBundleCar,
  fileTree,
  memoryFile,
  streamChunks,
  type FileReader,
} from "@ipab/bundle-builder";
import { runEditor } from "@ipab/open-sdk/editor";
import { documentEditor } from "./app.js";

void runEditor({
  editor: documentEditor,
  createDerive:
    ({ kernel }) =>
    async ({ bundle, patch, signal }) => {
      const files = new Map<string, FileReader>();
      for (const path of bundle.files) {
        files.set(path, (options) => bundle.readFile(path, options));
      }
      for (const [path, bytes] of Object.entries(patch.files)) {
        files.set(path, (options) => memoryFile(bytes, options));
      }
      const options = signal ? { signal } : {};
      const encoded = await encodeBundleCar(fileTree(files), options);
      try {
        const { cid } = await kernel.client.uploadCar(
          Readable.from(streamChunks(encoded.stream, options), {
            objectMode: false,
          }),
          options,
        );
        return { bundleCid: cid };
      } finally {
        await encoded.close();
      }
    },
}).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
