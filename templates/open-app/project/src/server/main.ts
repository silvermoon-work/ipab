import { runEditor } from "@ipab/open-sdk/editor";
import { documentEditor } from "./app.js";

void runEditor({ editor: documentEditor }).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
