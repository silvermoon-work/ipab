import { runEditor } from "@ipab/open-sdk";
import { templateEditor } from "./app.js";

void runEditor({
  editor: templateEditor,
}).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
