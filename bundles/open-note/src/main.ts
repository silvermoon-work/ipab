import { runEditor } from "@ipab/open-sdk/editor";
import { noteEditor } from "./app.js";

void runEditor({ editor: noteEditor }).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Open Note failed");
  process.exitCode = 1;
});
