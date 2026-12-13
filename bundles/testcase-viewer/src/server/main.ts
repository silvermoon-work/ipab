import { runEditor } from "@ipab/open-sdk";
import { testcaseEditor } from "./app.js";

void runEditor({
  editor: testcaseEditor,
}).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
