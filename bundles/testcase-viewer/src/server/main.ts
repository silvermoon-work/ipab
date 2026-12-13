import { runViewer } from "@ipab/open-sdk/viewer";
import { testcaseViewer } from "./app.js";

void runViewer({
  viewer: testcaseViewer,
}).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
